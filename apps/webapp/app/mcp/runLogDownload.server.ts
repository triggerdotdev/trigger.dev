import { generateJWT, validateJWT } from "@trigger.dev/core/v3/jwt";
import type { MollifierBuffer } from "@trigger.dev/redis-worker";
import { isPersonalAccessTokenActive } from "@trigger.dev/rbac";
import { hkdfSync, randomUUID } from "node:crypto";
import { z } from "zod";
import { $replica, prisma } from "~/db.server";
import { authIncludeWithParent, toAuthenticated } from "~/models/runtimeEnvironment.server";
import type { AuthenticatedEnvironment } from "~/services/apiAuth.server";
import { Ratelimit } from "@upstash/ratelimit";
import type { RedisClient, RedisWithClusterOptions } from "~/redis.server";
import { RateLimiter } from "~/services/rateLimiter.server";
import { streamGzipText, streamRunTraceExport } from "~/v3/eventRepository/runTraceExport.server";
import { getTraceExportFormat } from "~/v3/eventRepository/traceExport.server";
import { findRunByIdWithMollifierFallback } from "~/v3/mollifier/readFallback.server";
import { runStore } from "~/v3/runStore.server";
import { decideMcpAccess } from "./policy/mcpAccess.server";
import type { McpIdentity } from "./types";

export const RUN_LOG_DOWNLOAD_AUDIENCE = "https://trigger.dev/mcp/run-log-download";
export const RUN_LOG_DOWNLOAD_TTL_SECONDS = 60;
export const RUN_LOG_DOWNLOAD_MAX_EVENTS = 100_000;
const RUN_LOG_DOWNLOAD_MAX_BYTES = 50 * 1024 * 1024;
export const RUN_LOG_DOWNLOAD_MAX_CONCURRENT = 3;
const RUN_LOG_DOWNLOAD_DEADLINE_MS = 2 * 60_000;
// Outlives the token on a webapp whose clock runs behind the one that minted it.
const REDEEMED_KEY_MARGIN_SECONDS = 60;
const RUN_LOG_DOWNLOAD_FORMATS = ["log", "jsonl", "markdown"] as const;
const KEY_INFO = "mcp-run-log-download/v1";

const Claims = z.object({
  run: z.string().min(1),
  env: z.string().min(1),
  fmt: z.enum(RUN_LOG_DOWNLOAD_FORMATS),
  sub: z.string().min(1),
  kind: z.enum(["pat", "uat"]),
  tok: z.string().min(1),
  jti: z.string().min(1),
  exp: z.number(),
});

export type RunLogDownloadClaims = {
  runId: string;
  environmentId: string;
  format: (typeof RUN_LOG_DOWNLOAD_FORMATS)[number];
  identity: McpIdentity;
};

type VerifiedClaims = RunLogDownloadClaims & { linkId: string; expiresAt: number };

export type RunLogDownloadLimiter = Pick<RateLimiter, "limit">;
export type GetBuffer = () => MollifierBuffer | null;

// Fails closed: a slow or unreachable Redis refuses rather than allows.
export function runLogDownloadRateLimiter(keyPrefix: string, redis?: RedisWithClusterOptions) {
  return new RateLimiter({
    redis,
    keyPrefix,
    limiter: Ratelimit.slidingWindow(30, "1 m"),
    timeoutMs: 0,
    logSuccess: false,
    logFailure: true,
  });
}

/** False when over the limit or when the limiter cannot answer. The hash tag keeps both window keys in one cluster slot. */
export const withinRateLimit = (limiter: RunLogDownloadLimiter, key: string) =>
  limiter.limit(`{${key}}`).then(
    (result) => result.success,
    () => false
  );

export type DownloadSlots = { acquire: (key: string) => (() => void) | undefined };

/** Bounds concurrent downloads per key in this process; release is idempotent. */
export function createDownloadSlots(maxPerKey: number): DownloadSlots {
  const inUse = new Map<string, number>();
  return {
    acquire(key) {
      const count = inUse.get(key) ?? 0;
      if (count >= maxPerKey) return undefined;
      inUse.set(key, count + 1);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        const left = (inUse.get(key) ?? 1) - 1;
        if (left > 0) inUse.set(key, left);
        else inUse.delete(key);
      };
    },
  };
}

/** Resolves true the first time a link is redeemed, false after that. */
export type RedeemLink = (linkId: string, ttlSeconds: number) => Promise<boolean>;

export function runLogDownloadRedeemer(redis: RedisClient): RedeemLink {
  return async (linkId, ttlSeconds) =>
    (await redis.set(
      `mcp:run-log-download:used:${linkId}`,
      "1",
      "EX",
      Math.max(ttlSeconds, 1),
      "NX"
    )) === "OK";
}

export const runLogDownloadPath = (runId: string) =>
  `/api/v1/runs/${encodeURIComponent(runId)}/logs/download`;

/** A key for these links only, so the session secret never signs them directly. */
export function runLogDownloadKey(secret: string): string {
  return Buffer.from(hkdfSync("sha256", secret, "", KEY_INFO, 32)).toString("hex");
}

export async function mintRunLogDownloadToken(
  secret: string,
  claims: RunLogDownloadClaims,
  now = new Date()
): Promise<{ token: string; expiresAt: Date }> {
  const exp = Math.floor(now.getTime() / 1000) + RUN_LOG_DOWNLOAD_TTL_SECONDS;
  const token = await generateJWT({
    secretKey: runLogDownloadKey(secret),
    payload: {
      run: claims.runId,
      env: claims.environmentId,
      fmt: claims.format,
      sub: claims.identity.userId,
      kind: claims.identity.kind,
      tok: claims.identity.kind === "pat" ? claims.identity.tokenId : claims.identity.sourceTokenId,
      jti: randomUUID(),
    },
    expirationTime: exp,
    audience: RUN_LOG_DOWNLOAD_AUDIENCE,
  });
  return { token, expiresAt: new Date(exp * 1000) };
}

async function verifyRunLogDownloadToken(
  secret: string,
  token: string
): Promise<VerifiedClaims | undefined> {
  const result = await validateJWT(token, runLogDownloadKey(secret), RUN_LOG_DOWNLOAD_AUDIENCE);
  if (!result.ok) return undefined;
  const claims = Claims.safeParse(result.payload);
  if (!claims.success) return undefined;
  const { sub: userId, kind, tok } = claims.data;
  return {
    runId: claims.data.run,
    environmentId: claims.data.env,
    format: claims.data.fmt,
    identity:
      kind === "pat" ? { kind, userId, tokenId: tok } : { kind, userId, sourceTokenId: tok },
    linkId: claims.data.jti,
    expiresAt: claims.data.exp,
  };
}

/** Finds the run only inside the given environment, like get_run_details. */
export async function findRunForLogDownload(
  runId: string,
  environment: AuthenticatedEnvironment,
  getBuffer?: GetBuffer
) {
  const run = await runStore.findRun(
    { friendlyId: runId, runtimeEnvironmentId: environment.id },
    {
      select: {
        friendlyId: true,
        traceId: true,
        runtimeEnvironmentId: true,
        status: true,
        createdAt: true,
        completedAt: true,
        updatedAt: true,
        taskEventStore: true,
        taskIdentifier: true,
      },
    },
    $replica
  );
  if (run) return { source: "pg" as const, run };

  const buffered = await findRunByIdWithMollifierFallback(
    { runId, environmentId: environment.id, organizationId: environment.organizationId },
    { getBuffer }
  );
  return buffered ? { source: "buffer" as const } : null;
}

// Unlike findEnvironmentById, also refuses an archived environment or a deleted organization.
async function findLiveEnvironment(id: string): Promise<AuthenticatedEnvironment | null> {
  const environment = await $replica.runtimeEnvironment.findFirst({
    where: {
      id,
      archivedAt: null,
      project: { deletedAt: null },
      organization: { deletedAt: null },
    },
    include: authIncludeWithParent,
  });
  return environment ? toAuthenticated(environment) : null;
}

async function mayStillDownload(identity: McpIdentity, organizationId: string): Promise<boolean> {
  try {
    const tokenId = identity.kind === "pat" ? identity.tokenId : identity.sourceTokenId;
    const [member, tokenActive, access] = await Promise.all([
      prisma.orgMember.findFirst({
        where: { organizationId, userId: identity.userId },
        select: { id: true },
      }),
      isPersonalAccessTokenActive(prisma, tokenId),
      decideMcpAccess(organizationId, identity),
    ]);
    return member !== null && tokenActive && access.allowed;
  } catch {
    return false;
  }
}

export const runQueuedMessage = (runId: string) =>
  `Run ${runId} is queued and has not started executing yet, so it has no logs to download.`;

const FETCH_NEW_LINK = `A link lasts ${RUN_LOG_DOWNLOAD_TTL_SECONDS} seconds, so after waiting, call get_run_log_download again for a new one.`;

const text = (body: string, status: number, headers?: Record<string, string>) =>
  new Response(body, { status, headers: { "Content-Type": "text/plain", ...headers } });

const invalidLink = () => text("This download link is invalid or has expired.", 401);

export type RunLogDownloadDeps = {
  secret: string;
  limiter: RunLogDownloadLimiter;
  signal: AbortSignal;
  slots: DownloadSlots;
  redeem: RedeemLink;
  /** Ends a response whose client stopped reading. */
  closeConnection?: () => void;
  deadlineMs?: number;
  maxEvents?: number;
  maxBytes?: number;
  getBuffer?: GetBuffer;
};

export async function handleRunLogDownload(
  request: Request,
  runIdParam: string,
  deps: RunLogDownloadDeps
): Promise<Response> {
  const response = await runLogDownloadResponse(request, runIdParam, deps);
  response.headers.set("Cache-Control", "no-store");
  response.headers.set("Referrer-Policy", "no-referrer");
  return response;
}

async function runLogDownloadResponse(
  request: Request,
  runIdParam: string,
  deps: RunLogDownloadDeps
): Promise<Response> {
  if (request.method !== "GET") {
    return text("Only GET downloads a run log.", 405, { Allow: "GET" });
  }

  const token = new URL(request.url).searchParams.get("token");
  const claims = token ? await verifyRunLogDownloadToken(deps.secret, token) : undefined;
  if (!claims || claims.runId !== runIdParam) return invalidLink();

  if (!(await withinRateLimit(deps.limiter, claims.environmentId))) {
    return text(`Too many log downloads. Try again in a minute. ${FETCH_NEW_LINK}`, 429, {
      "Retry-After": "60",
    });
  }

  const environment = await findLiveEnvironment(claims.environmentId);
  if (!environment) return invalidLink();
  if (!(await mayStillDownload(claims.identity, environment.organizationId))) {
    return invalidLink();
  }
  const found = await findRunForLogDownload(claims.runId, environment, deps.getBuffer);
  if (!found) return text("Not found", 404);

  const format = getTraceExportFormat(claims.format);
  const filename = `${claims.runId}.${format.extension}`;

  if (found.source === "pg" && deps.signal.aborted) {
    return text("The request was closed.", 499);
  }

  const release =
    found.source === "pg" ? deps.slots.acquire(claims.environmentId) : () => undefined;
  if (!release) {
    return text(
      `Too many log downloads in progress. Try again when one finishes. ${FETCH_NEW_LINK}`,
      429,
      {
        "Retry-After": "60",
      }
    );
  }

  let redeemed: boolean;
  try {
    redeemed = await deps.redeem(
      claims.linkId,
      claims.expiresAt - Math.floor(Date.now() / 1000) + REDEEMED_KEY_MARGIN_SECONDS
    );
  } catch {
    release();
    return text("Log downloads are unavailable right now. Try again later.", 503);
  }
  if (!redeemed) {
    release();
    return invalidLink();
  }

  if (found.source === "buffer") {
    return streamGzipText(`${runQueuedMessage(claims.runId)}\n`, filename);
  }

  const deadline = AbortSignal.timeout(deps.deadlineMs ?? RUN_LOG_DOWNLOAD_DEADLINE_MS);
  const signal = AbortSignal.any([deps.signal, deadline]);
  if (signal.aborted) release();
  else signal.addEventListener("abort", release, { once: true });
  deadline.addEventListener(
    "abort",
    () => {
      if (!deps.signal.aborted) deps.closeConnection?.();
    },
    { once: true }
  );

  try {
    return streamGzipText(
      await streamRunTraceExport(found.run, environment, format, {
        includeDebugLogs: false,
        onlyThisRun: true,
        maxEvents: deps.maxEvents ?? RUN_LOG_DOWNLOAD_MAX_EVENTS,
        maxBytes: deps.maxBytes ?? RUN_LOG_DOWNLOAD_MAX_BYTES,
        signal,
      }),
      filename
    );
  } catch (error) {
    release();
    throw error;
  }
}
