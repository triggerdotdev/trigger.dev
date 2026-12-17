import { calculateNextRetryDelay } from "@trigger.dev/core/v3/utils/retries";
import { describe, expect, it } from "vitest";
import { isFinalTriggerScheduledTaskAttempt, scheduleWorkerCatalog } from "./workerCatalog.js";

const { schema, retry } = scheduleWorkerCatalog["schedule.triggerScheduledTask"];

describe("scheduleWorkerCatalog", () => {
  it("accepts legacy payloads without an effective schedule time", () => {
    const exactScheduleTime = "2026-08-11T10:00:00.000Z";

    const payload = schema.parse({
      instanceId: "instance_123",
      exactScheduleTime,
    });

    expect(payload.exactScheduleTime).toEqual(new Date(exactScheduleTime));
    expect(payload.effectiveScheduleTime).toBeUndefined();
  });

  it("coerces nominal and effective schedule times for new payloads", () => {
    const exactScheduleTime = "2026-08-11T10:00:00.000Z";
    const effectiveScheduleTime = "2026-08-11T10:00:42.123Z";

    const payload = schema.parse({
      instanceId: "instance_123",
      exactScheduleTime,
      effectiveScheduleTime,
    });

    expect(payload.exactScheduleTime).toEqual(new Date(exactScheduleTime));
    expect(payload.effectiveScheduleTime).toEqual(new Date(effectiveScheduleTime));
  });
});

describe("isFinalTriggerScheduledTaskAttempt", () => {
  it("picks the same delivery the worker stops retrying after", () => {
    // The worker requeues a failed item while
    // `calculateNextRetryDelay(retry, attempt + 1)` returns a delay, and
    // dead-letters it as soon as that returns nothing.
    for (let attempt = 0; attempt <= retry.maxAttempts + 1; attempt++) {
      const workerWillRetry = calculateNextRetryDelay(retry, attempt + 1) !== undefined;

      expect(isFinalTriggerScheduledTaskAttempt(attempt)).toBe(!workerWillRetry);
    }
  });

  it("does not treat an earlier delivery as final", () => {
    expect(isFinalTriggerScheduledTaskAttempt(0)).toBe(false);
    expect(isFinalTriggerScheduledTaskAttempt(retry.maxAttempts - 2)).toBe(false);
    expect(isFinalTriggerScheduledTaskAttempt(retry.maxAttempts - 1)).toBe(true);
  });
});
