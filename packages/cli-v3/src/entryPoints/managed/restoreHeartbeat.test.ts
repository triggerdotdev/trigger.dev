import type { RunTokenRefreshTrigger } from "@trigger.dev/core/v3/workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { oneAtATime } from "./oneAtATime.js";
import { heartbeatBeforeContinue } from "./restoreHeartbeat.js";
import { RunTokenRefresher } from "./runTokenRefresh.js";

const NOW_MS = 1_800_000_000_000;
const HOUR = 3_600;

function telemetryToken(expiresInSeconds: number) {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const claims = { run_id: "run_a", attempt: 1, exp: NOW_MS / 1_000 + expiresInSeconds };
  return `${encode({ alg: "ES256", kid: "key_a" })}.${encode(claims)}.signature`;
}

/**
 * A managed runner restored with an expired telemetry token, as the controller wires it: the
 * token's refresher, its heartbeats one at a time, and a platform that issues the run one
 * replacement and answers every other report with nothing. `answerAfterMs` is how long the
 * platform takes to answer each request, in the order they arrive, and `issuesOnRequest` the
 * request it issues the replacement on.
 */
function restoredRunner(answerAfterMs: number[], issuesOnRequest = 1) {
  const events: string[] = [];
  let requests = 0;

  const refresher = new RunTokenRefresher({
    runId: "run_a",
    attemptNumber: 1,
    initialToken: telemetryToken(-HOUR),
    install: async () => {
      events.push("installed");
      return { result: "success" };
    },
    now: () => Date.now(),
  });

  const sendHeartbeat = async (trigger: RunTokenRefreshTrigger) => {
    const report = refresher.report(trigger);
    events.push(`sent:${trigger}`);
    // The platform decides when the request arrives, and its answer takes a while to come back.
    const replacement = report && ++requests === issuesOnRequest ? telemetryToken(HOUR) : undefined;
    const delay = answerAfterMs.shift() ?? 0;
    if (delay === Infinity) await new Promise(() => {});
    await new Promise((resolve) => setTimeout(resolve, delay));
    await refresher.handleHeartbeatResponse(report, replacement);
  };

  const heartbeatOnce = oneAtATime(
    (heartbeat: { trigger: RunTokenRefreshTrigger; snapshotId: string }) =>
      sendHeartbeat(heartbeat.trigger)
  );

  const restore = async (snapshotId: string) => {
    const replacementsAtRestore = refresher.replacements;
    const inFlight = heartbeatOnce.inFlight();
    const outcome = await heartbeatBeforeContinue({
      inFlight: inFlight?.label.snapshotId === snapshotId ? inFlight.finished : undefined,
      stillNeeded: () => refresher.replacements === replacementsAtRestore,
      send: () => heartbeatOnce({ trigger: "restore", snapshotId }),
      sendAlongside: () => sendHeartbeat("restore"),
    });
    events.push("continued");
    return outcome;
  };

  return { events, refresher, heartbeatOnce, restore };
}

describe("heartbeatBeforeContinue", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW_MS });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  // Catches: a restore reporting beside the task process's own heartbeat. The platform issues
  // the replacement to that heartbeat and answers the restore's with nothing, so the run
  // continued on its expired token until the first answer arrived, here nine seconds later.
  it("waits for a heartbeat in flight to bring the replacement, and sends none of its own", async () => {
    const { events, refresher, heartbeatOnce, restore } = restoredRunner([9_000]);

    // The task process's heartbeat, in the moment before the restore reports.
    void heartbeatOnce({ trigger: "heartbeat", snapshotId: "snapshot_restored" });
    const restored = restore("snapshot_restored");
    await vi.advanceTimersByTimeAsync(9_000);

    await expect(restored).resolves.toEqual({ waited: "answered", sent: "no" });
    expect(events).toEqual(["sent:heartbeat", "installed", "continued"]);
    expect(refresher.isExpired).toBe(false);
  });

  it("reports once the heartbeat in flight was answered with nothing", async () => {
    // The platform could not sign a token when the first heartbeat arrived.
    const { events, heartbeatOnce, restore } = restoredRunner([200, 50], 2);

    void heartbeatOnce({ trigger: "heartbeat", snapshotId: "snapshot_restored" });
    const restored = restore("snapshot_restored");
    await vi.advanceTimersByTimeAsync(250);

    await expect(restored).resolves.toEqual({ waited: "answered", sent: "alone" });
    expect(events).toEqual(["sent:heartbeat", "sent:restore", "installed", "continued"]);
  });

  // Catches: a task process's heartbeat sent beside the restore's own report, which puts the
  // two in the same race the other way round.
  it("keeps other heartbeats out while its own report is in flight", async () => {
    const { events, heartbeatOnce, restore } = restoredRunner([3_000]);

    const restored = restore("snapshot_restored");
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(
      heartbeatOnce({ trigger: "heartbeat", snapshotId: "snapshot_restored" })
    ).resolves.toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);

    await expect(restored).resolves.toEqual({ waited: "nothing_in_flight", sent: "alone" });
    expect(events).toEqual(["sent:restore", "installed", "continued"]);
  });

  // Catches: a restore held up by a heartbeat that was in flight when the run was suspended.
  // It names the snapshot from before, so it is answered with nothing, if it is answered.
  it("does not wait for a heartbeat sent before the run was suspended", async () => {
    // The platform issues nothing to a heartbeat that names a snapshot the run has left.
    const { events, heartbeatOnce, restore } = restoredRunner([Infinity, 50], 2);

    void heartbeatOnce({ trigger: "heartbeat", snapshotId: "snapshot_before_suspend" });
    const restored = restore("snapshot_restored");
    await vi.advanceTimersByTimeAsync(50);

    await expect(restored).resolves.toEqual({ waited: "nothing_in_flight", sent: "alongside" });
    expect(events).toEqual(["sent:heartbeat", "sent:restore", "installed", "continued"]);
  });

  // Catches: a run that never continues because a heartbeat was never answered.
  it("stops waiting after 15 seconds, reports beside the heartbeat and continues", async () => {
    const { events, refresher, heartbeatOnce, restore } = restoredRunner([Infinity, 50]);

    void heartbeatOnce({ trigger: "heartbeat", snapshotId: "snapshot_restored" });
    const restored = restore("snapshot_restored");
    await vi.advanceTimersByTimeAsync(14_999);
    expect(events).toEqual(["sent:heartbeat"]);
    await vi.advanceTimersByTimeAsync(51);

    // The platform issued its one replacement to the heartbeat that was never answered, so the
    // run continues on the token it holds and later heartbeats report it again.
    await expect(restored).resolves.toEqual({ waited: "timed_out", sent: "alongside" });
    expect(events).toEqual(["sent:heartbeat", "sent:restore", "continued"]);
    expect(refresher.isExpired).toBe(true);
  });
});
