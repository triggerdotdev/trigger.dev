import {
  BatchGetImageCommand,
  type BatchGetImageCommandOutput,
  ECRClient,
  RepositoryNotFoundException,
} from "@aws-sdk/client-ecr";
import { AssumeRoleCommand, STSClient } from "@aws-sdk/client-sts";
import { tryCatch } from "@trigger.dev/core";
import pRetry, { AbortError } from "p-retry";
import { z } from "zod";
import { logger } from "~/services/logger.server";
import {
  type AssumeRoleConfig,
  isEcrRegistry,
  parseEcrRegistryDomain,
} from "../getDeploymentImageRef.server";
import { type RegistryConfig } from "../registryConfig.server";

const SHA256_DIGEST = /^sha256:[a-f0-9]{64}$/;

export type ImageLookupResult = "found" | "missing" | "unknown" | "nonconformant";

// A zstd layer carried in a Docker (v2s2) manifest rather than an OCI manifest is
// unpullable by cri-o/containerd/podman. OCI zstd (...tar+zstd) is fine - only this
// Docker media type is rejected. An outdated CLI that predates OCI-media-type output
// can emit it when reusing zstd layers from a prior build or the registry cache.
const UNPULLABLE_LAYER_MEDIA_TYPE = "application/vnd.docker.image.rootfs.diff.tar.zstd";

// Nested indexes are exotic (index -> per-platform image manifests is depth 1); cap the
// walk so a pathological manifest can't fan out unbounded.
const MAX_MANIFEST_DEPTH = 3;

// Lenient: we only read what we need. An image manifest carries layers[]; a manifest list
// / OCI index carries manifests[] (per-platform child pointers). Both optional so either
// shape parses cleanly.
const ManifestSchema = z.object({
  layers: z.array(z.object({ mediaType: z.string().optional() })).optional(),
  manifests: z.array(z.object({ digest: z.string() })).optional(),
});

// Inspect one raw manifest: does it directly carry an unpullable layer, and (if it's an
// index) which child manifests should be walked. Fails open to empty on anything we can't
// parse, so an unreadable manifest never blocks a deploy.
export function inspectManifest(rawManifest: string | undefined): {
  hasUnpullableLayer: boolean;
  childDigests: string[];
} {
  const empty = { hasUnpullableLayer: false, childDigests: [] };

  if (!rawManifest) {
    return empty;
  }

  let json: unknown;
  try {
    json = JSON.parse(rawManifest);
  } catch {
    return empty;
  }

  const parsed = ManifestSchema.safeParse(json);
  if (!parsed.success) {
    return empty;
  }

  return {
    hasUnpullableLayer:
      parsed.data.layers?.some((layer) => layer.mediaType === UNPULLABLE_LAYER_MEDIA_TYPE) ?? false,
    childDigests: parsed.data.manifests?.map((child) => child.digest) ?? [],
  };
}

// Walk a manifest and, for a multi-arch index, its child manifests (fetched by digest).
// Returns true if any layer anywhere in the tree uses the unpullable media type. A child
// that can't be fetched (undefined) is treated as conformant - fail open.
export async function treeHasUnpullableLayer(
  rawManifest: string | undefined,
  fetchManifest: (digest: string) => Promise<string | undefined>,
  depth = 0
): Promise<boolean> {
  const { hasUnpullableLayer, childDigests } = inspectManifest(rawManifest);

  if (hasUnpullableLayer) {
    return true;
  }

  if (depth >= MAX_MANIFEST_DEPTH) {
    return false;
  }

  for (const digest of childDigests) {
    const childManifest = await fetchManifest(digest);
    if (await treeHasUnpullableLayer(childManifest, fetchManifest, depth + 1)) {
      return true;
    }
  }

  return false;
}

/**
 * Split a stored ECR image reference into repository + tag.
 *
 * Trust boundary: the ref is platform-generated, but we still bind the lookup to
 * our configured host (region/account come from the env host) and only parse refs
 * that sit under it. Returns null otherwise.
 */
export function parseEcrImageReference(
  imageReference: string,
  registryHost: string
): { repositoryName: string; tag: string } | null {
  const prefix = `${registryHost}/`;
  if (!imageReference.startsWith(prefix)) {
    return null;
  }

  // namespace/projectRef:tag, optionally @sha256:... which we drop here
  const remainder = imageReference.slice(prefix.length).split("@")[0];
  const lastColon = remainder.lastIndexOf(":");

  if (lastColon <= 0) {
    return null;
  }

  const repositoryName = remainder.slice(0, lastColon);
  const tag = remainder.slice(lastColon + 1);

  if (!repositoryName || !tag || tag.includes("/")) {
    return null;
  }

  return { repositoryName, tag };
}

export function interpretBatchGetImageResponse(
  response: BatchGetImageCommandOutput
): ImageLookupResult {
  if (response.images && response.images.length > 0) {
    return "found";
  }

  if (response.failures?.some((failure) => failure.failureCode === "ImageNotFound")) {
    return "missing";
  }

  // No image and no explicit not-found failure (some other failure code) -
  // we can't say it's missing, so don't block the deploy on it.
  return "unknown";
}

type BatchGetImageInput = {
  region: string;
  assumeRole?: AssumeRoleConfig;
  registryId?: string;
  repositoryName: string;
  imageIds: { imageTag?: string; imageDigest?: string }[];
};

type BatchGetImageSender = (input: BatchGetImageInput) => Promise<BatchGetImageCommandOutput>;

/**
 * Limits on each STS or ECR request, so one that stalls is cut off and sent again (up to
 * `MAX_ATTEMPTS` times) instead of holding the lookup past its caller's time: finalize's digest
 * check waits 10 s for it.
 * - Connecting (DNS and TCP) gets 2 s: the stalls that cost the most are there (a lost DNS
 *   packet is resent after 5 s, a lost SYN after 1 s and then 3 s).
 * - The whole request, until its response starts, gets 6 s: enough for a slow answer, short
 *   enough that a hung one leaves room for another try within the digest check's 10 s.
 * - After that, 5 s without a byte cuts a response that stalls partway. It must stay under 6 s:
 *   from 6 s the SDK sets it only after 3 s, so a response that starts sooner is never covered.
 */
const CONNECT_TIMEOUT_MS = 2_000;
const CALL_TIMEOUT_MS = 6_000;
const IDLE_TIMEOUT_MS = 5_000;
/**
 * The most one lookup may take, every attempt and the role's session included. Past it the client
 * is dropped, so a hang the request limits don't catch (a response that trickles in, a session
 * renewal that never ends) can't hold every later lookup on the shared client.
 */
const SEND_DEADLINE_MS = 45_000;
/** The most assuming the registry role may take, every attempt included. */
const ROLE_DEADLINE_MS = 21_000;
const MAX_ATTEMPTS = 3;
/** The registry role's session. The SDK asks for the next one 5 minutes before it ends. */
const ROLE_SESSION_SECONDS = 900;
/** How long a dropped client stays open, for lookups still using it. */
const DROPPED_CLIENT_GRACE_MS = 60_000;

/**
 * Where the requests go and what the STS call (or, without a role, ECR) signs with. Unset in
 * production (AWS and the task's own credentials); tests point the real clients at a local
 * endpoint.
 */
type AwsTarget = {
  endpoint: string;
  credentials: { accessKeyId: string; secretAccessKey: string };
};

/**
 * A BatchGetImage sender that keeps one ECR client per region and registry role, so lookups reuse
 * open connections and the role's session instead of making new ones (and assuming the role) on
 * every call. The client gets new role credentials by itself before they expire. A request that
 * throws (anything but a missing repository) drops its client, so the next lookup starts afresh
 * with new connections and a new session.
 */
export function createBatchGetImageSender({
  aws,
  callTimeoutMs = CALL_TIMEOUT_MS,
  idleTimeoutMs = IDLE_TIMEOUT_MS,
  sendDeadlineMs = SEND_DEADLINE_MS,
}: {
  aws?: AwsTarget;
  /** Tests shorten these. */
  callTimeoutMs?: number;
  idleTimeoutMs?: number;
  sendDeadlineMs?: number;
} = {}): BatchGetImageSender {
  const settings = (region: string) => ({
    region,
    maxAttempts: MAX_ATTEMPTS,
    // Without throwOnRequestTimeout, the SDK only logs a request past its limit and keeps waiting.
    requestHandler: {
      connectionTimeout: CONNECT_TIMEOUT_MS,
      requestTimeout: callTimeoutMs,
      socketTimeout: idleTimeoutMs,
      throwOnRequestTimeout: true,
    },
    ...(aws ? { endpoint: aws.endpoint } : {}),
  });
  // Each ECR client that assumes a role has an STS client of its own, so dropping it also drops the
  // STS client's cached task credentials (revoked ones included).
  type Clients = { ecr: ECRClient; sts?: STSClient };
  const clients = new Map<string, Clients>();
  const clientsFor = (region: string, assumeRole: AssumeRoleConfig | undefined) => {
    const roleArn = assumeRole?.roleArn;
    const key = JSON.stringify([region, roleArn ?? null, assumeRole?.externalId ?? null]);
    let entry = clients.get(key);
    if (!entry) {
      const sts = roleArn
        ? new STSClient({
            ...settings(region),
            ...(aws ? { credentials: aws.credentials } : {}),
          })
        : undefined;
      const ecr = new ECRClient({
        ...settings(region),
        // Without a role ARN, the default credential chain (node, pod or environment credentials).
        ...(sts && roleArn
          ? { credentials: () => assumeRegistryRole(sts, roleArn, assumeRole?.externalId) }
          : aws
            ? { credentials: aws.credentials }
            : {}),
      });
      entry = { ecr, sts };
      clients.set(key, entry);
    }
    return { key, entry };
  };

  return async ({ region, assumeRole, registryId, repositoryName, imageIds }) => {
    const { key, entry } = clientsFor(region, assumeRole);
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        // Intentionally no acceptedMediaTypes: ECR returns the manifest as stored - which we
        // rely on for the layer-media-type check - and omitting it avoids a multi-arch index
        // being reported as a failure (i.e. misread as missing). BatchGetImage populates
        // imageManifest by default when the image exists; the check fails open if it's absent.
        entry.ecr.send(new BatchGetImageCommand({ repositoryName, registryId, imageIds })),
        new Promise<never>((_, reject) => {
          deadline = setTimeout(
            () =>
              reject(
                Object.assign(new Error(`ECR lookup took over ${sendDeadlineMs} ms`), {
                  name: "TimeoutError",
                })
              ),
            sendDeadlineMs
          );
        }),
      ]);
    } catch (error) {
      // A missing repository is an answer. Anything else may be the client's session (revoked,
      // the role changed), its connections or a hang: drop it, and close it once no lookup can
      // still be using it.
      if (!isRepositoryNotFound(error) && clients.get(key) === entry) {
        clients.delete(key);
        setTimeout(() => {
          entry.ecr.destroy();
          entry.sts?.destroy();
        }, DROPPED_CLIENT_GRACE_MS).unref();
      }
      throw error;
    } finally {
      clearTimeout(deadline);
    }
  };
}

/**
 * Whether ECR said the repository doesn't exist. This client version deserialises ECR errors to a
 * plain Error with the code only on `__type` (as `isRepositoryAlreadyExistsError` notes), so the
 * class alone doesn't tell.
 */
function isRepositoryNotFound(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (
    error instanceof RepositoryNotFoundException ||
    error.name === "RepositoryNotFoundException" ||
    (error as { __type?: unknown }).__type === "RepositoryNotFoundException"
  );
}

/** Credentials for the registry role, with their expiry so the ECR client renews them in time. */
async function assumeRegistryRole(sts: STSClient, roleArn: string, externalId: string | undefined) {
  const requestedAt = Date.now();
  const { Credentials: c } = await sts.send(
    new AssumeRoleCommand({
      RoleArn: roleArn,
      ExternalId: externalId,
      // The name createEcrClient uses, in case the role's trust or alerts match on it.
      RoleSessionName: `TriggerWebappECRAccess_${requestedAt}_${Math.random().toString(36).substring(2, 8)}`,
      DurationSeconds: ROLE_SESSION_SECONDS,
    }),
    // The ECR client waits on this for every lookup while it renews: it must end.
    { abortSignal: AbortSignal.timeout(ROLE_DEADLINE_MS) }
  );
  if (!c?.AccessKeyId || !c.SecretAccessKey || !c.SessionToken) {
    throw new Error("STS: No credentials returned from assumed role");
  }
  return {
    accessKeyId: c.AccessKeyId,
    secretAccessKey: c.SecretAccessKey,
    sessionToken: c.SessionToken,
    expiration: c.Expiration ?? new Date(requestedAt + ROLE_SESSION_SECONDS * 1000),
  };
}

const sendBatchGetImage = createBatchGetImageSender();

/**
 * Pre-promotion backstop: check the deployment image actually exists in ECR.
 *
 * "found"/"missing" are definitive (a nonexistent repo counts as missing).
 * "unknown" means we couldn't determine it - non-ECR registry, unparseable ref, or
 * an API error; the caller decides what to do with each. `_send` is a test seam.
 */
export async function ecrImageExists(
  {
    imageReference,
    imageDigest,
    registryConfig,
  }: {
    imageReference: string;
    imageDigest?: string;
    registryConfig: RegistryConfig;
  },
  _send: BatchGetImageSender = sendBatchGetImage
): Promise<ImageLookupResult> {
  if (!isEcrRegistry(registryConfig.host)) {
    return "unknown";
  }

  const parsed = parseEcrImageReference(imageReference, registryConfig.host);

  if (!parsed) {
    logger.warn("Could not parse deployment image reference for verification", { imageReference });
    return "unknown";
  }

  const { accountId, region } = parseEcrRegistryDomain(registryConfig.host);

  // imageDigest is supplied by the CLI request body - validate before trusting it.
  // Prefer it when valid (catches a tag that resolves to a different image), else
  // fall back to the platform-generated tag.
  const validDigest =
    imageDigest && SHA256_DIGEST.test(imageDigest.trim()) ? imageDigest.trim() : undefined;
  const imageId = validDigest ? { imageDigest: validDigest } : { imageTag: parsed.tag };

  const assumeRole = registryConfig.ecrAssumeRoleArn
    ? {
        roleArn: registryConfig.ecrAssumeRoleArn,
        externalId: registryConfig.ecrAssumeRoleExternalId,
      }
    : undefined;

  // Retry transient ECR failures (throttling/network) before giving up, so a blip
  // doesn't fail an otherwise-fine deploy. A missing repo is definitive - don't retry.
  const [error, response] = await tryCatch(
    pRetry(
      () =>
        _send({
          region,
          assumeRole,
          registryId: accountId,
          repositoryName: parsed.repositoryName,
          imageIds: [imageId],
        }).catch((err) => {
          if (err instanceof RepositoryNotFoundException) {
            throw new AbortError(err);
          }
          throw err;
        }),
      {
        retries: 2,
        minTimeout: 200,
        maxTimeout: 1000,
        onFailedAttempt: (e) => {
          logger.warn("Retrying ECR image verification", {
            imageReference,
            attempt: e.attemptNumber,
            error: e.message,
          });
        },
      }
    )
  );

  if (error) {
    // A missing repo is a definitive miss, not an ambiguous error.
    if (error instanceof RepositoryNotFoundException) {
      return "missing";
    }

    logger.error("Failed to verify deployment image in ECR", {
      imageReference,
      repositoryName: parsed.repositoryName,
      error: error.message,
    });
    return "unknown";
  }

  const result = interpretBatchGetImageResponse(response);

  if (result !== "found") {
    return result;
  }

  // Image exists - now confirm the runtime can actually pull it. Follow index children by
  // digest so multi-arch deploys are covered, not just single image manifests.
  const fetchManifest = async (digest: string): Promise<string | undefined> => {
    const [fetchError, childResponse] = await tryCatch(
      _send({
        region,
        assumeRole,
        registryId: accountId,
        repositoryName: parsed.repositoryName,
        imageIds: [{ imageDigest: digest }],
      })
    );

    if (fetchError) {
      logger.warn("Could not fetch child manifest for conformance check", {
        imageReference,
        digest,
        error: fetchError.message,
      });
      return undefined; // fail open on this child
    }

    return childResponse.images?.[0]?.imageManifest;
  };

  const topManifest = response.images?.[0]?.imageManifest;

  if (await treeHasUnpullableLayer(topManifest, fetchManifest)) {
    logger.error("Deployment image has a runtime-incompatible layer media type", {
      imageReference,
      repositoryName: parsed.repositoryName,
    });
    return "nonconformant";
  }

  return "found";
}

/** What the deployment's tag points to in the registry. */
export type ResolvedImage =
  | { kind: "found"; digest: string; mediaType: string | undefined }
  /** Not there, even after waiting for a push that just finished. */
  | { kind: "missing" }
  /**
   * The registry couldn't be asked: an API error, or (`unsupported`) a registry that isn't ECR or a
   * reference that doesn't parse, which asking again won't change.
   */
  | { kind: "unknown"; unsupported?: true };

/**
 * Looks up the digest and manifest type the deployment's tag points to. A tag read right after its
 * push can come back missing for a moment, so a miss is asked again a few times before it counts.
 * `_send` and `_retryDelaysMs` are test seams.
 */
export async function resolveEcrImageDigest(
  { imageReference, registryConfig }: { imageReference: string; registryConfig: RegistryConfig },
  _send: BatchGetImageSender = sendBatchGetImage,
  _retryDelaysMs: { min: number; max: number } = { min: 250, max: 1500 }
): Promise<ResolvedImage> {
  if (!isEcrRegistry(registryConfig.host)) {
    return { kind: "unknown", unsupported: true };
  }

  const parsed = parseEcrImageReference(imageReference, registryConfig.host);
  if (!parsed) {
    logger.warn("Could not parse deployment image reference to resolve its digest", {
      imageReference,
    });
    return { kind: "unknown", unsupported: true };
  }

  const { accountId, region } = parseEcrRegistryDomain(registryConfig.host);
  const assumeRole = registryConfig.ecrAssumeRoleArn
    ? {
        roleArn: registryConfig.ecrAssumeRoleArn,
        externalId: registryConfig.ecrAssumeRoleExternalId,
      }
    : undefined;

  class NotYet extends Error {}

  const [error, image] = await tryCatch(
    pRetry(
      async () => {
        const response = await _send({
          region,
          assumeRole,
          registryId: accountId,
          repositoryName: parsed.repositoryName,
          imageIds: [{ imageTag: parsed.tag }],
        }).catch((err) => {
          if (err instanceof RepositoryNotFoundException) throw new AbortError(err);
          throw err;
        });
        const found = response.images?.[0];
        if (found?.imageId?.imageDigest) return found;
        if (interpretBatchGetImageResponse(response) === "missing")
          throw new NotYet("not found yet");
        throw new AbortError("no image and no not-found failure");
      },
      {
        retries: 4,
        minTimeout: _retryDelaysMs.min,
        maxTimeout: _retryDelaysMs.max,
        onFailedAttempt: (e) => {
          logger.info("Retrying the deployment image digest lookup", {
            imageReference,
            attempt: e.attemptNumber,
            error: e.message,
          });
        },
      }
    )
  );

  if (error) {
    const cause = error instanceof AbortError ? error.originalError : error;
    if (cause instanceof RepositoryNotFoundException || cause instanceof NotYet) {
      return { kind: "missing" };
    }
    logger.error("Failed to resolve the deployment image digest", {
      imageReference,
      repositoryName: parsed.repositoryName,
      error: cause instanceof Error ? cause.message : String(cause),
    });
    return { kind: "unknown" };
  }

  const digest = image.imageId?.imageDigest;
  if (!digest || !SHA256_DIGEST.test(digest)) {
    return { kind: "unknown" };
  }
  return {
    kind: "found",
    digest,
    mediaType: image.imageManifestMediaType ?? manifestMediaType(image.imageManifest),
  };
}

/**
 * The mediaType a manifest declares, when ECR didn't report one. Undefined unless it is a plain
 * image manifest.
 */
export function manifestMediaType(manifest: string | undefined): string | undefined {
  if (!manifest) return undefined;
  try {
    const parsed = JSON.parse(manifest) as {
      mediaType?: unknown;
      layers?: unknown;
      manifests?: unknown;
    };
    if (!Array.isArray(parsed.layers) || parsed.manifests !== undefined) return undefined;
    return typeof parsed.mediaType === "string" ? parsed.mediaType : undefined;
  } catch {
    return undefined;
  }
}
