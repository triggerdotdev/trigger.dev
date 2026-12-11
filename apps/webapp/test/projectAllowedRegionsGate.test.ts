import type { PrismaClient } from "@trigger.dev/database";
import { postgresTest } from "@internal/testcontainers";
import { describe, expect, vi } from "vitest";

vi.setConfig({ testTimeout: 60_000 });

const db = vi.hoisted(() => ({ client: null as unknown as PrismaClient }));

vi.mock("~/db.server", async () => {
  const { boundedIn } = await import("@trigger.dev/database");
  const client = new Proxy(
    {},
    {
      get(_target, prop) {
        const value = (db.client as any)[prop];
        return typeof value === "function" ? value.bind(db.client) : value;
      },
    }
  );
  const $transaction = (_client: unknown, nameOrFn: unknown, maybeFn?: unknown) =>
    db.client.$transaction((typeof nameOrFn === "function" ? nameOrFn : maybeFn) as any);
  return { prisma: client, $replica: client, boundedIn, $transaction };
});

import { DefaultQueueManager } from "~/runEngine/concerns/queues.server";
import type { RunEngine } from "~/v3/runEngine.server";
import { AdminProjectAllowedRegionsService } from "~/v3/services/adminProjectAllowedRegions.server";
import { WorkerGroupService } from "~/v3/services/worker/workerGroupService.server";

const noEngine = undefined as unknown as RunEngine;

async function createGroup(
  prisma: PrismaClient,
  name: string,
  options: { hidden?: boolean; workloadType?: "CONTAINER" | "MICROVM" } = {}
) {
  return prisma.workerInstanceGroup.create({
    data: {
      type: "MANAGED",
      name,
      masterQueue: name,
      hidden: options.hidden ?? false,
      workloadType: options.workloadType,
      token: { create: { tokenHash: `hash-${name}` } },
    },
  });
}

type SetupOptions = {
  featureFlags?: Record<string, boolean>;
  projectDefault?: boolean;
};

async function setup(
  prisma: PrismaClient,
  allowedWorkerQueues: string[],
  options: SetupOptions = {}
) {
  db.client = prisma;
  await createGroup(prisma, "eu");
  await createGroup(prisma, "us");
  await createGroup(prisma, "secret", { hidden: true });
  await createGroup(prisma, "micro", { workloadType: "MICROVM" });
  await createGroup(prisma, "ap");
  const projectDefault = await createGroup(prisma, "dflt");
  const organization = await prisma.organization.create({
    data: { title: "Org", slug: "org", featureFlags: options.featureFlags },
  });
  const project = await prisma.project.create({
    data: {
      name: "Project",
      slug: "project",
      externalRef: "proj_gate",
      organizationId: organization.id,
      engine: "V2",
      allowedWorkerQueues,
      defaultWorkerGroupId: options.projectDefault === false ? undefined : projectDefault.id,
    },
  });
  if (options.projectDefault === false) {
    await prisma.featureFlag.create({
      data: { key: "defaultWorkerInstanceGroupId", value: projectDefault.id },
    });
  }
  return { project, organization };
}

type Resolver = (region: string) => Promise<string>;

function resolvers(
  prisma: PrismaClient,
  project: { id: string },
  organization: { featureFlags: unknown }
): Record<string, Resolver> {
  const environment = {
    type: "PRODUCTION",
    id: "env",
    projectId: project.id,
    organization: { featureFlags: organization.featureFlags },
  } as any;
  const queues = new DefaultQueueManager(prisma, noEngine);
  const groups = new WorkerGroupService({ prisma, engine: noEngine });
  return {
    "trigger and batch item (QueueManager.getWorkerQueue)": async (region) => {
      const result = await queues.getWorkerQueue(environment, region);
      return result!.masterQueue;
    },
    "bulk replay (WorkerGroupService.getDefaultWorkerGroupForProject)": async (region) => {
      const group = await groups.getDefaultWorkerGroupForProject({
        projectId: project.id,
        regionOverride: region,
      });
      return group!.masterQueue;
    },
  };
}

async function outcomes(resolve: Resolver, regions: string[]) {
  const result: Record<string, string> = {};
  for (const region of regions) {
    result[region] = await resolve(region).catch((error: Error) => `rejected: ${error.message}`);
  }
  return result;
}

const everyRegion = ["eu", "us", "ap", "dflt", "secret", "micro"];

describe("explicit region on a trigger, against the project allow list", () => {
  postgresTest(
    "restricted list: only listed regions resolve, before and after an add",
    async ({ prisma }) => {
      const { project, organization } = await setup(prisma, ["eu"]);
      const service = new AdminProjectAllowedRegionsService(prisma, prisma);

      for (const [label, resolve] of Object.entries(resolvers(prisma, project, organization))) {
        const before = await outcomes(resolve, everyRegion);
        expect(before.eu, label).toBe("eu");
        for (const region of ["us", "ap", "dflt", "secret", "micro"]) {
          expect(before[region], `${label} ${region}`).toMatch(/^rejected: You don't have access/);
        }
      }

      await service.add({ projectId: project.id, regions: ["us", "secret", "micro"] });

      for (const [label, resolve] of Object.entries(resolvers(prisma, project, organization))) {
        const after = await outcomes(resolve, everyRegion);
        for (const region of ["eu", "us", "secret", "micro"]) {
          expect(after[region], `${label} ${region}`).toBe(region);
        }
        for (const region of ["ap", "dflt"]) {
          expect(after[region], `${label} ${region}`).toMatch(/^rejected: You don't have access/);
        }
      }
    }
  );

  postgresTest(
    "empty list: add keeps every region that resolved before resolving, and grants the added one",
    async ({ prisma }) => {
      const { project, organization } = await setup(prisma, []);
      const service = new AdminProjectAllowedRegionsService(prisma, prisma);
      const beforeByEntryPoint: Record<string, Record<string, string>> = {};

      for (const [label, resolve] of Object.entries(resolvers(prisma, project, organization))) {
        const before = await outcomes(resolve, everyRegion);
        for (const region of ["eu", "us", "ap", "dflt"]) {
          expect(before[region], `${label} ${region}`).toBe(region);
        }
        for (const region of ["secret", "micro"]) {
          expect(before[region], `${label} ${region}`).toMatch(/^rejected: /);
        }
        beforeByEntryPoint[label] = before;
      }

      await service.add({ projectId: project.id, regions: ["secret"] });

      for (const [label, resolve] of Object.entries(resolvers(prisma, project, organization))) {
        const after = await outcomes(resolve, everyRegion);
        for (const region of ["eu", "us", "ap", "dflt", "secret"]) {
          expect(after[region], `${label} ${region}`).toBe(region);
        }
        expect(after.micro, label).toMatch(/^rejected: You don't have access/);
        for (const region of everyRegion) {
          if (beforeByEntryPoint[label][region] === region) {
            expect(after[region], `${label} ${region}`).toBe(region);
          }
        }
      }
    }
  );

  postgresTest(
    "empty list: the project's own unmanaged group still resolves after a seed",
    async ({ prisma }) => {
      const { project, organization } = await setup(prisma, []);
      await prisma.workerInstanceGroup.create({
        data: {
          type: "UNMANAGED",
          name: "own",
          masterQueue: "own",
          project: { connect: { id: project.id } },
          token: { create: { tokenHash: "hash-own" } },
        },
      });
      const service = new AdminProjectAllowedRegionsService(prisma, prisma);
      const regions = [...everyRegion, "own"];

      for (const [label, resolve] of Object.entries(resolvers(prisma, project, organization))) {
        expect((await outcomes(resolve, ["own"])).own, label).toBe("own");
      }

      await service.add({ projectId: project.id, regions: ["secret"] });

      for (const [label, resolve] of Object.entries(resolvers(prisma, project, organization))) {
        const after = await outcomes(resolve, regions);
        for (const region of ["eu", "us", "ap", "dflt", "own", "secret"]) {
          expect(after[region], `${label} ${region}`).toBe(region);
        }
      }
    }
  );

  postgresTest(
    "empty list: an org with compute access keeps its microvm region after a seed",
    async ({ prisma }) => {
      const { project, organization } = await setup(prisma, [], {
        featureFlags: { hasComputeAccess: true },
      });
      const service = new AdminProjectAllowedRegionsService(prisma, prisma);

      for (const [label, resolve] of Object.entries(resolvers(prisma, project, organization))) {
        expect((await outcomes(resolve, ["micro"])).micro, label).toBe("micro");
      }

      await service.add({ projectId: project.id, regions: ["secret"] });

      for (const [label, resolve] of Object.entries(resolvers(prisma, project, organization))) {
        const after = await outcomes(resolve, everyRegion);
        for (const region of ["eu", "us", "ap", "dflt", "micro", "secret"]) {
          expect(after[region], `${label} ${region}`).toBe(region);
        }
      }
    }
  );

  postgresTest(
    "empty list: a project with no default of its own keeps the global default after a seed",
    async ({ prisma }) => {
      const { project, organization } = await setup(prisma, [], { projectDefault: false });
      const service = new AdminProjectAllowedRegionsService(prisma, prisma);

      for (const [label, resolve] of Object.entries(resolvers(prisma, project, organization))) {
        expect((await outcomes(resolve, ["dflt"])).dflt, label).toBe("dflt");
      }

      await service.add({ projectId: project.id, regions: ["secret"] });

      for (const [label, resolve] of Object.entries(resolvers(prisma, project, organization))) {
        const after = await outcomes(resolve, everyRegion);
        for (const region of ["eu", "us", "ap", "dflt", "secret"]) {
          expect(after[region], `${label} ${region}`).toBe(region);
        }
        expect(after.micro, label).toMatch(/^rejected: /);
      }
    }
  );

  postgresTest("an unknown region is rejected before and after an add", async ({ prisma }) => {
    const { project, organization } = await setup(prisma, ["eu"]);
    const service = new AdminProjectAllowedRegionsService(prisma, prisma);

    for (const phase of ["before", "after"]) {
      if (phase === "after") {
        await service.add({ projectId: project.id, regions: ["us"] });
      }
      for (const [label, resolve] of Object.entries(resolvers(prisma, project, organization))) {
        const result = await outcomes(resolve, ["nowhere"]);
        expect(result.nowhere, `${phase} ${label}`).toMatch(/^rejected: .*doesn't exist/);
      }
    }
  });
});
