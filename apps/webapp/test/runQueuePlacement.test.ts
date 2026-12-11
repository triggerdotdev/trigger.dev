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
import { createTestOrgProjectWithMember } from "./fixtures/environmentVariablesFixtures";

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
