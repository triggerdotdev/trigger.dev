import { describe, expect, it } from "vitest";
import { CheckpointServiceRestoreRequestBody, DequeuedMessage } from "@trigger.dev/core/v3";
import { restoreRequestBody } from "./restoreRequestBody.js";

const checkpoint = { id: "cp1", type: "DOCKER" as const, location: "registry/cp:1" };

const output = "x".repeat(120 * 1024);

const message = DequeuedMessage.parse({
  version: "1",
  snapshot: {
    id: "snap1",
    friendlyId: "snapshot_1",
    executionStatus: "PENDING_EXECUTING",
    description: "Run was dequeued for execution",
    createdAt: new Date(0),
  },
  dequeuedAt: new Date(0),
  image: "registry/image:1",
  checkpoint,
  completedWaitpoints: Array.from({ length: 300 }, (_, index) => ({
    id: `wp${index}`,
    index,
    friendlyId: `waitpoint_${index}`,
    type: "RUN",
    completedAt: new Date(0),
    output,
    outputType: "application/json",
    outputIsError: false,
  })),
  backgroundWorker: { id: "w1", friendlyId: "worker_1", version: "1" },
  deployment: {},
  run: {
    id: "abc123",
    friendlyId: "run_abc123",
    isTest: false,
    machine: { name: "small-1x", cpu: 0.5, memory: 0.5, centsPerMs: 0 },
    attemptNumber: 2,
    masterQueue: "main",
    traceContext: {},
  },
  environment: { id: "env1", type: "PRODUCTION" },
  organization: { id: "org1" },
  project: { id: "proj1" },
});

describe("restoreRequestBody", () => {
  it("leaves out completed waitpoints and keeps the rest of the message", () => {
    const body = restoreRequestBody(message, message.checkpoint!);

    expect(body.completedWaitpoints).toEqual([]);
    expect(JSON.stringify(body).length).toBeLessThan(64 * 1024);

    const parsed = CheckpointServiceRestoreRequestBody.parse(body);
    expect(parsed.checkpoint).toEqual(message.checkpoint);
    expect(parsed.image).toBe(message.image);
    expect(parsed.run).toEqual(message.run);
  });
});
