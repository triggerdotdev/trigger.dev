import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.setConfig({ testTimeout: 60_000 });
import { createAlert, type Alert } from "../storage/alertStore.server";
import type { PrismaClient } from "@trigger.dev/database";
import { startAlertsPostgres } from "../../../../../test/helpers/alertTables";
import {
  createInMemoryCurrentReadingCache,
  getCurrentReading,
  type GetCurrentReadingDeps,
} from "./currentReading.server";
import type { EvaluateBindingFn } from "./evaluateAlert.server";

function alertFixture(overrides: Partial<Alert> = {}): Alert {
  return {
    id: "alert_1",
    organizationId: "org_1",
    projectId: "proj_1",
    environmentId: "env_1",
    capabilityKey: "queue.depth",
    params: { queue: "worker-1" },
    condition: { kind: "threshold", operator: ">", value: 100, windowSec: 300 },
    query: null,
    expiresAt: null,
    lifecycle: "active",
    attention: "clear",
    observedCondition: "unknown",
    observedConditionChangedAt: null,
    pendingMetSince: null,
    evaluatorState: null,
    evaluationLeaseId: null,
    evaluationLeaseUntil: null,
    lastEvaluatedAt: null,
    nextEvaluationAt: null,
    notifiers: [],
    name: "Queue depth high",
    createdBy: "user_1",
    createdAt: new Date("2026-09-01T00:00:00Z"),
    updatedAt: new Date("2026-09-01T00:00:00Z"),
    resolvedAt: null,
    resolvedBy: null,
    stoppedAt: null,
    stoppedBy: null,
    ...overrides,
  } as Alert;
}

describe("getCurrentReading", () => {
  it("returns the dispatcher's result as available and never calls applyEvaluationOutcome", async () => {
    const alert = alertFixture();
    let calls = 0;
    const evaluateBinding: EvaluateBindingFn = async () => {
      calls++;
      return { result: { kind: "stateful", outcome: "met", facts: { value: 150 } } };
    };

    const reading = await getCurrentReading(alert, {
      evaluateBinding,
      cache: createInMemoryCurrentReadingCache(),
    });

    expect(reading.status).toBe("available");
    if (reading.status === "available") {
      expect(reading.result.facts).toEqual({ value: 150 });
    }
    expect(calls).toBe(1);
  });

  it("degrades to unavailable with lastError when the dispatcher throws", async () => {
    const alert = alertFixture();
    const evaluateBinding: EvaluateBindingFn = async () => {
      throw new Error("clickhouse unavailable");
    };

    const reading = await getCurrentReading(alert, {
      evaluateBinding,
      cache: createInMemoryCurrentReadingCache(),
    });

    expect(reading.status).toBe("unavailable");
    if (reading.status === "unavailable") {
      expect(reading.lastError).toBe("clickhouse unavailable");
    }
  });

  it("degrades to unavailable when the capability key is unknown", async () => {
    const alert = alertFixture({ capabilityKey: "not.a.real.capability" });
    const evaluateBinding: EvaluateBindingFn = async () => {
      throw new Error("should not be called");
    };

    const reading = await getCurrentReading(alert, {
      evaluateBinding,
      cache: createInMemoryCurrentReadingCache(),
    });

    expect(reading).toMatchObject({ status: "unavailable" });
  });

  it("serves a cached reading within the TTL instead of calling the dispatcher again", async () => {
    const alert = alertFixture();
    let calls = 0;
    const evaluateBinding: EvaluateBindingFn = async () => {
      calls++;
      return { result: { kind: "stateful", outcome: "met", facts: { value: calls } } };
    };
    const cache = createInMemoryCurrentReadingCache();
    const deps: GetCurrentReadingDeps = { evaluateBinding, cache, cacheTtlMs: 30_000 };

    const first = await getCurrentReading(alert, deps);
    const second = await getCurrentReading(alert, deps);

    expect(calls).toBe(1);
    expect(second).toBe(first);
  });

  it("re-evaluates once the cache entry is older than the TTL", async () => {
    const alert = alertFixture();
    let calls = 0;
    const evaluateBinding: EvaluateBindingFn = async () => {
      calls++;
      return { result: { kind: "stateful", outcome: "met", facts: { value: calls } } };
    };
    const cache = createInMemoryCurrentReadingCache();
    let now = new Date("2026-09-17T00:00:00Z");

    await getCurrentReading(alert, { evaluateBinding, cache, cacheTtlMs: 1000, now: () => now });
    now = new Date(now.getTime() + 1001);
    await getCurrentReading(alert, { evaluateBinding, cache, cacheTtlMs: 1000, now: () => now });

    expect(calls).toBe(2);
  });

  it("joins a running evaluation and clears it once it settles", async () => {
    const alert = alertFixture({ id: "alert_join" });
    let calls = 0;
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const evaluateBinding: EvaluateBindingFn = async () => {
      calls++;
      await gate;
      return { result: { kind: "stateful", outcome: "met", facts: { value: calls } } };
    };
    const inFlight = new Map();
    let now = new Date("2026-09-17T00:00:00Z");
    const deps: GetCurrentReadingDeps = {
      evaluateBinding,
      inFlight,
      cache: createInMemoryCurrentReadingCache(),
      cacheTtlMs: 1000,
      now: () => now,
    };

    const both = Promise.all([getCurrentReading(alert, deps), getCurrentReading(alert, deps)]);
    release();
    const [first, second] = await both;
    const settledCalls = calls;
    now = new Date(now.getTime() + 1001);
    await getCurrentReading(alert, deps);

    expect(second).toBe(first);
    expect(settledCalls).toBe(1);
    expect(inFlight.size).toBe(0);
    expect(calls).toBe(2);
  });

  it("gives up on a hung evaluation so a later call starts a fresh one", async () => {
    const alert = alertFixture({ id: "alert_hung" });
    let calls = 0;
    const evaluateBinding: EvaluateBindingFn = () => {
      calls++;
      return new Promise(() => {});
    };
    let now = new Date("2026-09-17T00:00:00Z");
    const warnings: unknown[] = [];
    const deps: GetCurrentReadingDeps = {
      evaluateBinding,
      cache: createInMemoryCurrentReadingCache(),
      cacheTtlMs: 1000,
      evaluationCeilingMs: 20,
      now: () => now,
      logger: { warn: (_message, fields) => warnings.push(fields) },
    };

    const reading = await getCurrentReading(alert, deps);
    now = new Date(now.getTime() + 1001);
    await getCurrentReading(alert, deps);

    expect(reading).toMatchObject({ status: "unavailable", lastError: "Evaluation timed out" });
    expect(calls).toBe(2);
    expect(warnings[0]).toEqual({ alertId: "alert_hung", elapsedMs: 20 });
  });

  it.each([
    {
      change: "condition",
      edit: { condition: { kind: "threshold", operator: ">", value: 5, windowSec: 300 } },
    },
    { change: "query", edit: { query: "SELECT count() AS total FROM runs" } },
    { change: "params", edit: { params: { queue: "worker-2" } } },
    { change: "capabilityKey", edit: { capabilityKey: "queue.oldest_age" } },
  ])("does not serve a reading from before a $change change", async ({ edit }) => {
    let calls = 0;
    const evaluateBinding: EvaluateBindingFn = async () => {
      calls++;
      return { result: { kind: "stateful", outcome: "met", facts: { value: calls } } };
    };
    const deps: GetCurrentReadingDeps = {
      evaluateBinding,
      cache: createInMemoryCurrentReadingCache(),
    };

    await getCurrentReading(alertFixture({ id: "alert_edited" }), deps);
    const reading = await getCurrentReading(
      alertFixture({ id: "alert_edited", ...(edit as Partial<Alert>) }),
      deps
    );

    expect(reading).toMatchObject({ status: "available", result: { facts: { value: 2 } } });
  });

  it("reports a query alert that cannot run without evaluating it", async () => {
    let calls = 0;
    const evaluateBinding: EvaluateBindingFn = async () => {
      calls++;
      return { result: { kind: "stateful", outcome: "met", facts: { value: 1 } } };
    };

    const reading = await getCurrentReading(
      alertFixture({
        id: "alert_no_query",
        capabilityKey: "custom.query",
        condition: { kind: "threshold", operator: ">", value: 1, windowSec: 300 },
      }),
      { evaluateBinding, cache: createInMemoryCurrentReadingCache() }
    );

    expect(reading).toMatchObject({
      status: "available",
      result: { outcome: "unavailable", facts: { unavailableCode: "query_invalid:missing_query" } },
    });
    expect(calls).toBe(0);
  });

  it("takes no live reading for an occurrence alert", async () => {
    let calls = 0;
    const evaluateBinding: EvaluateBindingFn = async () => {
      calls++;
      return { result: { kind: "stateful", outcome: "met", facts: {} } };
    };

    const reading = await getCurrentReading(
      alertFixture({ id: "alert_match", condition: { kind: "occurrence" } }),
      { evaluateBinding, cache: createInMemoryCurrentReadingCache() }
    );

    expect(reading.status).toBe("unavailable");
    expect(calls).toBe(0);
  });

  it("gives up on a slot that is not granted within the ceiling and hands back a late one", async () => {
    let granted = (_release: (() => unknown) | undefined) => {};
    const late = new Promise<(() => unknown) | undefined>((resolve) => (granted = resolve));
    let released = 0;
    const inFlight = new Map();

    const reading = await getCurrentReading(alertFixture({ id: "alert_slow_slot" }), {
      evaluateBinding: async () => ({ result: { kind: "stateful", outcome: "met", facts: {} } }),
      cache: createInMemoryCurrentReadingCache(),
      inFlight,
      evaluationCeilingMs: 20,
      admit: () => late,
    });
    granted(() => released++);
    await vi.waitFor(() => expect(released).toBe(1));

    expect(reading).toMatchObject({ status: "unavailable", lastError: "No reading slot is free" });
    expect(inFlight.size).toBe(0);
  });

  it("returns a finished reading without waiting for its slot to be released", async () => {
    const reading = await getCurrentReading(alertFixture({ id: "alert_slow_release" }), {
      evaluateBinding: async () => ({
        result: { kind: "stateful", outcome: "met", facts: { value: 3 } },
      }),
      cache: createInMemoryCurrentReadingCache(),
      admit: async () => () => new Promise(() => {}),
    });

    expect(reading).toMatchObject({ status: "available", result: { facts: { value: 3 } } });
  });

  it("does not pass a refused slot on to a caller without admission", async () => {
    const alert = alertFixture({ id: "alert_shared_refusal" });
    const shared = { cache: createInMemoryCurrentReadingCache(), inFlight: new Map() };
    const evaluateBinding: EvaluateBindingFn = async () => ({
      result: { kind: "stateful", outcome: "met", facts: { value: 4 } },
    });

    const [, dashboard] = await Promise.all([
      getCurrentReading(alert, { ...shared, evaluateBinding, admit: async () => undefined }),
      getCurrentReading(alert, { ...shared, evaluateBinding }),
    ]);

    expect(dashboard).toMatchObject({ status: "available", result: { facts: { value: 4 } } });
  });

  function slowSlots(cap: number) {
    let held = 0;
    let asked = 0;
    const admit = async () => {
      asked++;
      const granted = held < cap;
      if (granted) held++;
      await new Promise((resolve) => setTimeout(resolve, 20));
      return granted
        ? () => {
            held--;
          }
        : undefined;
    };
    return { admit, held: () => held, asked: () => asked };
  }

  function gatedBinding() {
    let calls = 0;
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const evaluateBinding: EvaluateBindingFn = async () => {
      calls++;
      await gate;
      return { result: { kind: "stateful", outcome: "met", facts: { value: 5 } } };
    };
    return { evaluateBinding, release: () => release(), calls: () => calls };
  }

  it.each([0, 2])(
    "an admitted caller joins a reading started while it waited for a slot (cap %i)",
    async (cap) => {
      const alert = alertFixture({ id: `alert_join_wait_${cap}` });
      const slots = slowSlots(cap);
      const binding = gatedBinding();
      const shared = { cache: createInMemoryCurrentReadingCache(), inFlight: new Map() };

      const mcp = getCurrentReading(alert, {
        ...shared,
        evaluateBinding: binding.evaluateBinding,
        admit: slots.admit,
      });
      const dashboard = getCurrentReading(alert, {
        ...shared,
        evaluateBinding: binding.evaluateBinding,
      });
      await vi.waitFor(() => expect(slots.asked()).toBe(1));
      await new Promise((resolve) => setTimeout(resolve, 40));
      const heldWhileRunning = slots.held();
      binding.release();
      const readings = await Promise.all([mcp, dashboard]);

      expect(readings.map((r) => r.status)).toEqual(["available", "available"]);
      expect(binding.calls()).toBe(1);
      expect(heldWhileRunning).toBe(0);
    }
  );

  it("duplicate callers share one slot request so another alert still gets a slot", async () => {
    const slots = slowSlots(2);
    const binding = gatedBinding();
    const deps: GetCurrentReadingDeps = {
      evaluateBinding: binding.evaluateBinding,
      cache: createInMemoryCurrentReadingCache(),
      inFlight: new Map(),
      admit: slots.admit,
    };
    const a = alertFixture({ id: "alert_burst_a" });
    const b = alertFixture({ id: "alert_burst_b" });

    const burst = Promise.all([
      getCurrentReading(a, deps),
      getCurrentReading(a, deps),
      getCurrentReading(b, deps),
    ]);
    await vi.waitFor(() => expect(binding.calls()).toBe(2));
    binding.release();
    const readings = await burst;
    await vi.waitFor(() => expect(slots.held()).toBe(0));

    expect(readings.map((r) => r.status)).toEqual(["available", "available", "available"]);
    expect(binding.calls()).toBe(2);
  });

  it("caps the in-memory cache size instead of growing without bound", async () => {
    const cache = createInMemoryCurrentReadingCache({ maxSize: 5 });
    const evaluateBinding: EvaluateBindingFn = async () => ({
      result: { kind: "stateful", outcome: "met", facts: {} },
    });

    for (let i = 0; i < 20; i++) {
      await getCurrentReading(alertFixture({ id: `alert_${i}` }), { evaluateBinding, cache });
    }

    expect(cache.size()).toBeLessThanOrEqual(5);
  });
});

describe("getCurrentReading against the real production dispatcher", () => {
  let pg: Awaited<ReturnType<typeof startAlertsPostgres>>;
  let db: PrismaClient;

  beforeAll(async () => {
    pg = await startAlertsPostgres();
    db = pg.prisma;
  }, 120_000);

  afterAll(async () => {
    await pg?.stop();
  });

  async function rowCounts() {
    const [alertRows, eventRows, deliveryRows] = await Promise.all([
      db.alert.findMany(),
      db.alertEvent.findMany(),
      db.alertDelivery.findMany(),
    ]);
    return { alerts: alertRows.length, events: eventRows.length, deliveries: deliveryRows.length };
  }

  const fakeCompositeBinding: EvaluateBindingFn = async () => ({
    result: {
      kind: "stateful",
      outcome: "not_met",
      facts: {
        components: {
          flow: { outcome: "not_met", effectiveParams: {} },
          execution: { outcome: "not_met", effectiveParams: {} },
          liveness: { outcome: "not_met", effectiveParams: {} },
        },
      },
    },
  });

  it("never writes to the alerts/events/deliveries tables (row counts unchanged before/after)", async () => {
    const alert = await createAlert(db, {
      organizationId: "org_reading",
      projectId: "proj_reading",
      environmentId: "env_reading",
      capabilityKey: "health.all",
      params: { environmentId: "env_reading", scope: { type: "all" } },
      condition: { kind: "state", stateKey: "health" },
      createdBy: "user_reading",
      notifiers: [],
    });

    const before = await rowCounts();

    const reading = await getCurrentReading(alert as Alert, {
      evaluateBinding: fakeCompositeBinding,
      cache: createInMemoryCurrentReadingCache(),
    });

    const after = await rowCounts();

    expect(reading.status).toBe("available");
    expect(after).toEqual(before);

    const reread = await db.alert.findMany();
    const rereadRow = reread.find((row) => row.id === alert.id);
    expect(rereadRow?.lastEvaluatedAt).toBeNull();
    expect(rereadRow?.evaluationLeaseId).toBeNull();
  });
});
