import { describe, expect, it } from "vitest";
import { z } from "zod/v4";
import {
  WorkerApiRunAttemptStartRequestBody,
  WorkerApiRunHeartbeatRequestBody,
  WorkerApiRunHeartbeatResponseBody,
} from "./supervisor/schemas.js";

// The CLI and SDK can be released before the supervisor and webapp that read their new fields,
// and older supervisors stay in service while the new ones roll out. These are the bodies as a
// supervisor and webapp from before the telemetry token fields define them, copied by hand
// (the run token report and the usage credential are the newest fields they know). Each is
// compiled as the supervisor compiles the core schemas, and as plain zod.
const report = z.object({
  expiresAt: z.number().int(),
  trigger: z.enum(["heartbeat", "restore"]),
  installation: z.any().optional().catch(undefined),
});
const earlierHeartbeat = z.object({
  cpu: z.number().optional(),
  memory: z.number().optional(),
  runToken: report.optional().catch(undefined),
  usageJwt: z
    .object({ expiresAt: z.number().finite(), attemptNumber: z.number().int().positive() })
    .optional()
    .catch(undefined),
});
const earlierHeartbeatResponse = z.object({
  ok: z.literal(true),
  runToken: z.string().optional(),
  usageJwt: z.string().optional(),
});
const earlierAttemptStart = z.object({
  isWarmStart: z.boolean().optional(),
  workerCell: z.string().max(64).optional().catch(undefined),
  workerLane: z.string().max(32).optional().catch(undefined),
  supportsRunTokenRefresh: z.boolean().optional().catch(undefined),
  supportsUsageJwtRefresh: z.boolean().optional().catch(undefined),
});

const compilers = [
  ["plain", <T extends z.ZodType>(schema: T) => schema],
  ["compiled", <T extends z.ZodType>(schema: T) => z.compile(schema) as unknown as T],
] as const;

const tokenReport = { expiresAt: 1_800_000_000, trigger: "heartbeat" as const };

describe.each(compilers)("a release runner against an earlier platform (%s)", (_, compile) => {
  // Catches: an earlier supervisor or webapp refusing a heartbeat because it carries the new
  // reports, which would let the run's heartbeat lapse.
  it("has its heartbeat accepted, with the token reports dropped", () => {
    const body = WorkerApiRunHeartbeatRequestBody.parse({
      cpu: 0,
      runToken: tokenReport,
      telemetryToken: tokenReport,
      environmentToken: { ...tokenReport, trigger: "restore" },
    });

    expect(compile(earlierHeartbeat).parse(body)).toEqual({ cpu: 0, runToken: tokenReport });
  });

  // Catches: an attempt start refused for the capability, instead of counted "unsupported".
  it("has its attempt start accepted, without the telemetry token capability", () => {
    const body = WorkerApiRunAttemptStartRequestBody.parse({
      isWarmStart: false,
      supportsRunTokenRefresh: true,
      supportsTelemetryTokenRefresh: true,
    });

    expect(compile(earlierAttemptStart).parse(body)).toEqual({
      isWarmStart: false,
      supportsRunTokenRefresh: true,
    });
  });

  // Catches: the runner failing on an answer from a newer platform reaching it through an
  // earlier supervisor, which strips the replacement token on the way.
  it("reads a heartbeat answer with no telemetry token, as an earlier supervisor passes it on", () => {
    const fromWebapp = WorkerApiRunHeartbeatResponseBody.parse({ ok: true, telemetryToken: "t" });
    const passedOn = compile(earlierHeartbeatResponse).parse(fromWebapp);

    expect(passedOn).toEqual({ ok: true });
    expect(WorkerApiRunHeartbeatResponseBody.parse(passedOn)).toEqual({ ok: true });
  });
});
