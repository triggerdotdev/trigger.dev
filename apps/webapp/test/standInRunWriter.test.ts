import { createRedisClusterClient, type Cluster } from "@internal/redis";
import {
  PENDING_CHANGE_LUA,
  partitionTag,
  pendingChangeIndexKeyForRun,
  pendingChangeKey,
  runToPartition,
} from "@internal/run-store";
import {
  hasLocalRedisServer,
  postgresTest,
  startLocalRedisCluster,
  type LocalRedisCluster,
} from "@internal/testcontainers";
import type { PrismaClient } from "@trigger.dev/database";
import { StandInRunWriter } from "./utils/standInRunWriter";

vi.setConfig({ testTimeout: 60_000 });

async function createRun(prisma: PrismaClient, label: string) {
  const organization = await prisma.organization.create({
    data: { title: label, slug: `org-${label}` },
  });
  const project = await prisma.project.create({
    data: {
      name: label,
      slug: `project-${label}`,
      organizationId: organization.id,
      externalRef: `proj_${label}`,
    },
  });
  const environment = await prisma.runtimeEnvironment.create({
    data: {
      slug: label,
      type: "PRODUCTION",
      projectId: project.id,
      organizationId: organization.id,
      apiKey: `api-${label}`,
      pkApiKey: `pk-${label}`,
      shortcode: label,
    },
  });
  const at = (second: number) => new Date(Date.UTC(2026, 10, 24, 12, 0, second, 123));
  return prisma.taskRun.create({
    data: {
      friendlyId: `run_${label}`,
      taskIdentifier: "my-task",
      payload: JSON.stringify({ foo: "bar" }),
      traceId: `trace${label}`,
      spanId: `span${label}`,
      queue: "task/my-task",
      workerQueue: "us-east-1",
      runtimeEnvironmentId: environment.id,
      projectId: project.id,
      organizationId: organization.id,
      environmentType: "PRODUCTION",
      engine: "V2",
      startedAt: at(1),
      executedAt: at(2),
      completedAt: at(3),
      lockedAt: at(4),
      delayUntil: at(5),
      queuedAt: at(6),
      expiredAt: at(7),
      queueTimestamp: at(8),
      logsDeletedAt: at(9),
      idempotencyKey: `key-${label}`,
      idempotencyKeyExpiresAt: at(10),
      annotations: { triggerSource: "api", triggerAction: "trigger" },
    },
  });
}

describe.skipIf(!hasLocalRedisServer())("StandInRunWriter", () => {
  let cluster: LocalRedisCluster;
  let client: Cluster;

  beforeAll(async () => {
    cluster = await startLocalRedisCluster();
    client = createRedisClusterClient({ nodes: cluster.nodes });
    await client.connect();
  }, 60_000);

  afterAll(async () => {
    await client?.quit();
    await cluster?.stop();
  });

  const recordKey = (runId: string) =>
    `standin:run:{${partitionTag(runToPartition(runId))}}:${runId}`;

  const clearPending = async (runId: string) => {
    await client.del(pendingChangeKey(runId));
    await client.zrem(pendingChangeIndexKeyForRun(runId), runId);
  };

  const pendingState = async (runId: string) => ({
    hash: await client.exists(pendingChangeKey(runId)),
    member: await client.zscore(pendingChangeIndexKeyForRun(runId), runId),
  });

  postgresTest(
    "writes today's run row and reads it back with its pending change",
    async ({ prisma }) => {
      // Catches: a row read back in another shape, a lost change sequence, or a wrong feed answer.
      const writer = new StandInRunWriter({ redis: client, overlapMs: 60_000 });
      const run = await createRun(prisma, "standinread");

      expect(await writer.create(run)).toBe(1n);
      expect(await writer.readRunForFeed(run.id)).toEqual({
        kind: "pending",
        run,
        pending: { changeSequence: 1n, committedAtMs: expect.any(Number), includesCreation: true },
      });

      const changed = {
        ...run,
        status: "COMPLETED_SUCCESSFULLY" as const,
        updatedAt: new Date(run.updatedAt.getTime() + 1_000),
      };
      expect(await writer.write(changed)).toBe(2n);
      expect(await writer.readRunForFeed(run.id)).toEqual({
        kind: "pending",
        run: changed,
        pending: { changeSequence: 2n, committedAtMs: expect.any(Number), includesCreation: true },
      });

      const second = await createRun(prisma, "standinjson");
      expect(await writer.create(JSON.parse(JSON.stringify(second)))).toBe(1n);
      const secondRead = await writer.readRunForFeed(second.id);
      expect(secondRead.kind === "pending" && secondRead.run).toEqual(second);

      expect(await writer.readRunForFeed("cstandinneverwritten00001")).toEqual({
        kind: "noPendingChange",
      });

      const orphan = "cstandinorphanpending0001";
      await client.eval(
        `${PENDING_CHANGE_LUA}
feedRecordPendingChange(KEYS[1], KEYS[2], ARGV[1], '7', false)
return 1`,
        2,
        pendingChangeKey(orphan),
        pendingChangeIndexKeyForRun(orphan),
        orphan
      );
      expect(await writer.readRunForFeed(orphan)).toEqual({
        kind: "noRun",
        pending: { changeSequence: 7n, committedAtMs: expect.any(Number), includesCreation: false },
      });

      expect(await writer.readRun(run.id)).toEqual({ run: changed, changeSequence: 2n });
      await clearPending(run.id);
      expect(await writer.readRun(run.id)).toEqual({ run: changed, changeSequence: 2n });
      expect(await writer.readRunForFeed(run.id)).toEqual({ kind: "noPendingChange" });
      expect(await writer.readRun("cstandinunknownrun0000001")).toBeUndefined();
    }
  );

  postgresTest("starts no overlap lifetime while a pending change exists", async ({ prisma }) => {
    // Catches: an overlap lifetime set over a pending change, or one a later write does not cancel.
    const writer = new StandInRunWriter({ redis: client, overlapMs: 60_000 });
    const run = await createRun(prisma, "standinoverlap");
    const key = recordKey(run.id);

    await writer.create(run);
    expect(await writer.startOverlap(run.id)).toBe("pending");
    expect(await client.pttl(key)).toBe(-1);

    await clearPending(run.id);
    expect(await writer.startOverlap(run.id)).toBe("started");
    const ttl = await client.pttl(key);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(60_000);

    await writer.write({ ...run, status: "COMPLETED_SUCCESSFULLY" });
    expect(await client.pttl(key)).toBe(-1);
    expect(await pendingState(run.id)).toEqual({ hash: 1, member: expect.any(String) });
    expect(await client.hget(pendingChangeKey(run.id), "create")).toBeNull();

    await clearPending(run.id);
    const shortWriter = new StandInRunWriter({ redis: client, overlapMs: 300 });
    expect(await shortWriter.startOverlap(run.id)).toBe("started");
    const deadline = Date.now() + 5_000;
    while ((await client.exists(key)) === 1) {
      if (Date.now() > deadline) throw new Error("record did not expire");
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(await pendingState(run.id)).toEqual({ hash: 0, member: null });
  });

  postgresTest("a refused write leaves nothing", async ({ prisma }) => {
    // Catches: a write or create that changes state, or records a pending change, when it refuses.
    const writer = new StandInRunWriter({ redis: client, overlapMs: 60_000 });
    const run = await createRun(prisma, "standinrefused");

    expect(await writer.write(run)).toBe("missing");
    expect(await client.exists(recordKey(run.id))).toBe(0);
    expect(await pendingState(run.id)).toEqual({ hash: 0, member: null });

    await writer.create(run);
    const recordBefore = await client.hgetall(recordKey(run.id));
    const pendingBefore = await client.hgetall(pendingChangeKey(run.id));
    expect(await writer.create({ ...run, status: "COMPLETED_SUCCESSFULLY" })).toBe("exists");
    expect(await client.hgetall(recordKey(run.id))).toEqual(recordBefore);
    expect(await client.hgetall(pendingChangeKey(run.id))).toEqual(pendingBefore);

    expect(await writer.startOverlap("cstandinunknownrun0000002")).toBe("missing");
  });

  postgresTest("keeps a large change sequence exact", async ({ prisma }) => {
    // Catches: a change sequence rebuilt from a Lua number, which loses digits from 2^53 up.
    const writer = new StandInRunWriter({ redis: client, overlapMs: 60_000 });
    const run = await createRun(prisma, "standinlargeseq");

    await writer.create(run);
    await client.hset(recordKey(run.id), "seq", "9007199254740992");
    expect(await writer.write(run)).toBe(9007199254740993n);
    expect(await client.hget(recordKey(run.id), "seq")).toBe("9007199254740993");
    expect(await client.hget(pendingChangeKey(run.id), "seq")).toBe("9007199254740993");
    expect(await writer.readRun(run.id)).toEqual({ run, changeSequence: 9007199254740993n });
    const read = await writer.readRunForFeed(run.id);
    expect(read.kind === "pending" && read.pending.changeSequence).toBe(9007199254740993n);
  });
});
