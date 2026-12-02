import {
  CreateBucketCommand,
  GetObjectTaggingCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { PostgresRunStore } from "@internal/run-store";
import { postgresAndMinioTest, type MinIOConnectionConfig } from "@internal/testcontainers";
import type { PrismaClient } from "@trigger.dev/database";
import { describe, expect, it, vi } from "vitest";
import {
  defaultSnapshotKey,
  guestRegionForWorkerQueue,
  runSnapshotPrefix,
  tagRunSnapshot,
  type SnapshotBucket,
} from "./runSnapshotTag.server";

vi.setConfig({ testTimeout: 60_000 });

function uniqueSlug() {
  return `s${Math.random().toString(36).slice(2, 10)}`;
}

const PER_RUN =
  "{label:trigger.dev/org}/{label:trigger.dev/project}/{label:trigger.dev/env}/{label:trigger.dev/deployment-version}/{label:trigger.dev/run}/{id}";

async function seedBucket(
  minioConfig: MinIOConnectionConfig,
  keyTemplate = PER_RUN
): Promise<SnapshotBucket> {
  const bucket = `snapshots-${uniqueSlug()}`;
  const client = new S3Client({
    credentials: {
      accessKeyId: minioConfig.accessKeyId,
      secretAccessKey: minioConfig.secretAccessKey,
    },
    region: minioConfig.region,
    endpoint: minioConfig.baseUrl,
    forcePathStyle: true,
  });
  await client.send(new CreateBucketCommand({ Bucket: bucket }));
  return { client, bucket, keyPrefix: "snapshots/{cell}/v1", keyTemplate };
}

/** A finished run on version 20261105.3, with a snapshot per entry, oldest first. */
async function seedRun(
  prisma: PrismaClient,
  snapshots: { checkpoint?: { type: "COMPUTE" | "KUBERNETES"; location: string } }[],
  workerCell: string | null = "cell-a"
) {
  const slug = uniqueSlug();
  const organization = await prisma.organization.create({ data: { title: slug, slug } });
  const project = await prisma.project.create({
    data: { name: slug, slug, organizationId: organization.id, externalRef: slug },
  });
  const environment = await prisma.runtimeEnvironment.create({
    data: {
      slug,
      type: "PRODUCTION",
      projectId: project.id,
      organizationId: organization.id,
      apiKey: slug,
      pkApiKey: slug,
      shortcode: slug,
    },
  });
  const worker = await prisma.backgroundWorker.create({
    data: {
      friendlyId: `worker_${slug}`,
      contentHash: "h",
      projectId: project.id,
      runtimeEnvironmentId: environment.id,
      version: "20261105.3",
      metadata: {},
    },
  });
  const run = await prisma.taskRun.create({
    data: {
      friendlyId: `run_${slug}`,
      taskIdentifier: "t",
      payload: "{}",
      traceId: slug,
      spanId: slug,
      queue: "task/t",
      status: "COMPLETED_SUCCESSFULLY",
      runtimeEnvironmentId: environment.id,
      projectId: project.id,
      organizationId: organization.id,
      lockedToVersionId: worker.id,
      annotations: workerCell ? { workerCell } : undefined,
    },
  });
  let at = Date.now() - 60_000;
  for (const [i, s] of snapshots.entries()) {
    const checkpoint = s.checkpoint
      ? await prisma.taskRunCheckpoint.create({
          data: {
            friendlyId: `checkpoint_${slug}_${i}`,
            type: s.checkpoint.type,
            location: s.checkpoint.location,
            projectId: project.id,
            runtimeEnvironmentId: environment.id,
          },
        })
      : undefined;
    await prisma.taskRunExecutionSnapshot.create({
      data: {
        executionStatus: checkpoint ? "SUSPENDED" : "EXECUTING",
        description: "test",
        runId: run.id,
        runStatus: "EXECUTING",
        environmentId: environment.id,
        environmentType: "PRODUCTION",
        projectId: project.id,
        organizationId: organization.id,
        checkpointId: checkpoint?.id,
        createdAt: new Date((at += 1000)),
      },
    });
  }
  const prefix = runSnapshotPrefix({
    root: `snapshots/${workerCell}/v1`,
    organizationId: organization.id,
    projectId: project.id,
    environmentId: environment.id,
    version: worker.version,
    friendlyId: run.friendlyId,
  });
  return { run, organization, prefix };
}

async function put(target: SnapshotBucket, key: string) {
  await target.client.send(new PutObjectCommand({ Bucket: target.bucket, Key: key, Body: "{}" }));
}

async function tagsOf(target: SnapshotBucket, key: string) {
  const { TagSet } = await target.client.send(
    new GetObjectTaggingCommand({ Bucket: target.bucket, Key: key })
  );
  return TagSet ?? [];
}

const completed = [{ Key: "trigger.dev/run-completed", Value: "COMPLETED_SUCCESSFULLY" }];

describe("tagRunSnapshot", () => {
  postgresAndMinioTest(
    "tags the commit.json of the run's latest COMPUTE checkpoint, and again on a repeat",
    async ({ prisma, minioConfig }) => {
      const target = await seedBucket(minioConfig);
      const { run, organization, prefix } = await seedRun(prisma, [
        { checkpoint: { type: "COMPUTE", location: "node-a/snap-old" } },
        {},
        { checkpoint: { type: "COMPUTE", location: "node-b/snap-new" } },
        {},
      ]);
      await put(target, `${prefix}snap-old/commit.json`);
      await put(target, `${prefix}snap-new/commit.json`);
      const deps = {
        runStore: new PostgresRunStore({ prisma, readOnlyPrisma: prisma }),
        prisma,
        bucketFor: (region: string) => (region === "eu-central-1" ? target : undefined),
      };
      const payload = { runId: run.id, organizationId: organization.id, region: "eu-central-1" };

      expect(await tagRunSnapshot(payload, deps)).toBe("tagged");
      expect(await tagRunSnapshot(payload, deps)).toBe("tagged");

      expect(await tagsOf(target, `${prefix}snap-new/commit.json`)).toEqual(completed);
      expect(await tagsOf(target, `${prefix}snap-old/commit.json`)).toEqual([]);
    }
  );

  postgresAndMinioTest(
    "falls back to the newest commit.json under the run's prefix when the last one is missing",
    async ({ prisma, minioConfig }) => {
      const target = await seedBucket(minioConfig);
      const { run, organization, prefix } = await seedRun(prisma, [
        { checkpoint: { type: "COMPUTE", location: "node-a/snap-never-uploaded" } },
      ]);
      await put(target, `${prefix}snap-1/commit.json`);
      await put(target, `${prefix}snap-1/a/0/memory.snapshot`);
      await put(target, `${prefix}snap-2/a/0/memory.snapshot`);
      await put(target, `${prefix}snap-2/commit.json`);
      const deps = {
        runStore: new PostgresRunStore({ prisma, readOnlyPrisma: prisma }),
        prisma,
        bucketFor: () => target,
      };

      expect(
        await tagRunSnapshot({ runId: run.id, organizationId: organization.id, region: "r" }, deps)
      ).toBe("tagged_fallback");

      expect(await tagsOf(target, `${prefix}snap-2/commit.json`)).toEqual(completed);
      expect(await tagsOf(target, `${prefix}snap-1/commit.json`)).toEqual([]);
    }
  );

  postgresAndMinioTest(
    "has nothing to tag when the run's prefix holds no commit.json",
    async ({ prisma, minioConfig }) => {
      const target = await seedBucket(minioConfig);
      const { run, organization, prefix } = await seedRun(prisma, [
        { checkpoint: { type: "COMPUTE", location: "node-a/snap-1" } },
      ]);
      await put(target, `${prefix}snap-1/a/0/memory.snapshot`);
      const deps = {
        runStore: new PostgresRunStore({ prisma, readOnlyPrisma: prisma }),
        prisma,
        bucketFor: () => target,
      };

      expect(
        await tagRunSnapshot({ runId: run.id, organizationId: organization.id, region: "r" }, deps)
      ).toBe("nothing_to_tag");
    }
  );

  postgresAndMinioTest(
    "lists the prefix when the run has no COMPUTE checkpoint, as when a cancel beat the suspend",
    async ({ prisma, minioConfig }) => {
      const target = await seedBucket(minioConfig);
      const deps = {
        runStore: new PostgresRunStore({ prisma, readOnlyPrisma: prisma }),
        prisma,
        bucketFor: () => target,
      };
      const refused = await seedRun(prisma, [{}]);
      await put(target, `${refused.prefix}snap-1/commit.json`);
      const never = await seedRun(prisma, [
        {},
        { checkpoint: { type: "KUBERNETES", location: "somewhere" } },
      ]);

      expect(
        await tagRunSnapshot(
          { runId: refused.run.id, organizationId: refused.organization.id, region: "r" },
          deps
        )
      ).toBe("tagged_fallback");
      expect(await tagsOf(target, `${refused.prefix}snap-1/commit.json`)).toEqual(completed);
      expect(
        await tagRunSnapshot(
          { runId: never.run.id, organizationId: never.organization.id, region: "r" },
          deps
        )
      ).toBe("no_checkpoint");
    }
  );

  postgresAndMinioTest(
    "files the key under the run's stamped cell and leaves another cell's snapshot alone",
    async ({ prisma, minioConfig }) => {
      const target = await seedBucket(minioConfig);
      const deps = {
        runStore: new PostgresRunStore({ prisma, readOnlyPrisma: prisma }),
        prisma,
        bucketFor: () => target,
      };
      const { run, organization, prefix } = await seedRun(prisma, [
        { checkpoint: { type: "COMPUTE", location: "node-a/snap-1" } },
      ]);
      const otherCell = prefix.replace("snapshots/cell-a/", "snapshots/cell-b/");
      await put(target, `${otherCell}snap-1/commit.json`);
      const unstamped = await seedRun(
        prisma,
        [{ checkpoint: { type: "COMPUTE", location: "node-a/snap-1" } }],
        null
      );

      expect(prefix.startsWith("snapshots/cell-a/v1/org_")).toBe(true);
      expect(
        await tagRunSnapshot({ runId: run.id, organizationId: organization.id, region: "r" }, deps)
      ).toBe("nothing_to_tag");
      expect(await tagsOf(target, `${otherCell}snap-1/commit.json`)).toEqual([]);
      expect(
        await tagRunSnapshot(
          { runId: unstamped.run.id, organizationId: unstamped.organization.id, region: "r" },
          deps
        )
      ).toBe("no_cell");
    }
  );

  postgresAndMinioTest(
    "tags the default layout's key from the cell and snapshot id, and skips what it can't derive",
    async ({ prisma, minioConfig }) => {
      const target = await seedBucket(minioConfig, "");
      const deps = {
        runStore: new PostgresRunStore({ prisma, readOnlyPrisma: prisma }),
        prisma,
        bucketFor: () => target,
      };
      const id = "0b2a6f0e-5c1d-4f3e-9a7b-2c4d6e8f0a1b";
      const key = `snapshots/cell-a/v1/snapshot/83/${id}/commit.json`;
      await put(target, key);
      await put(target, `snapshots/cell-b/v1/snapshot/83/${id}/commit.json`);
      const suspended = await seedRun(prisma, [
        { checkpoint: { type: "COMPUTE", location: `node-a/${id}` } },
        {},
      ]);
      const missing = await seedRun(prisma, [
        {
          checkpoint: { type: "COMPUTE", location: "node-a/9c3e1d2a-0000-4000-8000-000000000000" },
        },
      ]);
      const never = await seedRun(prisma, [{}]);
      const run = (r: Awaited<ReturnType<typeof seedRun>>) => ({
        runId: r.run.id,
        organizationId: r.organization.id,
        region: "r",
      });

      expect(await tagRunSnapshot(run(suspended), deps)).toBe("tagged");
      expect(await tagsOf(target, key)).toEqual(completed);
      expect(await tagsOf(target, `snapshots/cell-b/v1/snapshot/83/${id}/commit.json`)).toEqual([]);
      expect(await tagRunSnapshot(run(missing), deps)).toBe("nothing_to_tag");
      expect(await tagRunSnapshot(run(never), deps)).toBe("no_checkpoint");
      expect(
        await tagRunSnapshot(run(suspended), {
          ...deps,
          bucketFor: () => ({ ...target, keyTemplate: "{label:trigger.dev/run}/{id}" }),
        })
      ).toBe("unsupported_layout");
    }
  );
});

describe("runSnapshotPrefix", () => {
  // The cleaner's test vector in compute/docs/store-backends.md ("Remote deletes").
  it("matches the store layout's test vector", () => {
    expect(
      runSnapshotPrefix({
        root: "snapshots/v1",
        organizationId: "abc",
        projectId: "clx8p0r7j0001qz8e4f2h1jkl",
        environmentId: "env_ghi",
        version: "20261105.3",
        friendlyId: "run_jkl",
      })
    ).toBe("snapshots/v1/org_abc/clx8p0r7j0001qz8e4f2h1jkl/env_ghi/20261105.3/run_jkl/");
  });
});

describe("defaultSnapshotKey", () => {
  // fcrun-store-s3 backend/tests.rs `the_default_snapshot_layout_keeps_its_shard`.
  it("shards by the first byte of the id's SHA-256", () => {
    expect(defaultSnapshotKey("0b2a6f0e-5c1d-4f3e-9a7b-2c4d6e8f0a1b")).toBe(
      "snapshot/83/0b2a6f0e-5c1d-4f3e-9a7b-2c4d6e8f0a1b"
    );
  });
});

describe("guestRegionForWorkerQueue", () => {
  const groups = [
    { masterQueue: "eu-central-1-next", region: "eu-central-1", workloadType: "MICROVM" as const },
    { masterQueue: "eu-central-1", region: "eu-central-1", workloadType: "CONTAINER" as const },
  ];

  it("finds guest queues and skips container ones", () => {
    expect(guestRegionForWorkerQueue("eu-central-1-next", groups)).toBe("eu-central-1");
    expect(guestRegionForWorkerQueue("eu-central-1", groups)).toBeUndefined();
    expect(guestRegionForWorkerQueue("unknown", groups)).toBeUndefined();
    expect(guestRegionForWorkerQueue("eu-central-1:v2:ondemand:fresh:compute:stable", groups)).toBe(
      "eu-central-1"
    );
    expect(guestRegionForWorkerQueue("eu-central-1:v2:ondemand:fresh:any:stable", groups)).toBe(
      "eu-central-1"
    );
    expect(
      guestRegionForWorkerQueue("eu-central-1:v2:ondemand:fresh:container:stable", groups)
    ).toBeUndefined();
  });
});
