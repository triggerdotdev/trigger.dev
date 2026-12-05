import { describe, expect, it, vi } from "vitest";

// Drives real worker action routes (supervisor-only) with bad bodies.
vi.mock("~/db.server", () => ({ prisma: {}, $replica: {} }));
vi.mock("~/v3/services/worker/workerGroupTokenService.server", () => ({
  WorkerGroupTokenService: class {
    async authenticate() {
      return { tokenKind: "worker", workerGroupId: "wg", completeRunAttempt: vi.fn() };
    }
  },
}));
vi.mock("~/services/logger.server", () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { action as completeAction } from "~/routes/engine.v1.worker-actions.runs.$runFriendlyId.snapshots.$snapshotFriendlyId.attempts.complete";
import { action as dequeueAction } from "~/routes/engine.v1.worker-actions.dequeue";

const deep = (n: number) => '{"a":'.repeat(n) + "0" + "}".repeat(n);

function post(url: string, raw: string) {
  return new Request(url, {
    method: "POST",
    headers: { Authorization: "Bearer tr_wgt_x", "content-type": "application/json" },
    body: raw,
  });
}

describe("worker action routes", () => {
  // Catches: the too-deeply-nested 400 put the whole body into `details[0].input`, echoing it back,
  // and past depth ~5,000 serializing that echo overflowed again into a 500.
  it.each([3_000, 9_000])(
    "answers 400 without echoing a body nested %i levels deep",
    async (depth) => {
      const raw = `{"completion":{"ok":true,"id":"x","outputType":"application/json","metadata":{"metadata":{"x":${deep(depth)}}}}}`;
      const response = (await completeAction({
        request: post(
          "http://localhost/engine/v1/worker-actions/runs/run_1/snapshots/snap_1/attempts/complete",
          raw
        ),
        params: { runFriendlyId: "run_1", snapshotFriendlyId: "snap_1" },
        context: {},
      } as any)) as Response;
      expect(response.status).toBe(400);
      const text = await response.text();
      expect(text.length).toBeLessThan(500);
      expect(JSON.parse(text)).toMatchObject({
        error: "Body Error",
        details: [{ message: "Request body is too deeply nested" }],
      });
    }
  );

  // Catches: a body that isn't JSON threw a SyntaxError from request.json() (a 500).
  it("answers 400 for a malformed JSON body", async () => {
    const response = (await dequeueAction({
      request: post("http://localhost/engine/v1/worker-actions/dequeue", "{"),
      params: {},
      context: {},
    } as any)) as Response;
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "Body Error" });
  });
});
