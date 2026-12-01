import { describe, expect, it } from "vitest";
import { runnerIdForAttempt, runnerIdForRestore } from "../isomorphic/friendlyId.js";
import { DequeuedMessage } from "./runEngine.js";

const message = {
  version: "1",
  snapshot: {
    id: "snap1",
    friendlyId: "snapshot_1",
    executionStatus: "PENDING_EXECUTING",
    description: "Run was dequeued for execution",
    createdAt: new Date(0),
  },
  dequeuedAt: new Date(0),
  completedWaitpoints: [],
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
};

describe("DequeuedMessage previousRunnerId", () => {
  it.each([
    runnerIdForAttempt("run_abc123", 1),
    runnerIdForAttempt("run_abc123", 3),
    runnerIdForRestore("run_abc123", "cmabcdefgh12345678"),
  ])("keeps a runner name: %s", (previousRunnerId) => {
    expect(DequeuedMessage.parse({ ...message, previousRunnerId }).previousRunnerId).toBe(
      previousRunnerId
    );
  });

  // A value that is not a runner name must not reach placement, nor fail the whole message.
  it.each([
    "runner_first",
    "runner-abc123-attempt-0",
    "Runner-abc123",
    "runner-abc123-attempt-2-extra",
    "runner-abc123/../other",
    "",
    42,
  ])("drops a malformed value: %s", (previousRunnerId) => {
    const parsed = DequeuedMessage.parse({ ...message, previousRunnerId });
    expect(parsed.previousRunnerId).toBeUndefined();
    expect(parsed.run.id).toBe("abc123");
  });
});
