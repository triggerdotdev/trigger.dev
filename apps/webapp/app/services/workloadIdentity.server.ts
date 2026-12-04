import { timingSafeEqual } from "node:crypto";
import { getMeter } from "@internal/tracing";
import {
  createLocalJWKSet,
  decodeJwt,
  errors,
  jwtVerify,
  type JSONWebKeySet,
  type JWTVerifyGetKey,
} from "jose";
import { z } from "zod";
import { logger } from "~/services/logger.server";
import { singleton } from "~/utils/singleton";

/**
 * Verifies projected Kubernetes ServiceAccount tokens from trusted clusters (workload identity),
 * so in-cluster services can call the platform without a shared secret.
 */

/** Callers must request a projected token of at most this lifetime (the Kubernetes minimum). */
const WORKLOAD_TOKEN_MAX_LIFETIME_SECONDS = 600;
const CLOCK_TOLERANCE_SECONDS = 30;
/** Covers the whole response, body included, so a stalled issuer cannot hold verifications. */
const FETCH_TIMEOUT_MS = 5_000;
// Cached keys are never used past this age, even when refreshes fail: verification then fails
// closed. Also bounds how long a key the issuer withdraws keeps verifying here.
const KEYS_MAX_AGE_MS = 10 * 60_000;
/** An unknown key id refetches at most this often, so forged key ids cannot hammer the issuer. */
const KEYS_REFETCH_COOLDOWN_MS = 30_000;
// At least three background attempts fit in KEYS_MAX_AGE_MS. Jitter spreads processes apart.
const KEYS_REFRESH_INTERVAL_MS = 2 * 60_000;
const KEYS_REFRESH_JITTER_MS = 60_000;

const meter = getMeter("workload-identity");
const keyFetchDuration = meter.createHistogram("workload_identity.keys.fetch.duration_ms", {
  description: "Trusted issuer key fetches by issuer host, trigger and outcome",
  unit: "ms",
});
const keyCacheMisses = meter.createCounter("workload_identity.keys.cache_misses", {
  description: "Token verifications that waited for a key fetch, by issuer host and reason",
});

export type WorkloadIdentityPolicy = {
  /** Trusted cluster issuers, exactly as they appear in `iss`. */
  issuers: readonly string[];
  audience: string;
  /** The ServiceAccount, as `system:serviceaccount:<namespace>:<name>`. */
  subject: string;
};

/** Thrown when an issuer's keys cannot be fetched, so the caller can answer 503 rather than 401. */
export class WorkloadIdentityUnavailableError extends Error {}

const Claims = z.object({
  sub: z.string(),
  iat: z.number(),
  exp: z.number(),
  // Only projected tokens are bound to a pod; legacy Secret tokens never expire.
  "kubernetes.io": z.object({ pod: z.object({ name: z.string(), uid: z.string() }) }),
});

/**
 * True for a valid token of `policy.subject` from a trusted issuer. Throws
 * WorkloadIdentityUnavailableError when the issuer's keys cannot be fetched.
 */
export async function verifyWorkloadToken(
  token: string,
  policy: WorkloadIdentityPolicy
): Promise<boolean> {
  const issuer = trustedIssuer(token, policy.issuers);
  if (!issuer) return false;

  const keys = issuerKeys(issuer);
  const current = await keys.get();
  let payload: unknown;
  try {
    payload = (await verify(token, current, issuer, policy)).payload;
  } catch (error) {
    if (!(error instanceof errors.JWKSNoMatchingKey)) return rejected(error);
    // The issuer may have rotated its signing key.
    const refreshed = await keys.refreshed(current);
    if (!refreshed) return false;
    try {
      payload = (await verify(token, refreshed, issuer, policy)).payload;
    } catch (retryError) {
      return rejected(retryError);
    }
  }
  const claims = Claims.safeParse(payload);
  return (
    claims.success &&
    // jose skips its own subject check when the expected subject is empty.
    claims.data.sub === policy.subject &&
    claims.data.exp - claims.data.iat <= WORKLOAD_TOKEN_MAX_LIFETIME_SECONDS
  );
}

/**
 * The token's issuer when it is one of `issuers`. Unverified: only selects which issuer's keys to
 * try, or labels a metric.
 */
export function trustedIssuer(token: string, issuers: readonly string[]) {
  let issuer: string | undefined;
  try {
    issuer = decodeJwt(token).iss;
  } catch {
    return;
  }
  return issuer && issuers.includes(issuer) ? issuer : undefined;
}

function verify(
  token: string,
  keys: JWTVerifyGetKey,
  issuer: string,
  policy: WorkloadIdentityPolicy
) {
  return jwtVerify(token, keys, {
    algorithms: ["RS256"],
    issuer,
    audience: policy.audience,
    subject: policy.subject,
    requiredClaims: ["iss", "aud", "sub", "iat", "exp"],
    clockTolerance: CLOCK_TOLERANCE_SECONDS,
  });
}

/** Keys are local by now, so any JOSE failure is the token's fault. */
function rejected(error: unknown): false {
  if (error instanceof errors.JOSEError) return false;
  throw error;
}

/** A service's caller: a workload identity when trusted issuers are configured, else a shared token. */
export type ServiceCaller =
  | { kind: "workload"; policy: WorkloadIdentityPolicy }
  | { kind: "sharedToken"; token: string };

/** True when `bearer` authenticates `caller`. Throws WorkloadIdentityUnavailableError. */
export async function serviceCallerAuthenticated(
  bearer: string | undefined,
  caller: ServiceCaller
): Promise<boolean> {
  if (!bearer) return false;
  if (caller.kind === "workload") return verifyWorkloadToken(bearer, caller.policy);
  const actual = Buffer.from(bearer);
  const wanted = Buffer.from(caller.token);
  return actual.length === wanted.length && timingSafeEqual(actual, wanted);
}

const Discovery = z.object({ issuer: z.string(), jwks_uri: z.string().url() });

/** One issuer's JWKS, found by OIDC discovery, cached per process and fetched one at a time. */
class IssuerKeys {
  #keys?: { get: JWTVerifyGetKey; fetchedAt: number };
  #fetching?: Promise<JWTVerifyGetKey>;
  #warm = false;
  // Separate from #keys.fetchedAt, so a routine refresh never delays fetching a newly published key.
  #rotationFetchedAt?: number;
  // Trusted issuers only, so a bounded metric label.
  readonly #host: string;

  constructor(private readonly issuer: string) {
    this.#host = new URL(issuer).host;
  }

  get(): Promise<JWTVerifyGetKey> {
    if (this.#keys && Date.now() - this.#keys.fetchedAt < KEYS_MAX_AGE_MS) {
      return Promise.resolve(this.#keys.get);
    }
    keyCacheMisses.add(1, { issuer_host: this.#host, reason: this.#keys ? "expired" : "cold" });
    return this.#fetch("request");
  }

  /**
   * Keys newer than `stale`: an in-flight or completed fetch, else a new one. Undefined when an
   * unknown key id already started a fetch within the cooldown.
   */
  async refreshed(stale: JWTVerifyGetKey): Promise<JWTVerifyGetKey | undefined> {
    if (this.#fetching) return this.#fetching;
    if (this.#keys && this.#keys.get !== stale) return this.#keys.get;
    const now = Date.now();
    if (this.#rotationFetchedAt && now - this.#rotationFetchedAt < KEYS_REFETCH_COOLDOWN_MS) return;
    this.#rotationFetchedAt = now;
    return this.#fetch("rotation");
  }

  /** Fetches now, then ahead of expiry. A failed refresh keeps cached keys until they expire. */
  keepWarm(): Promise<unknown> {
    if (this.#warm) return Promise.resolve();
    this.#warm = true;
    const refresh = () =>
      this.#fetch("background").catch((error: Error) =>
        logger.warn("Workload identity key refresh failed", { error: error.message })
      );
    const schedule = () => {
      setTimeout(
        () => {
          void refresh();
          schedule();
        },
        KEYS_REFRESH_INTERVAL_MS + Math.random() * KEYS_REFRESH_JITTER_MS
      ).unref();
    };
    schedule();
    return refresh();
  }

  #fetch(trigger: "request" | "rotation" | "background") {
    if (!this.#fetching) {
      const startedAt = performance.now();
      this.#fetching = this.#load()
        .then(
          (keys) => {
            this.#record(trigger, "success", startedAt);
            return keys;
          },
          (error) => {
            this.#record(trigger, "error", startedAt);
            throw error;
          }
        )
        .finally(() => (this.#fetching = undefined));
    }
    return this.#fetching;
  }

  #record(trigger: string, outcome: string, startedAt: number) {
    keyFetchDuration.record(performance.now() - startedAt, {
      issuer_host: this.#host,
      trigger,
      outcome,
    });
  }

  async #load(): Promise<JWTVerifyGetKey> {
    try {
      const discovery = Discovery.parse(
        await fetchJson(`${this.issuer}/.well-known/openid-configuration`)
      );
      if (discovery.issuer !== this.issuer) throw new Error("discovery names another issuer");
      // The issuer is allowlisted, so the key location it advertises is trusted too, but never over
      // weaker transport than the issuer's own.
      const jwksUri = new URL(discovery.jwks_uri);
      if (jwksUri.protocol !== new URL(this.issuer).protocol) {
        throw new Error("JWKS must use the issuer's scheme");
      }
      const get = createLocalJWKSet((await fetchJson(jwksUri.href)) as JSONWebKeySet);
      this.#keys = { get, fetchedAt: Date.now() };
      return get;
    } catch (error) {
      throw new WorkloadIdentityUnavailableError(
        `Workload identity keys unavailable for ${this.issuer}: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }
  }
}

async function fetchJson(url: string): Promise<unknown> {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    redirect: "error",
  });
  if (!response.ok) throw new Error(`${url} returned ${response.status}`);
  return response.json();
}

// Survives dev reloads, so background refreshes are never duplicated.
const issuers = singleton("workloadIdentityIssuerKeys", () => new Map<string, IssuerKeys>());

/**
 * Fetches each trusted issuer's keys now and keeps them fresh in the background, so verifying a
 * token does not wait on the issuer. Keys are cached per process, so every process that verifies
 * tokens should call this. Resolves once the first fetches settle; it never rejects.
 */
export function startWorkloadIdentityKeyRefresh(trustedIssuers: readonly string[]) {
  return Promise.all(trustedIssuers.map((issuer) => issuerKeys(issuer).keepWarm()));
}

function issuerKeys(issuer: string) {
  let keys = issuers.get(issuer);
  if (!keys) {
    keys = new IssuerKeys(issuer);
    issuers.set(issuer, keys);
  }
  return keys;
}
