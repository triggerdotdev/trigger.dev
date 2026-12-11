import { postgresTest } from "@internal/testcontainers";
import type { PrismaClient } from "@trigger.dev/database";
import cuid from "cuid";
import { describe, expect, it, vi } from "vitest";
import { setTimeout } from "node:timers/promises";
import { createEnvironment } from "~/models/organization.server";
import {
  RUN_QUEUE_PARTITION_ENV_PINS_FLAG,
  RUN_QUEUE_PARTITION_FLAG,
  resolvePartitionPin,
} from "~/v3/runQueuePartitioning/pins";
import {
  RunQueuePlacementService,
  type PartitionFenceWriter,
  type RejectedPin,
} from "~/v3/runQueuePartitioning/placement";
import { archiveBranchMutation } from "~/services/branchArchiveMutation.server";
import { UpsertBranchService } from "~/services/upsertBranch.server";
import { createTestOrgProjectWithMember, uniqueId } from "./fixtures/environmentVariablesFixtures";

vi.setConfig({ testTimeout: 60_000 });

type FenceWrite = Parameters<PartitionFenceWriter["placeNewEnvironment"]>[0] & {
  environmentRowExisted: boolean;
};

// The real fence writer needs routing (TRI-17204) and the fence scripts (TRI-17358). Until then
// this one records each write and whether the environment's row already existed at that moment.
function recordingFenceWriter(prisma: PrismaClient, options?: { fail?: boolean }) {
  const writes: FenceWrite[] = [];
  const writer: PartitionFenceWriter = {
    async placeNewEnvironment(input) {
      const row = await prisma.runtimeEnvironment.findFirst({
        where: { id: input.environmentId },
        select: { id: true },
      });
      writes.push({ ...input, environmentRowExisted: row !== null });
      if (options?.fail) throw new Error("partition unreachable");
    },
  };
  return { writer, writes };
}

async function setOrgFlags(prisma: PrismaClient, organizationId: string, flags: object) {
  const org = await prisma.organization.findFirstOrThrow({ where: { id: organizationId } });
  const featureFlags = { ...(org.featureFlags as object | null), ...flags };
  return prisma.organization.update({ where: { id: organizationId }, data: { featureFlags } });
}

describe("resolvePartitionPin", () => {
  const env = { id: "env_a" };
  const branch = { id: "env_branch", parentEnvironmentId: "env_parent" };
  const envPins = (pins: Record<string, unknown>) => JSON.stringify(pins);

  it("puts the env pin ahead of the org pin", () => {
    const flags = {
      [RUN_QUEUE_PARTITION_FLAG]: 2,
      [RUN_QUEUE_PARTITION_ENV_PINS_FLAG]: envPins({ env_a: 3 }),
    };
    expect(resolvePartitionPin(flags, env)).toEqual({ partition: 3, reason: "ENV_PIN" });
  });

  it("gives a branch its parent's env pin, and its own pin ahead of the parent's", () => {
    const parentOnly = { [RUN_QUEUE_PARTITION_ENV_PINS_FLAG]: envPins({ env_parent: 4 }) };
    expect(resolvePartitionPin(parentOnly, branch)).toEqual({ partition: 4, reason: "ENV_PIN" });

    const both = {
      [RUN_QUEUE_PARTITION_ENV_PINS_FLAG]: envPins({ env_parent: 4, env_branch: 5 }),
    };
    expect(resolvePartitionPin(both, branch)).toEqual({ partition: 5, reason: "ENV_PIN" });
  });

  it("treats partition 0, today's node, as a valid pin", () => {
    const flags = {
      [RUN_QUEUE_PARTITION_FLAG]: 2,
      [RUN_QUEUE_PARTITION_ENV_PINS_FLAG]: envPins({ env_a: 0 }),
    };
    expect(resolvePartitionPin(flags, env)).toEqual({ partition: 0, reason: "ENV_PIN" });
  });

  it("falls through to the org pin when the env-pin blob or its value is invalid", () => {
    for (const blob of ["not json", envPins({ env_a: "1" }), envPins({ env_a: -1 }), "[1]"]) {
      const flags = { [RUN_QUEUE_PARTITION_FLAG]: 2, [RUN_QUEUE_PARTITION_ENV_PINS_FLAG]: blob };
      expect(resolvePartitionPin(flags, env), blob).toEqual({ partition: 2, reason: "ORG_PIN" });
    }
  });
});

describe("run-queue placement at environment creation", () => {
  postgresTest(
    "an org pinned to a partition gets a STABLE row, with fences written before the environment row",
    async ({ prisma }) => {
      const { organization, project } = await createTestOrgProjectWithMember(prisma);
      await setOrgFlags(prisma, organization.id, { [RUN_QUEUE_PARTITION_FLAG]: 1 });
      const { writer, writes } = recordingFenceWriter(prisma);
      const placement = new RunQueuePlacementService({
        configuredPartitions: [0, 1],
        fenceWriter: writer,
      });

      const environment = await createEnvironment({
        organization: { id: organization.id, maximumConcurrencyLimit: 10 },
        project,
        type: "PRODUCTION",
        maximumConcurrencyLimit: 5,
        prismaClient: prisma,
        runQueuePlacement: placement,
      });

      expect(writes).toEqual([
        {
          environmentId: environment.id,
          organizationId: organization.id,
          partition: 1,
          epoch: 1,
          environmentRowExisted: false,
        },
      ]);
      const row = await prisma.runQueuePlacement.findFirstOrThrow({
        where: { environmentId: environment.id },
      });
      expect(row).toMatchObject({
        organizationId: organization.id,
        partition: 1,
        epoch: 1,
        state: "STABLE",
        reason: "ORG_PIN",
      });
    }
  );

  postgresTest(
    "with placement switched off, a pinned org's new environment is placed nowhere",
    async ({ prisma }) => {
      const { organization, project } = await createTestOrgProjectWithMember(prisma);
      await setOrgFlags(prisma, organization.id, { [RUN_QUEUE_PARTITION_FLAG]: 1 });
      const { writer, writes } = recordingFenceWriter(prisma);
      const placement = new RunQueuePlacementService({
        configuredPartitions: [0, 1],
        fenceWriter: writer,
        enabled: () => false,
      });

      const environment = await createEnvironment({
        organization: { id: organization.id, maximumConcurrencyLimit: 10 },
        project,
        type: "PRODUCTION",
        maximumConcurrencyLimit: 5,
        prismaClient: prisma,
        runQueuePlacement: placement,
      });

      expect(writes).toEqual([]);
      expect(
        await prisma.runQueuePlacement.count({ where: { environmentId: environment.id } })
      ).toBe(0);
    }
  );

  postgresTest(
    "with no pins, or a pin to partition 0, nothing is written and the environment is created as today",
    async ({ prisma }) => {
      const { organization, project } = await createTestOrgProjectWithMember(prisma);
      const { writer, writes } = recordingFenceWriter(prisma);
      const placement = new RunQueuePlacementService({
        configuredPartitions: [0, 1],
        fenceWriter: writer,
      });

      const unpinned = await createEnvironment({
        organization,
        project,
        type: "PRODUCTION",
        maximumConcurrencyLimit: 5,
        prismaClient: prisma,
        runQueuePlacement: placement,
      });

      await setOrgFlags(prisma, organization.id, { [RUN_QUEUE_PARTITION_FLAG]: 0 });
      const pinnedToZero = await createEnvironment({
        organization: { id: organization.id, maximumConcurrencyLimit: 10 },
        project,
        type: "STAGING",
        maximumConcurrencyLimit: 5,
        prismaClient: prisma,
        runQueuePlacement: placement,
      });

      expect(writes).toEqual([]);
      expect(await prisma.runQueuePlacement.count()).toBe(0);
      expect(
        await prisma.runtimeEnvironment.count({
          where: { id: { in: [unpinned.id, pinnedToZero.id] } },
        })
      ).toBe(2);
    }
  );

  postgresTest(
    "a pin to an unconfigured partition places the environment on partition 0 and reports the pin",
    async ({ prisma }) => {
      const { organization, project } = await createTestOrgProjectWithMember(prisma);
      await setOrgFlags(prisma, organization.id, { [RUN_QUEUE_PARTITION_FLAG]: 2 });
      const { writer, writes } = recordingFenceWriter(prisma);
      const rejected: RejectedPin[] = [];
      const placement = new RunQueuePlacementService({
        configuredPartitions: [0, 1],
        fenceWriter: writer,
        onPinRejected: (pin) => rejected.push(pin),
      });

      const environment = await createEnvironment({
        organization: { id: organization.id, maximumConcurrencyLimit: 10 },
        project,
        type: "PRODUCTION",
        maximumConcurrencyLimit: 5,
        prismaClient: prisma,
        runQueuePlacement: placement,
      });

      expect(rejected).toEqual([
        {
          environmentId: environment.id,
          partition: 2,
          reason: "ORG_PIN",
          configuredPartitions: [0, 1],
        },
      ]);
      expect(writes).toEqual([]);
      expect(await prisma.runQueuePlacement.count()).toBe(0);
    }
  );

  postgresTest(
    "an environment that loses its creation race leaves its row PLACING, never STABLE",
    async ({ prisma }) => {
      const { organization, project } = await createTestOrgProjectWithMember(prisma);
      const member = organization.members[0]!;
      await setOrgFlags(prisma, organization.id, { [RUN_QUEUE_PARTITION_FLAG]: 1 });
      const { writer, writes } = recordingFenceWriter(prisma);
      const placement = new RunQueuePlacementService({
        configuredPartitions: [0, 1],
        fenceWriter: writer,
      });
      const createDev = () =>
        createEnvironment({
          organization: { id: organization.id, maximumConcurrencyLimit: 10 },
          project,
          type: "DEVELOPMENT",
          member,
          maximumConcurrencyLimit: 5,
          prismaClient: prisma,
          runQueuePlacement: placement,
        });

      const winner = await createDev();
      // Same project, slug and member: the unique key rejects the second environment row.
      await expect(createDev()).rejects.toThrow();

      expect(writes).toHaveLength(2);
      const loserId = writes[1]!.environmentId;
      expect(await prisma.runtimeEnvironment.count({ where: { id: loserId } })).toBe(0);
      const rows = await prisma.runQueuePlacement.findMany({ orderBy: { createdAt: "asc" } });
      expect(rows.map(({ environmentId, state }) => ({ environmentId, state }))).toEqual([
        { environmentId: winner.id, state: "STABLE" },
        { environmentId: loserId, state: "PLACING" },
      ]);
    }
  );

  postgresTest(
    "creation waits for the flags to load before reading whether placement is on",
    async ({ prisma }) => {
      const { organization, project } = await createTestOrgProjectWithMember(prisma);
      await setOrgFlags(prisma, organization.id, { [RUN_QUEUE_PARTITION_FLAG]: 1 });
      const { writer, writes } = recordingFenceWriter(prisma);
      let flagsLoaded = false;
      const placement = new RunQueuePlacementService({
        configuredPartitions: [0, 1],
        fenceWriter: writer,
        // Placement is on, but reads as off until the flags load.
        enabled: () => flagsLoaded,
        ready: async () => {
          await setTimeout(20);
          flagsLoaded = true;
        },
      });

      const environment = await createEnvironment({
        organization: { id: organization.id, maximumConcurrencyLimit: 10 },
        project,
        type: "PRODUCTION",
        maximumConcurrencyLimit: 5,
        prismaClient: prisma,
        runQueuePlacement: placement,
      });

      expect(writes.map((write) => write.environmentId)).toEqual([environment.id]);
      expect(
        await prisma.runQueuePlacement.findFirstOrThrow({
          where: { environmentId: environment.id },
        })
      ).toMatchObject({ partition: 1, state: "STABLE" });
    }
  );

  postgresTest(
    "a failed fence write leaves the row PLACING for the re-apply job, and no environment row",
    async ({ prisma }) => {
      const { organization, project } = await createTestOrgProjectWithMember(prisma);
      await setOrgFlags(prisma, organization.id, { [RUN_QUEUE_PARTITION_FLAG]: 1 });
      const { writer, writes } = recordingFenceWriter(prisma, { fail: true });
      const placement = new RunQueuePlacementService({
        configuredPartitions: [0, 1],
        fenceWriter: writer,
      });
      const environmentsBefore = await prisma.runtimeEnvironment.count();

      await expect(
        createEnvironment({
          organization: { id: organization.id, maximumConcurrencyLimit: 10 },
          project,
          type: "PRODUCTION",
          maximumConcurrencyLimit: 5,
          prismaClient: prisma,
          runQueuePlacement: placement,
        })
      ).rejects.toThrow("partition unreachable");

      expect(writes).toHaveLength(1);
      expect(await prisma.runtimeEnvironment.count()).toBe(environmentsBefore);
      const rows = await prisma.runQueuePlacement.findMany();
      expect(rows).toEqual([
        expect.objectContaining({ environmentId: writes[0]!.environmentId, state: "PLACING" }),
      ]);
    }
  );
});

describe("run-queue placement rows", () => {
  postgresTest(
    "concurrent placements of one environment write one row and one set of fences",
    async ({ prisma }) => {
      const { writer, writes } = recordingFenceWriter(prisma);
      const placement = new RunQueuePlacementService({
        configuredPartitions: [0, 1, 2],
        fenceWriter: writer,
      });
      const environmentId = cuid();
      const place = (partition: number) =>
        placement.placeAtCreation(prisma, {
          environmentId,
          organizationId: "org_1",
          orgFeatureFlags: { [RUN_QUEUE_PARTITION_FLAG]: partition },
        });

      const results = await Promise.all([place(1), place(2)]);

      const row = await prisma.runQueuePlacement.findFirstOrThrow({ where: { environmentId } });
      expect(writes).toHaveLength(1);
      expect(writes[0]!.partition).toBe(row.partition);
      // The loser reports the winner's partition, never its own.
      expect(results.map((result) => result.partition)).toEqual([row.partition, row.partition]);
    }
  );

  postgresTest("retiring compares and sets on the epoch", async ({ prisma }) => {
    const { writer } = recordingFenceWriter(prisma);
    const placement = new RunQueuePlacementService({
      configuredPartitions: [0, 1],
      fenceWriter: writer,
    });
    const environmentId = cuid();
    await placement.placeAtCreation(prisma, {
      environmentId,
      organizationId: "org_1",
      orgFeatureFlags: { [RUN_QUEUE_PARTITION_FLAG]: 1 },
    });

    expect(await placement.retire(prisma, { environmentId, epoch: 7 })).toBe(false);
    expect(await placement.retire(prisma, { environmentId, epoch: 1 })).toBe(true);
    // The epoch moved on, so a second retire with the old epoch loses.
    expect(await placement.retire(prisma, { environmentId, epoch: 1 })).toBe(false);

    const row = await prisma.runQueuePlacement.findFirstOrThrow({ where: { environmentId } });
    expect(row).toMatchObject({ state: "RETIRED", epoch: 2, partition: 1 });
  });
});

describe("run-queue placement of new branches", () => {
  async function previewParent(prisma: PrismaClient) {
    const fixture = await createTestOrgProjectWithMember(prisma);
    const parent = await prisma.runtimeEnvironment.create({
      data: {
        slug: "preview",
        apiKey: uniqueId("tr_preview"),
        pkApiKey: uniqueId("pk_preview"),
        shortcode: uniqueId("sc"),
        projectId: fixture.project.id,
        organizationId: fixture.organization.id,
        type: "PREVIEW",
        isBranchableEnvironment: true,
      },
    });
    const service = (fenceWriter: PartitionFenceWriter, enabled: boolean) =>
      new UpsertBranchService(
        prisma,
        new RunQueuePlacementService({
          configuredPartitions: [0, 1],
          fenceWriter,
          enabled: () => enabled,
        })
      );
    const upsert = (fenceWriter: PartitionFenceWriter, branchName = "feature-x", enabled = true) =>
      service(fenceWriter, enabled).call(
        { type: "orgId", organizationId: fixture.organization.id },
        { projectId: fixture.project.id, env: "preview", branchName }
      );
    return { ...fixture, parent, upsert };
  }

  postgresTest(
    "a branch of a pinned org gets its fences before its row, and its placement row with it",
    async ({ prisma }) => {
      const { organization, upsert } = await previewParent(prisma);
      await setOrgFlags(prisma, organization.id, { [RUN_QUEUE_PARTITION_FLAG]: 1 });
      const { writer, writes } = recordingFenceWriter(prisma);

      const result = await upsert(writer);

      if (!result.success) throw new Error(result.error);
      expect(writes).toEqual([
        {
          environmentId: result.branch.id,
          organizationId: organization.id,
          partition: 1,
          reason: "ORG_PIN",
          epoch: 1,
          environmentRowExisted: false,
        },
      ]);
      const row = await prisma.runQueuePlacement.findFirstOrThrow({
        where: { environmentId: result.branch.id },
      });
      expect(row).toMatchObject({ partition: 1, epoch: 1, state: "STABLE", reason: "ORG_PIN" });
    }
  );

  postgresTest(
    "upserting a branch that already exists, as every redeploy does, writes no new fences",
    async ({ prisma }) => {
      const { organization, upsert } = await previewParent(prisma);
      await setOrgFlags(prisma, organization.id, { [RUN_QUEUE_PARTITION_FLAG]: 1 });
      const { writer, writes } = recordingFenceWriter(prisma);

      const first = await upsert(writer);
      const redeploy = await upsert(writer);

      if (!first.success || !redeploy.success) throw new Error("upsert failed");
      expect(redeploy.alreadyExisted).toBe(true);
      expect(redeploy.branch.id).toBe(first.branch.id);
      expect(writes.map((write) => write.environmentId)).toEqual([first.branch.id]);
      expect(await prisma.runQueuePlacement.count()).toBe(1);
    }
  );

  postgresTest(
    "with placement switched off, a branch of a pinned org is created with no fences or row",
    async ({ prisma }) => {
      const { organization, upsert } = await previewParent(prisma);
      await setOrgFlags(prisma, organization.id, { [RUN_QUEUE_PARTITION_FLAG]: 1 });
      const { writer, writes } = recordingFenceWriter(prisma);

      const result = await upsert(writer, "feature-x", false);

      if (!result.success) throw new Error(result.error);
      expect(writes).toEqual([]);
      expect(
        await prisma.runQueuePlacement.count({ where: { environmentId: result.branch.id } })
      ).toBe(0);
    }
  );

  postgresTest("a branch follows its parent's environment pin", async ({ prisma }) => {
    const { organization, parent, upsert } = await previewParent(prisma);
    await setOrgFlags(prisma, organization.id, {
      [RUN_QUEUE_PARTITION_ENV_PINS_FLAG]: JSON.stringify({ [parent.id]: 1 }),
    });
    const { writer } = recordingFenceWriter(prisma);

    const result = await upsert(writer);

    if (!result.success) throw new Error(result.error);
    const row = await prisma.runQueuePlacement.findFirstOrThrow({
      where: { environmentId: result.branch.id },
    });
    expect(row).toMatchObject({ partition: 1, reason: "ENV_PIN", state: "STABLE" });
  });

  postgresTest(
    "upserting an existing branch adds no placement row and leaves the first one alone",
    async ({ prisma }) => {
      const { organization, upsert } = await previewParent(prisma);
      await setOrgFlags(prisma, organization.id, { [RUN_QUEUE_PARTITION_FLAG]: 1 });
      const { writer } = recordingFenceWriter(prisma);

      const first = await upsert(writer);
      const second = await upsert(writer);

      if (!first.success || !second.success) throw new Error("upsert failed");
      expect(second.alreadyExisted).toBe(true);
      expect(second.branch.id).toBe(first.branch.id);
      const rows = await prisma.runQueuePlacement.findMany();
      expect(rows).toEqual([
        expect.objectContaining({ environmentId: first.branch.id, state: "STABLE", epoch: 1 }),
      ]);
    }
  );

  postgresTest(
    "two requests creating the same branch at once leave one branch and one placement row",
    async ({ prisma }) => {
      const { organization, project, upsert } = await previewParent(prisma);
      await setOrgFlags(prisma, organization.id, { [RUN_QUEUE_PARTITION_FLAG]: 1 });
      const recorder = recordingFenceWriter(prisma);
      const { writes } = recorder;
      // Holds each fence write until both requests have written theirs. A request can't commit
      // before its fences are written, so both see no branch and both take the create path.
      let arrived = 0;
      const writer: PartitionFenceWriter = {
        async placeNewEnvironment(input) {
          await recorder.writer.placeNewEnvironment(input);
          arrived += 1;
          const deadline = performance.now() + 10_000;
          while (arrived < 2 && performance.now() < deadline) await setTimeout(10);
        },
      };

      const results = await Promise.all([upsert(writer), upsert(writer)]);

      if (!results.every((result) => result.success)) throw new Error("upsert failed");
      expect(writes, "both requests reached the create path").toHaveLength(2);
      const branches = await prisma.runtimeEnvironment.findMany({
        where: { projectId: project.id, branchName: "feature-x" },
        select: { id: true },
      });
      expect(branches).toHaveLength(1);
      const branchId = branches[0]!.id;
      const rows = await prisma.runQueuePlacement.findMany();
      expect(rows).toEqual([
        expect.objectContaining({ environmentId: branchId, partition: 1, state: "STABLE" }),
      ]);
      // The losing request's fences name an id with no environment.
      const strayIds = writes
        .map((write) => write.environmentId)
        .filter((environmentId) => environmentId !== branchId);
      expect(await prisma.runtimeEnvironment.count({ where: { id: { in: strayIds } } })).toBe(0);
    }
  );

  postgresTest(
    "a branch archived between the existence check and the update is recreated with fences",
    async ({ prisma }) => {
      const { organization, project, upsert } = await previewParent(prisma);
      await setOrgFlags(prisma, organization.id, { [RUN_QUEUE_PARTITION_FLAG]: 1 });
      const { writer, writes } = recordingFenceWriter(prisma);
      const first = await upsert(writer);
      if (!first.success) throw new Error("first upsert failed");

      // Archives the branch (a real rename) just before this request's update of it runs.
      let archived = false;
      const racing = prisma.$extends({
        query: {
          runtimeEnvironment: {
            async update({ args, query }) {
              if (!archived) {
                archived = true;
                await archiveBranchMutation(prisma, first.branch);
              }
              return query(args);
            },
          },
        },
      }) as unknown as PrismaClient;
      const service = new UpsertBranchService(
        racing,
        new RunQueuePlacementService({ configuredPartitions: [0, 1], fenceWriter: writer })
      );

      const second = await service.call(
        { type: "orgId", organizationId: organization.id },
        { projectId: project.id, env: "preview", branchName: "feature-x" }
      );

      if (!second.success) throw new Error(`second upsert failed: ${second.error}`);
      expect(archived).toBe(true);
      expect(second.alreadyExisted).toBe(false);
      expect(second.branch.id).not.toBe(first.branch.id);
      expect(writes.map((write) => write.environmentId)).toEqual([
        first.branch.id,
        second.branch.id,
      ]);
      const rows = await prisma.runQueuePlacement.findMany({ orderBy: { createdAt: "asc" } });
      expect(rows.map(({ environmentId, state }) => ({ environmentId, state }))).toEqual([
        { environmentId: first.branch.id, state: "STABLE" },
        { environmentId: second.branch.id, state: "STABLE" },
      ]);
    }
  );

  postgresTest(
    "a failed fence write creates no branch and no placement row",
    async ({ prisma }) => {
      const { organization, project, upsert } = await previewParent(prisma);
      await setOrgFlags(prisma, organization.id, { [RUN_QUEUE_PARTITION_FLAG]: 1 });
      const { writer } = recordingFenceWriter(prisma, { fail: true });

      const result = await upsert(writer);

      // A retryable message, without the partition detail.
      expect(result).toMatchObject({
        success: false,
        error: "Failed to create the branch. Please try again.",
      });
      expect(
        await prisma.runtimeEnvironment.count({
          where: { projectId: project.id, branchName: "feature-x" },
        })
      ).toBe(0);
      expect(await prisma.runQueuePlacement.count()).toBe(0);
    }
  );

  postgresTest(
    "with no pins a branch is created as today, with nothing written",
    async ({ prisma }) => {
      const { upsert } = await previewParent(prisma);
      const { writer, writes } = recordingFenceWriter(prisma);

      const result = await upsert(writer);

      expect(result).toMatchObject({ success: true, alreadyExisted: false });
      expect(writes).toEqual([]);
      expect(await prisma.runQueuePlacement.count()).toBe(0);
    }
  );
});
