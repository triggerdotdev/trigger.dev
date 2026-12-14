import { describe, expect, it } from "vitest";
import { z } from "zod/v4";
import { RunTokenHeartbeatReport } from "./runTokenRefresh.js";
import {
  WorkerApiRunHeartbeatRequestBody,
  WorkerApiRunHeartbeatResponseBody,
} from "./supervisor/schemas.js";
import { WorkloadHeartbeatRequestBody } from "./workload/schemas.js";

const environmentToken = { expiresAt: 1_800_000_000, trigger: "restore" };

describe("environmentToken on a run heartbeat", () => {
  it("is carried by both heartbeat bodies, beside the other reports", () => {
    const runToken = { expiresAt: 1_800_003_600, trigger: "restore" };

    for (const schema of [WorkloadHeartbeatRequestBody, WorkerApiRunHeartbeatRequestBody]) {
      expect(schema.parse({ runToken, environmentToken })).toEqual({ runToken, environmentToken });
    }
  });

  // Catches: a heartbeat from a runner built before the field parsing differently.
  it("is absent from an earlier runner's heartbeat, which parses as before", () => {
    const telemetryToken = { expiresAt: 1_800_000_000, trigger: "heartbeat" };

    expect(WorkerApiRunHeartbeatRequestBody.parse({ cpu: 0, memory: 0, telemetryToken })).toEqual({
      cpu: 0,
      memory: 0,
      telemetryToken,
    });
    expect(WorkerApiRunHeartbeatRequestBody.parse({})).toEqual({});
  });

  // Catches: a supervisor or webapp built before the field refusing the heartbeat, or reading
  // the report as one on a telemetry token. This is the body as those builds define it.
  it("is dropped whole by a supervisor or webapp built before the field", () => {
    const earlierBody = z.object({
      cpu: z.number().optional(),
      memory: z.number().optional(),
      runToken: RunTokenHeartbeatReport.optional().catch(undefined),
      telemetryToken: RunTokenHeartbeatReport.optional().catch(undefined),
    });

    expect(earlierBody.parse({ cpu: 0, environmentToken })).toEqual({ cpu: 0 });
  });

  // Catches: a report this build can't read failing the heartbeat that keeps the run alive.
  it("never fails the heartbeat when it can't be read", () => {
    expect(
      WorkerApiRunHeartbeatRequestBody.parse({ cpu: 0, environmentToken: { expiresAt: "soon" } })
    ).toEqual({ cpu: 0 });
  });

  it("is answered in the response field a telemetry token's report is answered in", () => {
    // Catches: a runner built before the field failing on a response it has always read.
    expect(WorkerApiRunHeartbeatResponseBody.parse({ ok: true, telemetryToken: "token" })).toEqual({
      ok: true,
      telemetryToken: "token",
    });
  });
});
