import { containerTestWithIsolatedRedis as containerTest } from "@internal/testcontainers";
import { RunId } from "@trigger.dev/core/v3/isomorphic";
import { setTimeout } from "node:timers/promises";
import { describe, expect, vi } from "vitest";
import type { RunEngine } from "../index.js";
import { triggerRun } from "./utils/storeRunWaitpointLifecycleFixtures.js";
import {
  createFailedItem,
  fireRecoveryNow,
  newFriendlyId,
  setupBatchParent,
  storeBatchHarness,
  triggerItem,
  type StoreBatchHarness,
} from "./utils/storeBatchHarness.js";

vi.setConfig({ testTimeout: 120_000 });

async function expectArmed(engine: RunEngine, runId: string) {
  expect(
    await engine["worker"].getJob(`recoverRunWaitpoint:${runId}`),
    "the child's RUN waitpoint recovery was never armed"
  ).toBeTruthy();
}

/** Kill the producer's store from the first command after `friendlyId`'s child row commits. */
function failAfterChildCommits(h: StoreBatchHarness, friendlyId: string) {
  const id = RunId.fromFriendlyId(friendlyId);
  h.faults.arm({
    mode: "throw",
    from: true,
    when: async () => (await h.prisma.taskRun.count({ where: { id } })) > 0,
  });
  return id;
}

async function status(h: StoreBatchHarness, runId: string) {
  return (await h.prisma.taskRun.findUniqueOrThrow({ where: { id: runId } })).status;
}

async function waitForJobGone(engine: RunEngine, jobId: string) {
  const deadline = performance.now() + 15_000;
  while ((await engine["worker"].getJob(jobId)) && performance.now() < deadline)
    await setTimeout(20);
  expect(await engine["worker"].getJob(jobId), `${jobId} never finished`).toBeFalsy();
}

// A child failed under a parent that has already finished: its trigger was refused because the
// parent was cancelled, and the pre-failed fallback still arms the child's RUN waitpoint recovery.
// The parent's store state is terminal, so no block can ever be absorbed for it again.
describe("RUN waitpoint recovery for a parent that has finished", () => {
  // Catches: the recovery job retrying for ever on a terminal refusal of a batch parent.
  containerTest(
    "a batch item's pre-failed child under a cancelled parent settles its recovery",
    async ({ prisma, redisOptions }) => {
      const h = await storeBatchHarness(prisma, redisOptions, { recoveryDelayMs: 600_000 });
      try {
        const { engine } = h;
        const b = await setupBatchParent(h, 2);
        await triggerItem(h, engine, b, 0);
        await engine.cancelRun({
          runId: b.parent.id,
          finalizeRun: true,
          reason: "cancelled before its batch finished",
        });

        const friendlyId = newFriendlyId();
        await createFailedItem(h, h.producer, b, 1, friendlyId).catch(() => undefined);
        const childId = RunId.fromFriendlyId(friendlyId);
        await expectArmed(engine, childId);
        await fireRecoveryNow(h, [childId]);
        await waitForJobGone(engine, `recoverRunWaitpoint:${childId}`);

        expect(await status(h, childId)).toBe("SYSTEM_FAILURE");
        expect(
          await engine.runQueue.messageExists({
            orgId: h.env.organization.id,
            environmentId: h.env.id,
            messageId: childId,
          })
        ).toBeFalsy();
      } finally {
        await h.close();
      }
    }
  );

  // Catches: settling the batch recovery without retiring the child, which leaves a PENDING run
  // that was never queued and that nothing waits on.
  containerTest(
    "a batch item's pending child under a cancelled parent is retired by its recovery",
    async ({ prisma, redisOptions }) => {
      const h = await storeBatchHarness(prisma, redisOptions, { recoveryDelayMs: 600_000 });
      try {
        const { engine } = h;
        const b = await setupBatchParent(h, 2);
        await triggerItem(h, engine, b, 0);
        await engine.cancelRun({
          runId: b.parent.id,
          finalizeRun: true,
          reason: "cancelled before its batch finished",
        });

        // The producer dies after the child row commits, before it blocks or queues the child.
        const friendlyId = newFriendlyId();
        const childId = failAfterChildCommits(h, friendlyId);
        await expect(triggerItem(h, h.producer, b, 1, { friendlyId })).rejects.toThrow();
        h.faults.disarm();
        expect(await status(h, childId)).toBe("PENDING");
        await expectArmed(engine, childId);

        await fireRecoveryNow(h, [childId]);
        await waitForJobGone(engine, `recoverRunWaitpoint:${childId}`);

        expect(await status(h, childId)).toBe("SYSTEM_FAILURE");
        expect(
          await engine.runQueue.messageExists({
            orgId: h.env.organization.id,
            environmentId: h.env.id,
            messageId: childId,
          })
        ).toBeFalsy();
      } finally {
        await h.close();
      }
    }
  );

  // Catches: a single-child recovery that starts retrying once the parent has finished. This path
  // only re-absorbs a block it already absorbed, so it settles today; keep it settling.
  containerTest(
    "a pre-failed child under a cancelled parent settles its recovery",
    async ({ prisma, redisOptions }) => {
      const h = await storeBatchHarness(prisma, redisOptions, { recoveryDelayMs: 600_000 });
      try {
        const { engine, env } = h;
        const b = await setupBatchParent(h, 1);
        await triggerItem(h, engine, b, 0);
        await engine.cancelRun({
          runId: b.parent.id,
          finalizeRun: true,
          reason: "cancelled while waiting",
        });

        const friendlyId = newFriendlyId();
        await h.producer
          .createFailedTaskRun({
            friendlyId,
            environment: env,
            taskIdentifier: "child-task",
            payload: JSON.stringify({ late: true }),
            error: { type: "STRING_ERROR", raw: "could not trigger" },
            parentTaskRunId: b.parent.id,
            resumeParentOnCompletion: true,
          })
          .catch(() => undefined);
        const childId = RunId.fromFriendlyId(friendlyId);
        await expectArmed(engine, childId);
        await fireRecoveryNow(h, [childId]);
        await waitForJobGone(engine, `recoverRunWaitpoint:${childId}`);

        expect(await status(h, childId)).toBe("SYSTEM_FAILURE");
        expect(
          await engine.runQueue.messageExists({
            orgId: env.organization.id,
            environmentId: env.id,
            messageId: childId,
          })
        ).toBeFalsy();
      } finally {
        await h.close();
      }
    }
  );

  // Catches: settling the recovery by stranding a live child nobody waits on any more.
  containerTest(
    "a pending child of a cancelled parent is retired, not left unqueued",
    async ({ prisma, redisOptions }) => {
      const h = await storeBatchHarness(prisma, redisOptions, { recoveryDelayMs: 600_000 });
      try {
        const { engine, env } = h;
        const parent = await setupBatchParent(h, 1);
        await triggerItem(h, engine, parent, 0);
        await engine.cancelRun({
          runId: parent.parent.id,
          finalizeRun: true,
          reason: "cancelled while waiting",
        });

        const child = await triggerRun(h.producer, env, prisma, {
          friendlyId: newFriendlyId(),
          taskIdentifier: "child-task",
          parentTaskRunId: parent.parent.id,
          resumeParentOnCompletion: true,
        }).catch(() => undefined);
        const childId =
          child?.id ??
          (
            await prisma.taskRun.findFirst({
              where: { parentTaskRunId: parent.parent.id, batchId: null },
              orderBy: { createdAt: "desc" },
            })
          )?.id;
        expect(childId, "the child row was never committed").toBeTruthy();
        await expectArmed(engine, childId!);
        await fireRecoveryNow(h, [childId!]);
        await waitForJobGone(engine, `recoverRunWaitpoint:${childId}`);

        const settled = await prisma.taskRun.findUniqueOrThrow({ where: { id: childId! } });
        expect(settled.status).not.toBe("PENDING");
        expect(
          await engine.runQueue.messageExists({
            orgId: env.organization.id,
            environmentId: env.id,
            messageId: childId!,
          })
        ).toBeFalsy();
      } finally {
        await h.close();
      }
    }
  );
});
