import type { Span } from "@opentelemetry/api";
import { BUFFER_ENVELOPE_PACKET_TYPE } from "@trigger.dev/core/v3";
import { createHmac } from "node:crypto";
import { $replica, prisma } from "~/db.server";
import { runStore } from "../runStore.server";
import { env } from "~/env.server";
import { findEnvironmentById } from "~/models/runtimeEnvironment.server";
import { TriggerFailedTaskService } from "~/runEngine/services/triggerFailedTask.server";
import type { AuthenticatedEnvironment } from "~/services/apiAuth.server";
import { logger } from "~/services/logger.server";
import { hasUnstorableText, isUnstorableTextError } from "~/utils/prismaErrors";
import { withoutRunDebugLogs } from "../eventRepository/index.server";
import { OutOfEntitlementError } from "../outOfEntitlementError.server";
import { engine } from "../runEngine.server";
import { QueueSizeLimitExceededError, ServiceValidationError } from "../services/common.server";
import { TriggerTaskService } from "../services/triggerTask.server";
import type { LoggedWindow } from "./bufferShard.server";
import type { BufferTickMemo } from "./bufferTickMemo.server";
import { tracer } from "../tracer.server";
import { startSpan } from "../tracing.server";
import { bufferMetrics } from "./bufferMetrics.server";
import { REQUEST_TIMEOUT_MS } from "./bufferStore.server";
import { currentBufferConfig } from "./bufferTaskItems.server";

const IDEMPOTENCY_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * A window's trigger gives up after this long, freeing its slot in the consumer's trigger pool, and
 * the window is retried with its environment backing off. The payload store's client has no request
 * timeout, so a stalled envelope upload would otherwise hold its slot until TCP gives up, and enough
 * of them stop every environment's windows. Three of the buffer store's no-progress timeouts: the
 * run's database writes plus a 3MB envelope uploaded at 200KB/s or more still finish.
 */
const TRIGGER_DEADLINE_MS = 3 * REQUEST_TIMEOUT_MS;

/**
 * Calls past their deadline keep running (uploading an envelope the store may be stalling on). Once
 * this many are, a consumer starts no new window attempts until some finish.
 */
const MAX_OVERDUE_TRIGGERS = 8;

/**
 * A failure that retrying won't fix: no entitlement, a request the task can't take (its version
 * can't run, no worker group), or text Postgres can't store (a NUL or lone surrogate in an item's
 * options). A full queue, a 429 or a 5xx is transient.
 */
function isPermanentWindowFailure(error: unknown): boolean {
  if (error instanceof OutOfEntitlementError) return true;
  if (isUnstorableTextError(error)) return true;
  if (!(error instanceof ServiceValidationError)) return false;
  if (error instanceof QueueSizeLimitExceededError) return false;
  const status = error.status ?? 400;
  return status >= 400 && status < 500 && status !== 429;
}

/** When the window was due: its deadline, or when it closed full before it. */
const dueAt = (window: LoggedWindow) => Math.min(window.closedAt, window.deadline);

/**
 * A window's run gets the merged tags of its items, up to 10. Blank tags are dropped, as triggers
 * drop them, and so are tags Postgres can't store (a NUL or an unpaired surrogate), so the failed
 * run that holds a window whose run couldn't be created can still be written.
 */
const windowTags = (window: LoggedWindow) =>
  [
    ...new Set(
      window.items
        .flatMap(({ item }) => item.tags ?? [])
        .filter((tag) => tag.trim().length > 0 && !hasUnstorableText(tag))
    ),
  ].slice(0, 10);

/**
 * A buffer key can be customer data (a user id, an email): spans carry a short hash, enough to
 * tell windows of one key apart and to match a key support already has. Keyed with the server's
 * encryption key so a guessable key can't be recovered from a trace by hashing candidates.
 */
export function bufferKeyHash(bufferKey: string) {
  return createHmac("sha256", env.ENCRYPTION_KEY)
    .update(`buffer-key-hash\0${bufferKey}`)
    .digest("hex")
    .slice(0, 16);
}

/** Creates a window's run, idempotent on `buffer:<windowId>`. */
export class BufferWindowTrigger {
  /** Windows whose trigger call hasn't settled, even past its deadline. */
  private readonly inFlight = new Set<string>();
  private overdue = 0;

  constructor(
    private readonly deadlineMs = TRIGGER_DEADLINE_MS,
    private readonly maxOverdue = MAX_OVERDUE_TRIGGERS
  ) {}

  /** Too many calls are past their deadline: no window is tried until some finish. */
  get saturated() {
    return this.overdue >= this.maxOverdue;
  }

  /** The window's earlier call hasn't settled, or the trigger is saturated: not tried now. */
  busy(windowId: string) {
    return this.saturated || this.inFlight.has(windowId);
  }

  /**
   * True once the run exists (or the window can never run); false to retry later. One span per
   * attempt, with the window's id, shard, items, close reason and delay, and the run it created,
   * so support can go from a run (its idempotency key is `buffer:<windowId>`) to the window and back.
   */
  trigger(window: LoggedWindow, firstAttempt: boolean, memo: BufferTickMemo): Promise<boolean> {
    return startSpan(
      tracer,
      "buffer.window.trigger",
      (span) => this.attempt(window, firstAttempt, memo, span),
      {
        attributes: {
          "buffer.window_id": window.id,
          "buffer.shard": Number(window.id.split(":")[1]),
          "buffer.task": window.task,
          "buffer.key_hash": bufferKeyHash(window.bufferKey),
          "buffer.region": window.region ?? "",
          "buffer.items": window.items.length,
          "buffer.close_reason": window.closeReason,
          "buffer.first_item_at": window.firstAt,
          "buffer.closed_at": window.closedAt,
          "buffer.close_delay_ms": Date.now() - dueAt(window),
          "buffer.first_attempt": firstAttempt,
        },
      }
    );
  }

  private async attempt(
    window: LoggedWindow,
    firstAttempt: boolean,
    memo: BufferTickMemo,
    span: Span
  ): Promise<boolean> {
    // An earlier call for this window may still be uploading its envelope: one at a time.
    if (this.busy(window.id)) {
      span.setAttribute("buffer.deferred", true);
      return false;
    }
    let environment: AuthenticatedEnvironment | null = null;
    const payload = JSON.stringify({
      items: window.items.map(({ item }) => ({ data: item.data, dataType: item.dataType })),
    });
    try {
      environment = await memo(`env:${window.envId}`, () => findEnvironmentById(window.envId));
      if (!environment) {
        logger.error("Buffer window's environment is gone, dropping it", {
          envId: window.envId,
          windowId: window.id,
          items: window.items.length,
        });
        this.record(window, "dropped", span);
        return true;
      }
      const env = environment;
      span.setAttributes({
        "$trigger.env.id": env.id,
        "$trigger.org.id": env.organizationId,
        "$trigger.project.id": env.projectId,
      });

      const tags = windowTags(window);
      const idempotencyKey = `buffer:${window.id}`;

      // A retried window may already have its run (an earlier attempt passed its deadline, or the
      // previous owner stopped before logging it triggered). Any such run counts, even a failed or
      // expired one, whose key a plain trigger would clear and run again: its items ran once.
      if (!firstAttempt) {
        const existing = await runStore.findRun(
          { runtimeEnvironmentId: env.id, taskIdentifier: window.task, idempotencyKey },
          { select: { friendlyId: true } },
          prisma
        );
        if (existing) {
          span.setAttributes({ "buffer.run_id": existing.friendlyId, "buffer.cached": true });
          return true;
        }
      }

      // A deploy since the items were accepted can make the task a regular one (which would take
      // the envelope as its payload) or remove it (its run would wait for a version that never
      // comes). A deploy between this check and the trigger still can.
      let task = await memo(`task:${env.id}:${window.task}`, () =>
        currentBufferConfig(env, window.task)
      );
      // The cache and the replica can trail a rollback: only the primary's answer fails the window.
      if (!task?.buffer) {
        task = await memo(`task-primary:${env.id}:${window.task}`, () =>
          currentBufferConfig(env, window.task, prisma)
        );
      }
      if (!task?.buffer) {
        throw new ServiceValidationError(
          task
            ? `"${window.task}" isn't a buffered task in its current version.`
            : `"${window.task}" isn't in its environment's current version.`,
          400
        );
      }

      // Past the deadline the slot is freed and the window retried. The call itself runs on: a run
      // it still creates is found by its key on the retry.
      let timer: ReturnType<typeof setTimeout> | undefined;
      let late = false;
      const passed = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          late = true;
          this.overdue++;
          reject(new Error(`Window trigger passed its ${this.deadlineMs}ms deadline`));
        }, this.deadlineMs);
      });
      const triggered = withoutRunDebugLogs(() =>
        new TriggerTaskService().call(
          window.task,
          env,
          {
            payload,
            options: {
              payloadType: BUFFER_ENVELOPE_PACKET_TYPE,
              tags: tags.length > 0 ? tags : undefined,
              region: window.region,
              test: window.items.every(({ item }) => item.test === true) || undefined,
              // The items were acknowledged when they were buffered: the run must not expire.
              ttl: 0,
            },
          },
          {
            idempotencyKey,
            idempotencyKeyExpiresAt: new Date(Date.now() + IDEMPOTENCY_TTL_MS),
            triggerSource: "buffer",
            customIcon: "buffered",
            triggerAction: "trigger",
            bufferAnnotation: {
              bufferKey: window.bufferKey || undefined,
              region: window.region,
              itemCount: window.items.length,
              closeReason: window.closeReason,
              firstItemAt: window.firstAt,
              closedAt: window.closedAt,
              // A window rebuilt from the log only knows its item count; each item has the limit.
              maxItems: window.items[0]?.item.maxItems ?? window.maxItems,
              maxDelayMs: window.deadline - window.firstAt,
            },
          }
        )
      );
      this.inFlight.add(window.id);
      void triggered
        .catch(() => undefined)
        .finally(() => {
          this.inFlight.delete(window.id);
          if (late) this.overdue--;
        });
      const result = await Promise.race([triggered, passed]).finally(() => clearTimeout(timer));

      span.setAttributes({
        "buffer.run_id": result?.run.friendlyId ?? "",
        "buffer.cached": result?.isCached ?? false,
      });
      // A run that already existed (a new owner re-triggering) was counted when it was created.
      if (!result?.isCached) this.record(window, "run", span);
      logger.debug("Buffer window triggered", {
        envId: window.envId,
        windowId: window.id,
        runId: result?.run.friendlyId,
        isCached: result?.isCached,
        items: window.items.length,
        closeReason: window.closeReason,
        closeDelayMs: Date.now() - dueAt(window),
      });
      return true;
    } catch (error) {
      if (environment && isPermanentWindowFailure(error)) {
        return this.fail(window, environment, payload, error as Error, span);
      }
      bufferMetrics.windowTriggerFailures.add(1);
      span.setAttribute("buffer.retry", true);
      // Retried with the environment backing off; the trigger_backoff metrics alert if it lasts.
      logger.warn("Buffer window trigger failed, will retry", {
        envId: window.envId,
        windowId: window.id,
        items: window.items.length,
        error,
      });
      return false;
    }
  }

  private record(window: LoggedWindow, outcome: "run" | "failed_run" | "dropped", span: Span) {
    const labels = { close_reason: window.closeReason };
    span.setAttribute("buffer.outcome", outcome);
    bufferMetrics.windowsTriggered.add(1, { ...labels, outcome });
    bufferMetrics.windowItems.record(window.items.length, labels);
    bufferMetrics.windowCloseDelay.record(Math.max(0, Date.now() - dueAt(window)), labels);
  }

  /**
   * A window that can never become a run as is becomes a failed run holding every item, so
   * nothing is dropped and it can be replayed once the cause is fixed.
   */
  private async fail(
    window: LoggedWindow,
    environment: AuthenticatedEnvironment,
    payload: string,
    error: Error,
    span: Span
  ): Promise<boolean> {
    // shortcut: a failed run has no idempotency key, so an owner that dies after creating it and
    // before logging the window triggered leaves a second failed run with the same items for the
    // next owner. Both are failed (nothing runs twice); give createFailedTaskRun a key if it matters.
    const runId = await new TriggerFailedTaskService({
      prisma,
      engine,
      replicaPrisma: $replica,
    }).call({
      taskId: window.task,
      environment,
      payload,
      payloadType: BUFFER_ENVELOPE_PACKET_TYPE,
      errorMessage:
        `This window of ${window.items.length} buffered ` +
        `${window.items.length === 1 ? "item" : "items"} couldn't run: ${error.message} ` +
        `Replay it once that's fixed.`,
      tags: windowTags(window),
    });
    logger.warn("Buffer window can't run, created a failed run", {
      envId: window.envId,
      windowId: window.id,
      runId,
      items: window.items.length,
      error: error.message,
    });
    if (runId !== null) {
      span.setAttribute("buffer.run_id", runId);
      this.record(window, "failed_run", span);
    }
    return runId !== null;
  }
}
