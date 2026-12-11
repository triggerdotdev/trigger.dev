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

import {
  ALLOWED_REGIONS_CHANGED,
  AdminProjectAllowedRegionsService,
  AllowedRegionsConflictError,
  RESET_NOT_CONFIRMED,
  TOO_MANY_REGIONS,
} from "~/v3/services/adminProjectAllowedRegions.server";
import { ServiceValidationError } from "~/v3/services/common.server";

type GroupOptions = {
  hidden?: boolean;
  type?: "MANAGED" | "UNMANAGED";
  projectId?: string;
  workloadType?: "CONTAINER" | "MICROVM";
};

let counter = 0;

async function createGroup(prisma: PrismaClient, name: string, options: GroupOptions = {}) {
  counter += 1;
  return prisma.workerInstanceGroup.create({
    data: {
      type: options.type ?? "MANAGED",
      name,
      masterQueue: name,
      hidden: options.hidden ?? false,
      workloadType: options.workloadType,
      project: options.projectId ? { connect: { id: options.projectId } } : undefined,
      token: { create: { tokenHash: `hash-${name}-${counter}` } },
    },
  });
}

async function createProject(
  prisma: PrismaClient,
  options: { allowedWorkerQueues?: string[]; defaultWorkerGroupId?: string } = {}
) {
  counter += 1;
  const organization = await prisma.organization.create({
    data: { title: `Org ${counter}`, slug: `org-${counter}` },
  });
  return prisma.project.create({
    data: {
      name: `Project ${counter}`,
      slug: `project-${counter}`,
      externalRef: `proj_${counter}`,
      organizationId: organization.id,
      engine: "V2",
      allowedWorkerQueues: options.allowedWorkerQueues ?? [],
      defaultWorkerGroupId: options.defaultWorkerGroupId,
    },
  });
}

async function storedList(prisma: PrismaClient, projectId: string) {
  const project = await prisma.project.findUniqueOrThrow({ where: { id: projectId } });
  return project.allowedWorkerQueues;
}

function service(prisma: PrismaClient) {
  db.client = prisma;
  return new AdminProjectAllowedRegionsService(prisma, prisma);
}

describe("AdminProjectAllowedRegionsService.add", () => {
  postgresTest("appends to an existing list and reports both values", async ({ prisma }) => {
    await createGroup(prisma, "eu");
    await createGroup(prisma, "us");
    await createGroup(prisma, "ap");
    const project = await createProject(prisma, { allowedWorkerQueues: ["eu"] });

    const result = await service(prisma).add({ projectId: project.id, regions: ["us", "ap"] });

    expect(result).toEqual({
      previous: ["eu"],
      current: ["eu", "us", "ap"],
      seededFrom: null,
    });
    expect(await storedList(prisma, project.id)).toEqual(["eu", "us", "ap"]);
  });

  postgresTest(
    "on an empty list seeds the visible regions and the default group first",
    async ({ prisma }) => {
      await createGroup(prisma, "eu");
      await createGroup(prisma, "us");
      await createGroup(prisma, "secret", { hidden: true });
      await createGroup(prisma, "micro", { workloadType: "MICROVM" });
      const projectDefault = await createGroup(prisma, "private-default", { hidden: true });
      const added = await createGroup(prisma, "ap", { hidden: true });
      const project = await createProject(prisma, { defaultWorkerGroupId: projectDefault.id });

      const result = await service(prisma).add({ projectId: project.id, regions: ["ap"] });

      expect([...result.current].sort()).toEqual(["ap", "eu", "private-default", "us"]);
      expect([...(result.seededFrom ?? [])].sort()).toEqual(["eu", "private-default", "us"]);
      expect(result.previous).toEqual([]);
      expect(result.current).toContain(added.masterQueue);
      expect(result.current).not.toContain("secret");
      expect(result.current).not.toContain("micro");
      expect([...(await storedList(prisma, project.id))].sort()).toEqual(
        [...result.current].sort()
      );
    }
  );

  postgresTest(
    "seeds with the compute region when the org has compute access",
    async ({ prisma }) => {
      await createGroup(prisma, "eu");
      await createGroup(prisma, "micro", { workloadType: "MICROVM" });
      await createGroup(prisma, "ap");
      const project = await createProject(prisma);
      await prisma.organization.update({
        where: { id: project.organizationId },
        data: { featureFlags: { hasComputeAccess: true } },
      });

      const result = await service(prisma).add({ projectId: project.id, regions: ["ap"] });

      expect([...result.current].sort()).toEqual(["ap", "eu", "micro"]);
    }
  );

  postgresTest("seeding leaves out another project's unmanaged group", async ({ prisma }) => {
    const other = await createProject(prisma);
    await createGroup(prisma, "other-own", { type: "UNMANAGED", projectId: other.id });
    await createGroup(prisma, "eu");
    await createGroup(prisma, "ap");
    const project = await createProject(prisma);

    const result = await service(prisma).add({ projectId: project.id, regions: ["ap"] });

    expect([...result.current].sort()).toEqual(["ap", "eu"]);
  });

  postgresTest(
    "seeding uses the global default group when the project has none",
    async ({ prisma }) => {
      const globalDefault = await createGroup(prisma, "global-default", { hidden: true });
      await createGroup(prisma, "ap");
      await prisma.featureFlag.create({
        data: { key: "defaultWorkerInstanceGroupId", value: globalDefault.id },
      });
      const project = await createProject(prisma);

      const result = await service(prisma).add({ projectId: project.id, regions: ["ap"] });

      expect([...result.current].sort()).toEqual(["ap", "global-default"]);
    }
  );

  postgresTest("rejects an unknown region without writing", async ({ prisma }) => {
    await createGroup(prisma, "eu");
    const project = await createProject(prisma, { allowedWorkerQueues: ["eu"] });

    await expect(
      service(prisma).add({ projectId: project.id, regions: ["nope"] })
    ).rejects.toBeInstanceOf(ServiceValidationError);
    expect(await storedList(prisma, project.id)).toEqual(["eu"]);
  });

  postgresTest("rejects another project's unmanaged group", async ({ prisma }) => {
    await createGroup(prisma, "eu");
    const other = await createProject(prisma);
    await createGroup(prisma, "other-own", { type: "UNMANAGED", projectId: other.id });
    const project = await createProject(prisma, { allowedWorkerQueues: ["eu"] });

    await expect(
      service(prisma).add({ projectId: project.id, regions: ["other-own"] })
    ).rejects.toBeInstanceOf(ServiceValidationError);
    expect(await storedList(prisma, project.id)).toEqual(["eu"]);
  });

  postgresTest("accepts the project's own unmanaged group", async ({ prisma }) => {
    await createGroup(prisma, "eu");
    const project = await createProject(prisma, { allowedWorkerQueues: ["eu"] });
    await createGroup(prisma, "mine", { type: "UNMANAGED", projectId: project.id });

    const result = await service(prisma).add({ projectId: project.id, regions: ["mine"] });

    expect(result.current).toEqual(["eu", "mine"]);
  });

  postgresTest(
    "rejects duplicates in the request and regions already listed",
    async ({ prisma }) => {
      await createGroup(prisma, "eu");
      await createGroup(prisma, "us");
      const project = await createProject(prisma, { allowedWorkerQueues: ["eu"] });

      await expect(
        service(prisma).add({ projectId: project.id, regions: ["us", "us"] })
      ).rejects.toBeInstanceOf(ServiceValidationError);
      await expect(
        service(prisma).add({ projectId: project.id, regions: ["eu"] })
      ).rejects.toBeInstanceOf(ServiceValidationError);
      expect(await storedList(prisma, project.id)).toEqual(["eu"]);
    }
  );

  postgresTest("rejects more than 50 regions in one request", async ({ prisma }) => {
    const project = await createProject(prisma);
    const regions = Array.from({ length: 51 }, (_, index) => `region-${index}`);

    await expect(service(prisma).add({ projectId: project.id, regions })).rejects.toThrow(
      TOO_MANY_REGIONS
    );
    await expect(service(prisma).remove({ projectId: project.id, regions })).rejects.toThrow(
      TOO_MANY_REGIONS
    );
  });

  postgresTest("rejects an empty request and an unknown project", async ({ prisma }) => {
    const project = await createProject(prisma);

    await expect(
      service(prisma).add({ projectId: project.id, regions: [] })
    ).rejects.toBeInstanceOf(ServiceValidationError);
    await expect(
      service(prisma).add({ projectId: "missing", regions: ["eu"] })
    ).rejects.toBeInstanceOf(ServiceValidationError);
  });

  postgresTest("refuses when the expected list is not the stored list", async ({ prisma }) => {
    await createGroup(prisma, "eu");
    await createGroup(prisma, "us");
    const project = await createProject(prisma, { allowedWorkerQueues: ["eu"] });

    await expect(
      service(prisma).add({
        projectId: project.id,
        regions: ["us"],
        expectedAllowedRegions: ["other"],
      })
    ).rejects.toBeInstanceOf(AllowedRegionsConflictError);
    expect(await storedList(prisma, project.id)).toEqual(["eu"]);
  });

  postgresTest(
    "refuses when the list changes between the read and the write",
    async ({ prisma }) => {
      await createGroup(prisma, "eu");
      await createGroup(prisma, "us");
      await createGroup(prisma, "ap");
      const project = await createProject(prisma, { allowedWorkerQueues: ["eu"] });

      db.client = prisma.$extends({
        query: {
          project: {
            async findFirst({ args, query }) {
              const found = await query(args);
              await prisma.project.update({
                where: { id: project.id },
                data: { allowedWorkerQueues: ["eu", "ap"] },
              });
              return found;
            },
          },
        },
      }) as unknown as PrismaClient;
      const racing = new AdminProjectAllowedRegionsService(db.client, db.client);

      const error = await racing
        .add({ projectId: project.id, regions: ["us"] })
        .catch((thrown: unknown) => thrown);

      expect(error).toBeInstanceOf(AllowedRegionsConflictError);
      expect((error as AllowedRegionsConflictError).message).toBe(ALLOWED_REGIONS_CHANGED);
      expect(await storedList(prisma, project.id)).toEqual(["eu", "ap"]);
    }
  );
});

describe("AdminProjectAllowedRegionsService.remove", () => {
  postgresTest("removes listed regions and reports both values", async ({ prisma }) => {
    await createGroup(prisma, "eu");
    await createGroup(prisma, "us");
    await createGroup(prisma, "ap");
    const project = await createProject(prisma, { allowedWorkerQueues: ["eu", "us", "ap"] });

    const result = await service(prisma).remove({ projectId: project.id, regions: ["us"] });

    expect(result).toEqual({
      previous: ["eu", "us", "ap"],
      current: ["eu", "ap"],
      seededFrom: null,
    });
    expect(await storedList(prisma, project.id)).toEqual(["eu", "ap"]);
  });

  postgresTest("refuses to remove the project default group", async ({ prisma }) => {
    await createGroup(prisma, "eu");
    const projectDefault = await createGroup(prisma, "dflt");
    const project = await createProject(prisma, {
      allowedWorkerQueues: ["eu", "dflt"],
      defaultWorkerGroupId: projectDefault.id,
    });

    await expect(
      service(prisma).remove({ projectId: project.id, regions: ["dflt"] })
    ).rejects.toBeInstanceOf(ServiceValidationError);
    expect(await storedList(prisma, project.id)).toEqual(["eu", "dflt"]);
  });

  postgresTest(
    "refuses to remove the global default group when the project has no default",
    async ({ prisma }) => {
      await createGroup(prisma, "eu");
      const globalDefault = await createGroup(prisma, "global-default");
      await prisma.featureFlag.create({
        data: { key: "defaultWorkerInstanceGroupId", value: globalDefault.id },
      });
      const project = await createProject(prisma, {
        allowedWorkerQueues: ["eu", "global-default"],
      });

      await expect(
        service(prisma).remove({ projectId: project.id, regions: ["global-default"] })
      ).rejects.toBeInstanceOf(ServiceValidationError);
      expect(await storedList(prisma, project.id)).toEqual(["eu", "global-default"]);
    }
  );

  postgresTest("refuses to empty the list", async ({ prisma }) => {
    await createGroup(prisma, "eu");
    await createGroup(prisma, "us");
    const project = await createProject(prisma, { allowedWorkerQueues: ["eu", "us"] });

    await expect(
      service(prisma).remove({ projectId: project.id, regions: ["eu", "us"] })
    ).rejects.toBeInstanceOf(ServiceValidationError);
    expect(await storedList(prisma, project.id)).toEqual(["eu", "us"]);
  });

  postgresTest(
    "refuses regions not in the list, duplicates and an empty list",
    async ({ prisma }) => {
      await createGroup(prisma, "eu");
      await createGroup(prisma, "us");
      const project = await createProject(prisma, { allowedWorkerQueues: ["eu", "us"] });
      const unrestricted = await createProject(prisma);

      await expect(
        service(prisma).remove({ projectId: project.id, regions: ["ap"] })
      ).rejects.toBeInstanceOf(ServiceValidationError);
      await expect(
        service(prisma).remove({ projectId: project.id, regions: ["eu", "eu"] })
      ).rejects.toBeInstanceOf(ServiceValidationError);
      await expect(
        service(prisma).remove({ projectId: unrestricted.id, regions: ["eu"] })
      ).rejects.toBeInstanceOf(ServiceValidationError);
      expect(await storedList(prisma, project.id)).toEqual(["eu", "us"]);
    }
  );

  postgresTest("refuses when the expected list is not the stored list", async ({ prisma }) => {
    await createGroup(prisma, "eu");
    await createGroup(prisma, "us");
    const project = await createProject(prisma, { allowedWorkerQueues: ["eu", "us"] });

    await expect(
      service(prisma).remove({
        projectId: project.id,
        regions: ["us"],
        expectedAllowedRegions: ["eu"],
      })
    ).rejects.toBeInstanceOf(AllowedRegionsConflictError);
    expect(await storedList(prisma, project.id)).toEqual(["eu", "us"]);
  });
});

describe("AdminProjectAllowedRegionsService.get", () => {
  postgresTest("reports the project default group", async ({ prisma }) => {
    const projectDefault = await createGroup(prisma, "dflt");
    const project = await createProject(prisma, {
      allowedWorkerQueues: ["dflt"],
      defaultWorkerGroupId: projectDefault.id,
    });

    expect(await service(prisma).get({ projectId: project.id })).toEqual({
      allowedRegions: ["dflt"],
      defaultRegion: "dflt",
    });
  });

  postgresTest("falls back to the global default group", async ({ prisma }) => {
    await createGroup(prisma, "eu");
    const globalDefault = await createGroup(prisma, "global-default");
    await prisma.featureFlag.create({
      data: { key: "defaultWorkerInstanceGroupId", value: globalDefault.id },
    });
    const project = await createProject(prisma, {
      allowedWorkerQueues: ["eu", "global-default"],
    });

    expect(await service(prisma).get({ projectId: project.id })).toEqual({
      allowedRegions: ["eu", "global-default"],
      defaultRegion: "global-default",
    });
  });
});

describe("AdminProjectAllowedRegionsService.reset", () => {
  postgresTest("empties the list and reports the previous value", async ({ prisma }) => {
    await createGroup(prisma, "eu");
    const project = await createProject(prisma, { allowedWorkerQueues: ["eu"] });

    const result = await service(prisma).reset({ projectId: project.id, confirm: true });

    expect(result).toEqual({ previous: ["eu"], current: [], seededFrom: null });
    expect(await storedList(prisma, project.id)).toEqual([]);
  });

  postgresTest("refuses without explicit confirmation", async ({ prisma }) => {
    await createGroup(prisma, "eu");
    const project = await createProject(prisma, { allowedWorkerQueues: ["eu"] });

    const error = await service(prisma)
      .reset({ projectId: project.id, confirm: false })
      .catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(ServiceValidationError);
    expect((error as ServiceValidationError).message).toBe(RESET_NOT_CONFIRMED);
    expect(await storedList(prisma, project.id)).toEqual(["eu"]);
  });

  postgresTest("refuses when the expected list is not the stored list", async ({ prisma }) => {
    await createGroup(prisma, "eu");
    const project = await createProject(prisma, { allowedWorkerQueues: ["eu"] });

    await expect(
      service(prisma).reset({ projectId: project.id, expectedAllowedRegions: [], confirm: true })
    ).rejects.toBeInstanceOf(AllowedRegionsConflictError);
    expect(await storedList(prisma, project.id)).toEqual(["eu"]);
  });
});
