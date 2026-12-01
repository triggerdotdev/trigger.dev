import { env } from "~/env.server";
import { singleton } from "~/utils/singleton";
import { getObjectStoreConfig } from "../objectStore.server";
import {
  type BufferObjectStoreClient,
  createBufferObjectStoreClient,
} from "./bufferObjectStoreClient.server";
import { ServiceValidationError } from "../services/common.server";
import { bufferMetrics } from "./bufferMetrics.server";

/**
 * A refused buffered trigger whose response carries headers the SDK acts on: `x-ratelimit-reset`
 * on a 429, `retry-after` on a 503, `x-should-retry: false` when retrying can't help.
 */
export class BufferResponseError extends ServiceValidationError {
  constructor(
    message: string,
    status: number,
    public readonly headers: Record<string, string>
  ) {
    super(message, status, status === 429 ? "info" : undefined);
  }
}

/**
 * The store didn't take the write, or may have taken it without saying so. A retry is safe: the
 * SDK repeats the item's request id, so the consumer keeps one copy. The SDK honours the wait.
 */
export function bufferUnavailableError() {
  return new BufferResponseError(
    "These items couldn't be stored just now. Retry in a few seconds.",
    503,
    { "retry-after": "2" }
  );
}

/**
 * A connection that receives nothing for this long fails, instead of holding ingest's one PUT in
 * flight (and every caller waiting on it) or a consumer's lease renewals until TCP gives up. A
 * slow store whose bytes keep arriving (2s of added latency per packet) still completes.
 */
export const REQUEST_TIMEOUT_MS = 5_000;

export type BufferStore = {
  client: BufferObjectStoreClient;
  /** Logical key (`bucket/prefix/...`) for a path under the buffer prefix. */
  key: (path: string) => string;
  /** The path under the buffer prefix for a logical key returned by a listing. */
  pathOf: (key: string) => string;
};

/** One client per protocol, base URL, pool and session mode: connections, not data. */
const clients = singleton(
  "bufferObjectStoreClients",
  () => new Map<string, BufferObjectStoreClient>()
);

/**
 * `pool` gives the store its own connections (consumers read the WAL on one, so a burst of reads
 * can't hold up a lease renewal).
 */
export function getBufferStore(pool?: string): BufferStore {
  const protocol = env.BUFFERED_TASKS_OBJECT_STORE_PROTOCOL ?? env.OBJECT_STORE_DEFAULT_PROTOCOL;
  const config = getObjectStoreConfig(protocol);
  if (!config) {
    throw new Error("Buffered tasks need an object store (OBJECT_STORE_BASE_URL)");
  }
  const cacheKey = `${protocol ?? "default"}:${config.baseUrl}:${pool ?? ""}`;
  let client = clients.get(cacheKey);
  if (!client) {
    client = createBufferObjectStoreClient({
      ...config,
      requestTimeoutMs: REQUEST_TIMEOUT_MS,
    });
    clients.set(cacheKey, client);
  }
  const root = `${client.bucket ?? env.OBJECT_STORE_BUCKET ?? "packets"}/${env.BUFFERED_TASKS_OBJECT_PREFIX}/`;
  const pathOf = (key: string) => (key.startsWith(root) ? key.slice(root.length) : key);
  return {
    client: measured(client, pathOf),
    key: (path) => `${root}${path}`,
    pathOf,
  };
}

/** Request classes as S3 bills them (DELETE is free). A paged LIST counts once. */
const REQUEST_KINDS: Record<string, "put" | "get" | "list" | "delete"> = {
  putObject: "put",
  putObjectIfAbsent: "put",
  putObjectConditional: "put",
  getObjectIfExists: "get",
  getObjectWithEtag: "get",
  listObjects: "list",
  deleteObject: "delete",
};

/** The first path segment (`wal`, `shard`, `reg`, `consumers`, `shards.json`, `clock`): a fixed set. */
function areaOf(path: string) {
  const slash = path.indexOf("/");
  return slash === -1 ? path : path.slice(0, slash);
}

/**
 * Counts every buffer request by kind, area and outcome, and times it. A 404 or a failed
 * condition is an answer, not an error: only a throw counts as one.
 */
function measured(
  client: BufferObjectStoreClient,
  pathOf: (key: string) => string
): BufferObjectStoreClient {
  return new Proxy(client, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (typeof value !== "function") return value;
      const kind = typeof prop === "string" ? REQUEST_KINDS[prop] : undefined;
      if (!kind) return value.bind(target);
      return async (...args: unknown[]) => {
        const area = areaOf(pathOf(String(args[0])));
        const started = performance.now();
        let outcome = "ok";
        try {
          return await value.apply(target, args);
        } catch (error) {
          outcome = "error";
          throw error;
        } finally {
          bufferMetrics.storeRequests.add(1, { kind, area, outcome });
          bufferMetrics.storeRequestDuration.record(performance.now() - started, { kind });
        }
      };
    },
  });
}

/**
 * Every object under the buffer prefix. Ingest writes `wal/` and `reg/`; consumers write
 * `consumers/`, `shards.json` and `shard/`; the sweeper deletes from all of them.
 */
export const bufferPaths = {
  /** One ingest batch, or the tombstone that retires the writer. */
  wal: (instance: string, seq: number) => `wal/${instance}/${seq}`,
  walPrefix: "wal/",
  /** A writer's registration; its LastModified is the writer's heartbeat. */
  registration: (instance: string) => `reg/${instance}`,
  registrationPrefix: "reg/",
  /** A consumer's membership and held report. */
  consumer: (id: string) => `consumers/${id}`,
  consumerPrefix: "consumers/",
  shardLayout: "shards.json",
  lease: (shard: number) => `shard/${shard}/lease`,
  log: (shard: number, n: number) => `shard/${shard}/log/${n}`,
  logPrefix: (shard: number) => `shard/${shard}/log/`,
  snapshot: (shard: number, n: number) => `shard/${shard}/snap/${n}`,
  snapshotPrefix: (shard: number) => `shard/${shard}/snap/`,
  handoff: (source: number, epoch: number) => `shard/${source}/handoff/${epoch}`,
  handoffPrefix: (source: number) => `shard/${source}/handoff/`,
  /** Written and listed to read the store's clock. */
  clock: "clock/probe",
  /** Ends in the delimiter: S3 Express directory buckets refuse any other list prefix. */
  clockPrefix: "clock/",
};

const encoder = new TextEncoder();

export function jsonBody(value: unknown): Uint8Array<ArrayBuffer> {
  return encoder.encode(JSON.stringify(value)) as Uint8Array<ArrayBuffer>;
}

/**
 * The later of this process's clock and the store's (from a probe's LastModified, rounded up for
 * its 1s resolution). For times other processes compare against, so a clock running behind here
 * can't put them in the past.
 */
export async function storeClock(store: BufferStore): Promise<number> {
  await store.client.putObject(store.key(bufferPaths.clock), "", "text/plain");
  const [probe] = await store.client.listObjects(store.key(bufferPaths.clockPrefix));
  return Math.max(Date.now(), (probe?.lastModified ?? 0) + 1_000);
}

export async function readJson<T>(store: BufferStore, path: string): Promise<T | undefined> {
  const body = await store.client.getObjectIfExists(store.key(path));
  return body === undefined ? undefined : (JSON.parse(body) as T);
}

/**
 * Writes `path` only if nothing is there (`If-None-Match: *`). When something is, `isOurs`
 * decides between "our earlier attempt landed" and "someone else holds this number".
 */
export async function writeOnce<T>(
  store: BufferStore,
  path: string,
  value: T,
  isOurs: (existing: T) => boolean,
  signal?: AbortSignal
): Promise<"created" | "ours" | "taken"> {
  const result = await store.client.putObjectIfAbsent(
    store.key(path),
    jsonBody(value),
    "application/json",
    signal
  );
  if (result === "created") return "created";
  const existing = await readJson<T>(store, path);
  return existing !== undefined && isOurs(existing) ? "ours" : "taken";
}
