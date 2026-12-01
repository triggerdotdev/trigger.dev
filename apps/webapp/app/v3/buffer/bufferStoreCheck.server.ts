import { generateFriendlyId } from "@trigger.dev/core/v3/isomorphic";
import { logger } from "~/services/logger.server";
import {
  BufferResponseError,
  bufferUnavailableError,
  getBufferStore,
  jsonBody,
  type BufferStore,
} from "./bufferStore.server";

type ConditionalWriteSupport = { ok: true } | { ok: false; reason: string };

/** After the store couldn't be reached, the next buffered trigger tries the check again. */
const RECHECK_AFTER_ERROR_MS = 10_000;

/**
 * Whether the store honours `If-None-Match: *` and `If-Match` on PUT: a plain write, then four
 * conditional writes to a fresh probe key. Every buffered guarantee rests on them (numbered WAL
 * objects written once, leases renewed by compare-and-swap); a store that ignores them silently
 * overwrites, and some refuse them outright (MinIO before 2024 answers 404). Throws when the store
 * didn't answer (the plain write failed, or a conditional one timed out or got a 5xx), so the
 * answer stays unknown.
 */
export async function probeConditionalWrites(store: BufferStore): Promise<ConditionalWriteSupport> {
  const path = `probe/${generateFriendlyId("probe")}`;
  const key = store.key(path);
  const plainKey = `${key}-plain`;
  const body = jsonBody({ probe: true });
  const put = (ifMatch: string | undefined) =>
    store.client.putObjectConditional(key, body, "application/json", ifMatch);

  try {
    await store.client.putObject(plainKey, "{}", "application/json");
    try {
      const created = await put(undefined);
      if (created === "conflict") {
        return { ok: false, reason: "a create-only write (If-None-Match: *) to a new key got 412" };
      }
      if ((await put(undefined)) !== "conflict") {
        return {
          ok: false,
          reason: "If-None-Match: * is ignored (a create-only write replaced an existing object)",
        };
      }
      if ((await put('"0000000000000000"')) !== "conflict") {
        return { ok: false, reason: "If-Match is ignored (a write with a stale ETag succeeded)" };
      }
      if (!created.etag || (await put(created.etag)) === "conflict") {
        return { ok: false, reason: "If-Match with the object's current ETag got 412" };
      }
      return { ok: true };
    } catch (error) {
      // Only the store's own refusal (a 4xx, or 501) says it lacks them. A timeout, a reset or a
      // 5xx says nothing: the check stays unknown and runs again, instead of refusing every
      // buffered trigger as unsupported for a minute.
      const status = (error as { $metadata?: { httpStatusCode?: number } }).$metadata
        ?.httpStatusCode;
      if (status === undefined || (status >= 500 && status !== 501)) throw error;
      logger.warn("Buffer object store refused a conditional write", { status, error });
      return { ok: false, reason: `the object store answered a conditional write with ${status}` };
    }
  } finally {
    await Promise.all([
      store.client.deleteObject(key).catch(() => {}),
      store.client.deleteObject(plainKey).catch(() => {}),
    ]);
  }
}

/** A store found lacking is checked again this often, so upgrading it needs no restart. */
const RECHECK_UNSUPPORTED_MS = 60_000;

let known: ConditionalWriteSupport | undefined;
let checkedAt = 0;
let inflight: Promise<ConditionalWriteSupport | undefined> | undefined;
let failedAt = 0;

/**
 * The store's answer, probed once per process when it passes (a property of the deployment, not
 * data). Undefined while it's unknown: the store couldn't be reached, and buffered triggers get a
 * 503 until it answers.
 */
export async function conditionalWriteSupport(): Promise<ConditionalWriteSupport | undefined> {
  if (known && (known.ok || Date.now() - checkedAt < RECHECK_UNSUPPORTED_MS)) return known;
  if (inflight) return inflight;
  if (!known && Date.now() - failedAt < RECHECK_AFTER_ERROR_MS) return undefined;

  inflight = (async () => {
    let store: BufferStore;
    try {
      store = getBufferStore();
    } catch (error) {
      known = { ok: false, reason: error instanceof Error ? error.message : String(error) };
      checkedAt = Date.now();
      logger.error("Buffered tasks are disabled: no object store", { reason: known.reason });
      return known;
    }
    try {
      known = await probeConditionalWrites(store);
      checkedAt = Date.now();
      if (known.ok) {
        logger.info("Buffer object store supports conditional writes");
      } else {
        logger.error("Buffered tasks are disabled: the object store lacks conditional writes", {
          reason: known.reason,
        });
      }
      return known;
    } catch (error) {
      failedAt = Date.now();
      if (known) checkedAt = failedAt;
      logger.warn("Buffer object store check failed; retrying later", { error });
      return undefined;
    } finally {
      inflight = undefined;
    }
  })();
  return inflight;
}

/**
 * Refuses a buffered trigger when the store can't hold buffered items. The caller learns where to
 * look; the server log (above) names what's missing.
 */
export async function assertBufferStoreSupported() {
  const support = await conditionalWriteSupport();
  // Unknown until the store answers once: an item stored now may sit on a store no consumer can use.
  if (!support) throw bufferUnavailableError();
  if (!support.ok) {
    throw new BufferResponseError(
      `Buffered tasks aren't available on this server. If you run it, its log says why ` +
        `(search for "Buffered tasks are disabled").`,
      501,
      // Retrying can't help until the server is reconfigured.
      { "x-should-retry": "false" }
    );
  }
}
