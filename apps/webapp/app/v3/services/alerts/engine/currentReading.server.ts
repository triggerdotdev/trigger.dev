import type { AlertCapability } from "@internal/alert-contracts";
import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { logger as defaultLogger } from "~/services/logger.server";
import { resolveAlertCapability } from "../queryAlerts/resolveAlertCapability.server";
import type { Alert } from "../storage/alertStore.server";
import type { EvaluateBindingFn, BindingResult } from "./evaluateAlert.server";

export type CurrentReading =
  | { status: "available"; result: BindingResult["result"]; observedAt: Date }
  | { status: "unavailable"; observedAt: Date; lastError?: string };

const DEFAULT_CACHE_TTL_MS = 30_000;
// Well past any realistic TTL, so a stale entry never lingers past a page reload cycle.
const DEFAULT_MAX_AGE_MS = 5 * 60_000;
const DEFAULT_MAX_SIZE = 500;
// Shared evaluations must settle, or every later caller for the alert joins a hung one.
const DEFAULT_EVALUATION_CEILING_MS = 60_000;
const TIMED_OUT = Symbol("timed out");

/**
 * Detail page "what does the capability see right now" read. Re-runs the same
 * production dispatcher the tick uses, but never calls applyEvaluationOutcome --
 * nothing is persisted. Cached per alert id so repeated page loads don't re-hit
 * ClickHouse/Postgres inside the TTL.
 */
export interface CurrentReadingCache {
  get(alertId: string): { at: number; value: CurrentReading } | undefined;
  set(alertId: string, entry: { at: number; value: CurrentReading }): void;
  size(): number;
}

export interface InMemoryCurrentReadingCacheOptions {
  maxSize?: number;
  maxAgeMs?: number;
}

/**
 * Bounded so a stream of distinct alert ids (or a long-lived worker process)
 * can't grow this without limit: every `set` first drops entries older than
 * `maxAgeMs`, then evicts the oldest (insertion order) until under `maxSize`.
 */
export function createInMemoryCurrentReadingCache(
  options: InMemoryCurrentReadingCacheOptions = {}
): CurrentReadingCache {
  const maxSize = options.maxSize ?? DEFAULT_MAX_SIZE;
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
  const store = new Map<string, { at: number; value: CurrentReading }>();

  return {
    get: (alertId) => store.get(alertId),
    size: () => store.size,
    set: (alertId, entry) => {
      for (const [key, existing] of store) {
        if (entry.at - existing.at > maxAgeMs) {
          store.delete(key);
        }
      }

      store.delete(alertId);
      store.set(alertId, entry);

      while (store.size > maxSize) {
        const oldestKey = store.keys().next().value;
        if (oldestKey === undefined) break;
        store.delete(oldestKey);
      }
    },
  };
}

const defaultCache = createInMemoryCurrentReadingCache();
const defaultInFlight = new Map<string, Promise<CurrentReading>>();

export interface GetCurrentReadingDeps {
  evaluateBinding: EvaluateBindingFn;
  cache?: CurrentReadingCache;
  /** Running evaluations by alert id; callers join one instead of starting another. */
  inFlight?: Map<string, Promise<CurrentReading>>;
  cacheTtlMs?: number;
  evaluationCeilingMs?: number;
  now?: () => Date;
  logger?: { warn: (message: string, fields?: Record<string, unknown>) => void };
  /** Asked before a new evaluation runs; returns its release, or undefined to refuse. */
  admit?: (alert: Alert) => Promise<(() => unknown) | undefined>;
}

const NO_SLOT = "No reading slot is free";

function timeout(ms: number) {
  const controller = new AbortController();
  const promise = sleep(ms, TIMED_OUT, { signal: controller.signal }).catch(() => undefined);
  return { promise, cancel: () => controller.abort() };
}

// One entry per alert definition, so an edit never serves a reading of the old one.
function readingKey(alert: Alert): string {
  const definition = JSON.stringify([
    alert.capabilityKey,
    alert.query,
    alert.params,
    alert.condition,
  ]);
  return `${alert.id}:${createHash("sha256").update(definition).digest("hex")}`;
}

export async function getCurrentReading(
  alert: Alert,
  deps: GetCurrentReadingDeps
): Promise<CurrentReading> {
  const now = deps.now ?? (() => new Date());
  const cache = deps.cache ?? defaultCache;
  const ttlMs = deps.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  const inFlight = deps.inFlight ?? defaultInFlight;
  const ceilingMs = deps.evaluationCeilingMs ?? DEFAULT_EVALUATION_CEILING_MS;

  const nowDate = now();
  const key = readingKey(alert);
  const existing = () => {
    const cached = cache.get(key);
    if (cached && now().getTime() - cached.at < ttlMs) return cached.value;
    return inFlight.get(key);
  };
  const hit = existing();
  if (hit) return hit;

  const target = readingTarget(alert, nowDate);
  if ("value" in target) {
    cache.set(key, { at: nowDate.getTime(), value: target.value });
    return target.value;
  }

  const start = (release: () => unknown) => {
    const evaluation = evaluate(alert, key, nowDate, {
      capability: target.capability,
      evaluateBinding: deps.evaluateBinding,
      cache,
      ceilingMs,
      logger: deps.logger ?? defaultLogger,
      release,
    }).finally(() => inFlight.delete(key));
    inFlight.set(key, evaluation);
    return evaluation;
  };
  const admit = deps.admit;
  if (!admit) return start(() => {});

  // Admitted callers for one definition share a single slot request.
  const pending = pendingAdmissions(inFlight);
  const waiting = pending.get(key);
  if (waiting) return waiting;
  const admission = (async (): Promise<CurrentReading> => {
    const admitted = await admitWithin(admit, alert, ceilingMs);
    if (!admitted) {
      return existing() ?? { status: "unavailable", observedAt: nowDate, lastError: NO_SLOT };
    }
    const joined = existing();
    if (joined) {
      releaseQuietly(admitted);
      return joined;
    }
    return start(admitted);
  })().finally(() => pending.delete(key));
  pending.set(key, admission);
  return admission;
}

const admissionsByInFlight = new WeakMap<object, Map<string, Promise<CurrentReading>>>();

function pendingAdmissions(inFlight: object) {
  const existing = admissionsByInFlight.get(inFlight);
  if (existing) return existing;
  const created = new Map<string, Promise<CurrentReading>>();
  admissionsByInFlight.set(inFlight, created);
  return created;
}

function releaseQuietly(release: () => unknown) {
  Promise.resolve()
    .then(release)
    .catch(() => {});
}

// A slot granted after the deadline is handed straight back.
async function admitWithin(
  admit: NonNullable<GetCurrentReadingDeps["admit"]>,
  alert: Alert,
  ms: number
): Promise<(() => unknown) | undefined> {
  const deadline = timeout(ms);
  const attempt = admit(alert).catch(() => undefined);
  const first = await Promise.race([attempt, deadline.promise]);
  deadline.cancel();
  if (first !== TIMED_OUT) return first;
  attempt.then((late) => late && releaseQuietly(late));
  return undefined;
}

function readingTarget(
  alert: Alert,
  nowDate: Date
): { value: CurrentReading } | { capability: AlertCapability } {
  if ((alert.condition as { kind?: unknown } | null)?.kind === "occurrence") {
    return { value: { status: "unavailable", observedAt: nowDate } };
  }
  const resolved = resolveAlertCapability(alert);
  if (!resolved) return { value: { status: "unavailable", observedAt: nowDate } };
  if (resolved.unavailable) {
    return {
      value: {
        status: "available",
        result: {
          kind: "stateful",
          outcome: "unavailable",
          facts: {
            unavailableReason: resolved.unavailable.reason,
            unavailableCode: resolved.unavailable.code,
          },
        },
        observedAt: nowDate,
      },
    };
  }
  return { capability: resolved.capability };
}

async function evaluate(
  alert: Alert,
  key: string,
  nowDate: Date,
  ctx: {
    capability: AlertCapability;
    evaluateBinding: EvaluateBindingFn;
    cache: CurrentReadingCache;
    ceilingMs: number;
    logger: NonNullable<GetCurrentReadingDeps["logger"]>;
    release: () => unknown;
  }
): Promise<CurrentReading> {
  const ceiling = timeout(ctx.ceilingMs);
  const settled = Promise.resolve()
    .then(() => ctx.evaluateBinding(alert, ctx.capability))
    .then(
      ({ result }) => ({ result }),
      (error: unknown) => ({ error })
    );
  // The slot is held until the evaluation itself settles, even past the ceiling.
  settled.then(() => releaseQuietly(ctx.release));
  const first = await Promise.race([settled, ceiling.promise]);
  ceiling.cancel();

  let value: CurrentReading;
  if (!first || first === TIMED_OUT) {
    ctx.logger.warn("Current alert reading hit its time ceiling", {
      alertId: alert.id,
      elapsedMs: ctx.ceilingMs,
    });
    value = { status: "unavailable", observedAt: nowDate, lastError: "Evaluation timed out" };
  } else {
    value =
      "result" in first
        ? { status: "available", result: first.result, observedAt: nowDate }
        : {
            status: "unavailable",
            observedAt: nowDate,
            lastError: (first.error instanceof Error
              ? first.error.message
              : String(first.error)
            ).slice(0, 500),
          };
  }

  ctx.cache.set(key, { at: nowDate.getTime(), value });
  return value;
}
