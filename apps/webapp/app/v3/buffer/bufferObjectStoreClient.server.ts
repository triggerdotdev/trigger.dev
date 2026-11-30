import { AwsClient } from "aws4fetch";
import {
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import {
  normalizeObjectStoreLogicalKeyPathname,
  type ObjectStoreClientConfig,
} from "../objectStoreClient.server";

export type ListedObject = { key: string; lastModified: number };

/** Whether a create-only write stored the body or found an object already at the key. */
type PutIfAbsentResult = "created" | "exists";

/**
 * The buffer store's object storage client: ETag-conditional writes, listings with LastModified
 * and a request timeout, on the same bucket and credentials as payload offload but on its own
 * connections. Keys are logical (`bucket/...`).
 */
export type BufferObjectStoreClient = {
  readonly bucket: string | undefined;
  /** `signal` aborts the write, on top of the request timeout. */
  putObject(
    key: string,
    body: ReadableStream | string,
    contentType: string,
    signal?: AbortSignal
  ): Promise<string>;
  /** `signal` aborts the write, on top of the request timeout. */
  putObjectIfAbsent(
    key: string,
    body: Uint8Array<ArrayBuffer>,
    contentType: string,
    signal?: AbortSignal
  ): Promise<PutIfAbsentResult>;
  /** The object's body, or undefined when the key doesn't exist (404). */
  getObjectIfExists(key: string): Promise<string | undefined>;
  /** Logical keys (`bucket/...`) under a logical prefix with last-modified times (ms), all pages. */
  listObjects(prefix: string): Promise<ListedObject[]>;
  /** The object's body and ETag, or undefined when the key doesn't exist (404). */
  getObjectWithEtag(key: string): Promise<{ body: string; etag: string } | undefined>;
  /**
   * Writes only if the object's ETag is still `ifMatch` (`If-Match`), or, with `ifMatch`
   * undefined, only if no object exists (`If-None-Match: *`). Returns the new ETag, or
   * "conflict" on 412.
   */
  putObjectConditional(
    key: string,
    body: Uint8Array<ArrayBuffer>,
    contentType: string,
    ifMatch: string | undefined
  ): Promise<{ etag: string } | "conflict">;
  /** Deletes the object; a missing object is not an error. */
  deleteObject(key: string): Promise<void>;
};

export type BufferObjectStoreClientConfig = ObjectStoreClientConfig & {
  /**
   * Fails a request whose connection receives nothing for this long (the SDK client), or that
   * takes this long in all (the fetch client), instead of waiting on a stalled connection. Each
   * call is one attempt: the caller decides whether to retry.
   */
  requestTimeoutMs: number;
};

export function createBufferObjectStoreClient(
  config: BufferObjectStoreClientConfig
): BufferObjectStoreClient {
  if (config.accessKeyId && config.secretAccessKey) {
    return new Aws4FetchClient({
      ...config,
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
    });
  }
  // IAM credential chain: the AWS SDK S3Client refreshes credentials itself.
  if (!config.bucket) {
    throw new Error(
      "OBJECT_STORE_BUCKET is required when not using access key credentials (IAM mode)"
    );
  }
  return new AwsSdkClient({ ...config, bucket: config.bucket });
}

/**
 * A refused conditional upload, with the status where the AWS SDK puts it
 * (`$metadata.httpStatusCode`), so callers read both clients' errors alike.
 */
function refusedBy(response: Response) {
  return Object.assign(
    new Error(`Failed to upload to object store: ${response.status} ${response.statusText}`),
    { $metadata: { httpStatusCode: response.status } }
  );
}

function statusOf(error: unknown) {
  return (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
}

function decodeXmlEntities(value: string): string {
  return value
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

type Aws4FetchConfig = BufferObjectStoreClientConfig & {
  accessKeyId: string;
  secretAccessKey: string;
};

class Aws4FetchClient implements BufferObjectStoreClient {
  private readonly awsClient: AwsClient;
  readonly bucket: string | undefined;

  constructor(private readonly config: Aws4FetchConfig) {
    this.bucket = config.bucket;
    this.awsClient = new AwsClient({
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
      region: config.region,
      // "s3" by default for S3-compatible services; an empty string leaves it to aws4fetch.
      service: config.service || undefined,
      retries: 0,
    });
  }

  private fetch(input: string, init?: RequestInit) {
    const signals = [
      AbortSignal.timeout(this.config.requestTimeoutMs),
      ...(init?.signal ? [init.signal] : []),
    ];
    return this.awsClient.fetch(input, { ...init, signal: AbortSignal.any(signals) });
  }

  private buildUrl(key: string): string {
    const url = new URL(this.config.baseUrl);
    url.pathname = normalizeObjectStoreLogicalKeyPathname(key);
    return url.toString();
  }

  async putObject(
    key: string,
    body: ReadableStream | string,
    contentType: string,
    signal?: AbortSignal
  ): Promise<string> {
    const objectUrl = this.buildUrl(key);
    const response = await this.fetch(objectUrl, {
      method: "PUT",
      headers: { "Content-Type": contentType },
      body,
      signal,
    });
    if (!response.ok) {
      throw new Error(`Failed to upload to object store: ${response.statusText}`);
    }
    return objectUrl;
  }

  async putObjectIfAbsent(
    key: string,
    body: Uint8Array<ArrayBuffer>,
    contentType: string,
    signal?: AbortSignal
  ): Promise<PutIfAbsentResult> {
    const response = await this.fetch(this.buildUrl(key), {
      method: "PUT",
      headers: { "Content-Type": contentType, "If-None-Match": "*" },
      body,
      signal,
    });
    if (response.status === 412) return "exists";
    if (!response.ok) throw refusedBy(response);
    return "created";
  }

  async getObjectIfExists(key: string): Promise<string | undefined> {
    return (await this.getObjectWithEtag(key))?.body;
  }

  async listObjects(prefix: string): Promise<ListedObject[]> {
    const [bucket, ...rest] = prefix.replace(/^\/+/, "").split("/");
    const objects: ListedObject[] = [];
    let token: string | undefined;
    do {
      const url = new URL(this.config.baseUrl);
      url.pathname = `/${bucket}`;
      url.searchParams.set("list-type", "2");
      url.searchParams.set("prefix", rest.join("/"));
      if (token) url.searchParams.set("continuation-token", token);
      const response = await this.fetch(url.toString());
      if (!response.ok) {
        throw new Error(`Failed to list object store: ${response.status} ${response.statusText}`);
      }
      const xml = await response.text();
      for (const match of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
        const key = /<Key>([^<]*)<\/Key>/.exec(match[1])?.[1];
        const modified = /<LastModified>([^<]*)<\/LastModified>/.exec(match[1])?.[1];
        if (key === undefined) continue;
        objects.push({
          key: `${bucket}/${decodeXmlEntities(key)}`,
          lastModified: modified ? Date.parse(modified) : 0,
        });
      }
      token = /<IsTruncated>true<\/IsTruncated>/.test(xml)
        ? decodeXmlEntities(
            /<NextContinuationToken>([^<]*)<\/NextContinuationToken>/.exec(xml)?.[1] ?? ""
          )
        : undefined;
    } while (token);
    return objects;
  }

  async getObjectWithEtag(key: string): Promise<{ body: string; etag: string } | undefined> {
    const response = await this.fetch(this.buildUrl(key));
    if (response.status === 404) return undefined;
    if (!response.ok) {
      throw new Error(
        `Failed to download from object store: ${response.status} ${response.statusText}`
      );
    }
    return { body: await response.text(), etag: response.headers.get("etag") ?? "" };
  }

  async putObjectConditional(
    key: string,
    body: Uint8Array<ArrayBuffer>,
    contentType: string,
    ifMatch: string | undefined
  ): Promise<{ etag: string } | "conflict"> {
    const response = await this.fetch(this.buildUrl(key), {
      method: "PUT",
      headers: {
        "Content-Type": contentType,
        ...(ifMatch === undefined ? { "If-None-Match": "*" } : { "If-Match": ifMatch }),
      },
      body,
    });
    if (response.status === 412) return "conflict";
    if (!response.ok) throw refusedBy(response);
    return { etag: response.headers.get("etag") ?? "" };
  }

  async deleteObject(key: string): Promise<void> {
    const response = await this.fetch(this.buildUrl(key), { method: "DELETE" });
    if (!response.ok && response.status !== 404) {
      throw new Error(
        `Failed to delete from object store: ${response.status} ${response.statusText}`
      );
    }
  }
}

type AwsSdkConfig = BufferObjectStoreClientConfig & { bucket: string };

/** The soonest an S3 Express client is rebuilt again after a failure with no response or a 5xx. */
const EXPRESS_REBUILD_MS = 5_000;

class AwsSdkClient implements BufferObjectStoreClient {
  private client: S3Client;
  private rebuiltAt = 0;
  readonly bucket: string;

  constructor(private readonly config: AwsSdkConfig) {
    this.bucket = config.bucket;
    this.client = this.build();
  }

  private build(): S3Client {
    const config = this.config;
    // socketTimeout is idle time, so a slow transfer that keeps moving still completes;
    // requestTimeout in this SDK only logs unless throwOnRequestTimeout is set.
    const timeout = {
      requestHandler: {
        connectionTimeout: config.requestTimeoutMs,
        socketTimeout: config.requestTimeoutMs,
      },
      maxAttempts: 1,
    };
    // S3 Express One Zone directory buckets (`name--azid--x-s3`) need the SDK's own zonal
    // endpoint and session auth, so they skip the custom endpoint and path-style addressing.
    if (!config.bucket.endsWith("--x-s3")) {
      return new S3Client({
        endpoint: config.baseUrl,
        forcePathStyle: true,
        ...(config.region ? { region: config.region } : {}),
        ...timeout,
      });
    }

    const client: S3Client = new S3Client({
      ...(config.region ? { region: config.region } : {}),
      ...timeout,
    });
    // The SDK caches the S3 Express session per bucket as a promise, and keeps it when it rejects
    // (checked in @aws-sdk/middleware-sdk-s3 3.940): one CreateSession that fails during an
    // outage fails every later request, without a connection, until the process restarts. A
    // failure with no HTTP response or a 5xx (CreateSession's own 503) swaps in a fresh client,
    // which fetches a new session; at most once per EXPRESS_REBUILD_MS.
    client.middlewareStack.add(
      (next) => async (args) => {
        try {
          return await next(args);
        } catch (error) {
          const status = statusOf(error);
          if ((status === undefined || status >= 500) && this.client === client) this.rebuild();
          throw error;
        }
      },
      { step: "initialize", name: "rebuildOnTransportFailure" }
    );
    return client;
  }

  private rebuild() {
    const now = Date.now();
    if (now - this.rebuiltAt < EXPRESS_REBUILD_MS) return;
    this.rebuiltAt = now;
    const old = this.client;
    this.client = this.build();
    // Requests still in flight on the old client finish on its sockets.
    setTimeout(() => old.destroy(), 60_000).unref();
  }

  /** S3 APIs take Bucket + Key, where Key must not repeat the bucket name of a logical key. */
  private toS3ObjectKey(logicalKey: string): string {
    const prefix = `${this.config.bucket}/`;
    return logicalKey.startsWith(prefix) ? logicalKey.slice(prefix.length) : logicalKey;
  }

  async putObject(
    key: string,
    body: ReadableStream | string,
    contentType: string,
    signal?: AbortSignal
  ): Promise<string> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.config.bucket,
        Key: this.toS3ObjectKey(key),
        Body: body,
        ContentType: contentType,
      }),
      { abortSignal: signal }
    );
    const url = new URL(this.config.baseUrl);
    url.pathname = normalizeObjectStoreLogicalKeyPathname(key);
    return url.href;
  }

  async putObjectIfAbsent(
    key: string,
    body: Uint8Array<ArrayBuffer>,
    contentType: string,
    signal?: AbortSignal
  ): Promise<PutIfAbsentResult> {
    try {
      await this.client.send(
        new PutObjectCommand({
          Bucket: this.config.bucket,
          Key: this.toS3ObjectKey(key),
          Body: body,
          ContentType: contentType,
          IfNoneMatch: "*",
        }),
        { abortSignal: signal }
      );
      return "created";
    } catch (error) {
      if (statusOf(error) === 412) return "exists";
      throw error;
    }
  }

  async getObjectIfExists(key: string): Promise<string | undefined> {
    return (await this.getObjectWithEtag(key))?.body;
  }

  async listObjects(prefix: string): Promise<ListedObject[]> {
    const objects: ListedObject[] = [];
    let token: string | undefined;
    do {
      const response = await this.client.send(
        new ListObjectsV2Command({
          Bucket: this.config.bucket,
          Prefix: this.toS3ObjectKey(prefix),
          ContinuationToken: token,
        })
      );
      for (const object of response.Contents ?? []) {
        if (object.Key) {
          objects.push({
            key: `${this.config.bucket}/${object.Key}`,
            lastModified: object.LastModified?.getTime() ?? 0,
          });
        }
      }
      token = response.IsTruncated ? response.NextContinuationToken : undefined;
    } while (token);
    return objects;
  }

  async getObjectWithEtag(key: string): Promise<{ body: string; etag: string } | undefined> {
    try {
      const response = await this.client.send(
        new GetObjectCommand({ Bucket: this.config.bucket, Key: this.toS3ObjectKey(key) })
      );
      if (!response.Body) throw new Error(`Empty response body from object store for key: ${key}`);
      return { body: await response.Body.transformToString(), etag: response.ETag ?? "" };
    } catch (error) {
      if (statusOf(error) === 404) return undefined;
      throw error;
    }
  }

  async putObjectConditional(
    key: string,
    body: Uint8Array<ArrayBuffer>,
    contentType: string,
    ifMatch: string | undefined
  ): Promise<{ etag: string } | "conflict"> {
    try {
      const response = await this.client.send(
        new PutObjectCommand({
          Bucket: this.config.bucket,
          Key: this.toS3ObjectKey(key),
          Body: body,
          ContentType: contentType,
          ...(ifMatch === undefined ? { IfNoneMatch: "*" } : { IfMatch: ifMatch }),
        })
      );
      return { etag: response.ETag ?? "" };
    } catch (error) {
      const status = statusOf(error);
      // 409: a conditional write raced another write to the same key.
      if (status === 412 || status === 409) return "conflict";
      throw error;
    }
  }

  async deleteObject(key: string): Promise<void> {
    await this.client.send(
      new DeleteObjectCommand({ Bucket: this.config.bucket, Key: this.toS3ObjectKey(key) })
    );
  }
}
