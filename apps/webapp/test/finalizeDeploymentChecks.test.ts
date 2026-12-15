import { containerTest } from "@internal/testcontainers";
import type { PrismaClient, WorkerDeploymentStatus } from "@trigger.dev/database";
import type { RedisOptions } from "ioredis";
import { describe, expect, vi } from "vitest";
import { deploymentReviewPath, offersDeploymentReview } from "~/utils/deploymentReview";
import {
  createRuntimeEnvironment,
  createTestOrgProjectWithMember,
  uniqueId,
} from "./fixtures/environmentVariablesFixtures";

vi.setConfig({ testTimeout: 60_000 });

const DIGEST = `sha256:${"d".repeat(64)}`;

// Finalize publishes to the project pub/sub, which reads its Redis from the env at import, so the
// env must point at the container BEFORE the modules load. Hence dynamic imports; vitest runs each
// file in its own fork, so the change can't leak into other suites. The modules load once per
// file, so every test here shares the file's Redis: a Redis per test would leave later tests
// waiting on the first test's stopped container.
async function load(redisOptions: RedisOptions) {
  process.env.REDIS_HOST = redisOptions.host;
  process.env.REDIS_PORT = String(redisOptions.port);
  process.env.REDIS_TLS_DISABLED = "true";
  const [finalize, environments, checks] = await Promise.all([
    import("~/v3/services/finalizeDeployment.server"),
    import("~/models/runtimeEnvironment.server"),
    import("~/v3/deploymentChecks.server"),
  ]);
  return { ...finalize, ...environments, ...checks };
}

type Loaded = Awaited<ReturnType<typeof load>>;

async function seed(prisma: PrismaClient, loaded: Loaded, status: WorkerDeploymentStatus) {
  const { organization, project } = await createTestOrgProjectWithMember(prisma);
  const environment = await createRuntimeEnvironment(prisma, {
    projectId: project.id,
    organizationId: organization.id,
    type: "PRODUCTION",
  });
  const worker = await prisma.backgroundWorker.create({
    data: {
      friendlyId: uniqueId("worker"),
      contentHash: uniqueId("hash"),
      version: "20260101.1",
      metadata: {},
      projectId: project.id,
      runtimeEnvironmentId: environment.id,
    },
  });
  const deployment = await prisma.workerDeployment.create({
    data: {
      friendlyId: uniqueId("deployment"),
      shortCode: uniqueId("short"),
      contentHash: uniqueId("hash"),
      version: "20260101.1",
      projectId: project.id,
      environmentId: environment.id,
      workerId: worker.id,
      status,
      imageReference: "registry.example.com/deployments/proj_test:20260101.1.prod",
    },
  });
  const authenticated = loaded.toAuthenticated(
    await prisma.runtimeEnvironment.findFirstOrThrow({
      where: { id: environment.id },
      include: loaded.authIncludeBase,
    })
  );
  return { deployment, authenticated };
}

describe("finalize and deployment checks", () => {
  containerTest(
    "queues a check only once the deployment is DEPLOYED, and never on a repeat or a refused finalize",
    async ({ prisma, redisOptions }) => {
      // Catches: a check queued before the guarded DEPLOYED write, again on a repeated finalize,
      // or for a deployment that never finished.
      const loaded = await load(redisOptions);
      const queue = loaded.createDeploymentChecksWorker({
        redisOptions,
        concurrency: { workers: 1, tasksPerWorker: 1, limit: 1 },
        shutdownTimeoutMs: 1_000,
      });
      const calls: Array<{ deploymentId: string; status?: WorkerDeploymentStatus }> = [];
      const pending: Promise<void>[] = [];
      const service = new loaded.FinalizeDeploymentService(prisma, (deploymentId) => {
        const queued = (async () => {
          const row = await prisma.workerDeployment.findFirst({ where: { id: deploymentId } });
          calls.push({ deploymentId, status: row?.status });
          await loaded.enqueueDeploymentCheck(queue, deploymentId, [], {
            wentLive: false,
            canRun: () => true,
          });
        })();
        pending.push(queued);
        return queued;
      });

      try {
        const finishing = await seed(prisma, loaded, "DEPLOYING");
        await service.call(finishing.authenticated, finishing.deployment.friendlyId, {
          skipPromotion: true,
          imageDigest: DIGEST,
        });
        await service.call(finishing.authenticated, finishing.deployment.friendlyId, {
          skipPromotion: true,
          imageDigest: DIGEST,
        });

        const failed = await seed(prisma, loaded, "FAILED");
        await expect(
          service.call(failed.authenticated, failed.deployment.friendlyId, {
            skipPromotion: true,
          })
        ).rejects.toThrow("not in DEPLOYING status");

        await Promise.all(pending);

        expect(calls).toEqual([{ deploymentId: finishing.deployment.id, status: "DEPLOYED" }]);
        expect(await queue.queue.size()).toBe(1);
      } finally {
        await queue.stop();
      }
    }
  );

  containerTest(
    "queues the check as soon as the deployment is DEPLOYED, before later finalize steps run",
    async ({ prisma, redisOptions }) => {
      // Catches: the check queued after the DEPLOYED write instead of immediately after it. A
      // later step is made to fail on purpose, before finalize publishes to the project pub/sub.
      const loaded = await load(redisOptions);
      const queue = loaded.createDeploymentChecksWorker({
        redisOptions,
        concurrency: { workers: 1, tasksPerWorker: 1, limit: 1 },
        shutdownTimeoutMs: 1_000,
      });
      const calls: Array<{ deploymentId: string; status?: WorkerDeploymentStatus }> = [];
      const pending: Promise<void>[] = [];
      const service = new loaded.FinalizeDeploymentService(prisma, (deploymentId) => {
        const queued = (async () => {
          const row = await prisma.workerDeployment.findFirst({ where: { id: deploymentId } });
          calls.push({ deploymentId, status: row?.status });
          await loaded.enqueueDeploymentCheck(queue, deploymentId, [], {
            wentLive: false,
            canRun: () => true,
          });
        })();
        pending.push(queued);
        return queued;
      });

      try {
        const target = await seed(prisma, loaded, "DEPLOYING");
        // Promotion refuses a deployment that is already current, so that later step fails.
        await prisma.workerDeploymentPromotion.create({
          data: {
            label: "current",
            deploymentId: target.deployment.id,
            environmentId: target.deployment.environmentId,
          },
        });

        await expect(
          service.call(target.authenticated, target.deployment.friendlyId, { imageDigest: DIGEST })
        ).rejects.toThrow();
        await Promise.all(pending);

        expect(calls).toEqual([{ deploymentId: target.deployment.id, status: "DEPLOYED" }]);
        expect(await queue.queue.size()).toBe(1);
      } finally {
        await queue.stop();
      }
    }
  );

  containerTest(
    "refuses a keyless deployment when the primary shows computeOnly and the env's flags don't",
    async ({ prisma, redisOptions }) => {
      // Catches: finalize trusting replica-loaded flags, so an org's first compute-only deploy
      // finalizes and promotes a deployment with no compute template.
      const loaded = await load(redisOptions);
      const queued: string[] = [];
      const service = new loaded.FinalizeDeploymentService(prisma, async (deploymentId) => {
        queued.push(deploymentId);
      });

      const target = await seed(prisma, loaded, "DEPLOYING");
      expect(target.authenticated.organization.featureFlags).not.toHaveProperty("computeOnly");
      await prisma.organization.update({
        where: { id: target.authenticated.organizationId },
        data: { featureFlags: { computeOnly: true } },
      });

      await expect(
        service.call(target.authenticated, target.deployment.friendlyId, { imageDigest: DIGEST })
      ).rejects.toThrow("This deploy couldn't be completed. Try deploying again");

      const row = await prisma.workerDeployment.findFirstOrThrow({
        where: { id: target.deployment.id },
        include: { promotions: true },
      });
      expect(row.status).toBe("FAILED");
      expect(row.promotions).toEqual([]);
      expect(queued).toEqual([]);
    }
  );

  containerTest(
    "queues the check of a deploy that went live on the gate wait marked, and others unmarked",
    async ({ prisma, redisOptions }) => {
      // Catches: a deploy that went live on the gate wait checked like an unchecked one, which
      // follows the settings of the moment and can skip it, or stored with the client's digest
      // instead of the one its tag pointed to.
      const TAG_DIGEST = `sha256:${"f".repeat(64)}`;
      const loaded = await load(redisOptions);
      const queued: Array<{ deploymentId: string; options: unknown }> = [];
      const queueCheck = async (
        deploymentId: string,
        _machineIds: string[],
        options: { wentLive: boolean }
      ) => {
        queued.push({ deploymentId, options });
      };
      const wentLive = new loaded.FinalizeDeploymentService(prisma, queueCheck, async () => ({
        kind: "proceed",
        checked: false,
        imageDigest: TAG_DIGEST,
        wentLive: true,
        machineImageReferences: [],
      }));
      const unchecked = new loaded.FinalizeDeploymentService(prisma, queueCheck, async () => ({
        kind: "proceed",
        checked: false,
      }));

      const first = await seed(prisma, loaded, "DEPLOYING");
      await wentLive.call(first.authenticated, first.deployment.friendlyId, {
        skipPromotion: true,
        imageDigest: DIGEST,
      });
      const second = await seed(prisma, loaded, "DEPLOYING");
      await unchecked.call(second.authenticated, second.deployment.friendlyId, {
        skipPromotion: true,
        imageDigest: DIGEST,
      });

      const firstRow = await prisma.workerDeployment.findFirstOrThrow({
        where: { id: first.deployment.id },
      });
      expect(firstRow.imageReference).toBe(
        `registry.example.com/deployments/proj_test:20260101.1.prod@${TAG_DIGEST}`
      );
      expect(queued).toEqual([
        { deploymentId: first.deployment.id, options: { wentLive: true } },
        { deploymentId: second.deployment.id, options: { wentLive: false } },
      ]);
    }
  );

  containerTest(
    "fails a deployment whose required template was not stored",
    async ({ prisma, redisOptions }) => {
      // Catches: a deploy that must have a template going live without one, or a deploy that has
      // its template being refused.
      const loaded = await load(redisOptions);
      const service = new loaded.FinalizeDeploymentService(
        prisma,
        async () => {},
        async () => ({ kind: "proceed", checked: false })
      );
      const body = { skipPromotion: true, imageDigest: DIGEST };
      const status = async (id: string) =>
        (await prisma.workerDeployment.findFirstOrThrow({ where: { id } })).status;

      const keyless = await seed(prisma, loaded, "DEPLOYING");
      await expect(
        service.call(
          keyless.authenticated,
          keyless.deployment.friendlyId,
          body,
          undefined,
          undefined,
          { mode: "require", outcome: "failed" }
        )
      ).rejects.toThrow("couldn't be completed");
      expect(await status(keyless.deployment.id)).toBe("FAILED");

      const built = await seed(prisma, loaded, "DEPLOYING");
      await prisma.workerDeployment.update({
        where: { id: built.deployment.id },
        data: { templateKey: "0123456789abcdef".repeat(4) },
      });
      await service.call(
        built.authenticated,
        built.deployment.friendlyId,
        body,
        undefined,
        undefined,
        { mode: "require", outcome: "built" }
      );
      expect(await status(built.deployment.id)).toBe("DEPLOYED");
    }
  );

  containerTest(
    "stores and returns the review link for a refused deploy of an org that pays",
    async ({ prisma, redisOptions }) => {
      // Catches: the review link given to the client but not stored on the deployment, so the
      // deployment page shows no review button, or stored but not returned to the CLI and API;
      // or given to the client for a deployment that was already final, where it leads nowhere.
      const loaded = await load(redisOptions);
      const origin = "https://cloud.example.com";
      const refused = await seed(prisma, loaded, "DEPLOYING");
      const friendlyId = refused.deployment.friendlyId;
      await expect(
        loaded.failRefusedDeployment(
          prisma,
          refused.authenticated,
          friendlyId,
          { name: "DeploymentFailed", message: loaded.deploymentRefusedMessage(friendlyId) },
          { mode: "none", outcome: "none" },
          { planState: async () => "paying", origin }
        )
      ).rejects.toThrow(`${origin}${deploymentReviewPath(friendlyId)}`);
      const row = await prisma.workerDeployment.findFirstOrThrow({
        where: { id: refused.deployment.id },
      });
      expect(row.status).toBe("FAILED");
      expect(row.errorData).toMatchObject({ reviewOffered: true });
      expect(
        offersDeploymentReview({ ...row, errorData: row.errorData as { message?: unknown } })
      ).toBe(true);

      // An overlapping finalize refused too, after the first failed it: it returns the stored link.
      await expect(
        loaded.failRefusedDeployment(
          prisma,
          refused.authenticated,
          friendlyId,
          { name: "DeploymentFailed", message: loaded.deploymentRefusedMessage(friendlyId) },
          { mode: "none", outcome: "none" },
          { planState: async () => "unknown", origin }
        )
      ).rejects.toThrow(`${origin}${deploymentReviewPath(friendlyId)}`);

      // Canceled while it was checked: not failed with the link, so the client doesn't get one.
      const canceled = await seed(prisma, loaded, "CANCELED");
      const refusedMessage = loaded.deploymentRefusedMessage(canceled.deployment.friendlyId);
      await expect(
        loaded.failRefusedDeployment(
          prisma,
          canceled.authenticated,
          canceled.deployment.friendlyId,
          { name: "DeploymentFailed", message: refusedMessage },
          { mode: "none", outcome: "none" },
          { planState: async () => "paying", origin }
        )
      ).rejects.toThrow(refusedMessage);
      const canceledRow = await prisma.workerDeployment.findFirstOrThrow({
        where: { id: canceled.deployment.id },
      });
      expect(canceledRow.status).toBe("CANCELED");
      expect(canceledRow.errorData).toBeNull();
    }
  );

  containerTest(
    "fails a refused deployment, and keeps the resolved digest when it goes on",
    async ({ prisma, redisOptions }) => {
      // Catches: a refused deployment marked DEPLOYED or given a follow-up check, the client's
      // digest stored in place of the resolved one, or a follow-up queued when it already ran.
      const loaded = await load(redisOptions);
      const CHECKED = `sha256:${"e".repeat(64)}`;
      const message = "This deployment could not be completed.";
      const queued: string[] = [];
      const serviceWith = (gate: Loaded["gateDeployment"]) =>
        new loaded.FinalizeDeploymentService(
          prisma,
          async (deploymentId) => {
            queued.push(deploymentId);
          },
          gate
        );

      const refused = await seed(prisma, loaded, "DEPLOYING");
      await expect(
        serviceWith(async () => ({
          kind: "refuse",
          error: { name: "DeploymentFailed", message },
        })).call(refused.authenticated, refused.deployment.friendlyId, {
          imageDigest: DIGEST,
        })
      ).rejects.toThrow(message);
      const failedRow = await prisma.workerDeployment.findFirstOrThrow({
        where: { id: refused.deployment.id },
        include: { promotions: true },
      });
      expect(failedRow.status).toBe("FAILED");
      expect(failedRow.errorData).toMatchObject({ name: "DeploymentFailed", message });
      expect(failedRow.promotions).toEqual([]);

      const checked = await seed(prisma, loaded, "DEPLOYING");
      await serviceWith(async () => ({
        kind: "proceed",
        checked: true,
        imageDigest: CHECKED,
        machineImageReferences: [],
      })).call(checked.authenticated, checked.deployment.friendlyId, {
        skipPromotion: true,
        imageDigest: DIGEST,
      });
      const deployedRow = await prisma.workerDeployment.findFirstOrThrow({
        where: { id: checked.deployment.id },
      });
      expect(deployedRow.status).toBe("DEPLOYED");
      expect(deployedRow.imageReference).toBe(
        `registry.example.com/deployments/proj_test:20260101.1.prod@${CHECKED}`
      );

      expect(queued).toEqual([]);

      // A machine image stored after the gate ran (an overlapping finalize) was never checked.
      const unchecked = await seed(prisma, loaded, "DEPLOYING");
      await prisma.workerDeploymentMachine.create({
        data: {
          deploymentId: unchecked.deployment.id,
          machineId: "gpu",
          imageReference: `registry.example.com/deployments/proj_test:20260101.1.prod.gpu@${CHECKED}`,
        },
      });
      await expect(
        serviceWith(async () => ({
          kind: "proceed",
          checked: true,
          imageDigest: CHECKED,
          machineImageReferences: [],
        })).call(unchecked.authenticated, unchecked.deployment.friendlyId, {
          skipPromotion: true,
          imageDigest: DIGEST,
        })
      ).rejects.toThrow(loaded.DEPLOYMENT_CHECK_UNAVAILABLE_MESSAGE);
      const uncheckedRow = await prisma.workerDeploymentMachine.findFirstOrThrow({
        where: { deploymentId: unchecked.deployment.id },
        include: { deployment: true },
      });
      expect(uncheckedRow.deployment.status).toBe("FAILED");

      // The same while a deploy that went live on the gate wait was waiting, with the gate run by
      // finalize itself: an overlapping finalize stores a machine image during the wait. It never
      // had a check at finalize, so the deploy can't go live with it.
      const wentLive = await seed(prisma, loaded, "DEPLOYING");
      await expect(
        serviceWith(async (input) => {
          await prisma.workerDeploymentMachine.create({
            data: {
              deploymentId: wentLive.deployment.id,
              machineId: "gpu",
              imageReference: `registry.example.com/deployments/proj_test:20260101.1.prod.gpu@${CHECKED}`,
            },
          });
          return {
            kind: "proceed",
            checked: false,
            imageDigest: CHECKED,
            wentLive: true,
            machineImageReferences: (input.machineImages ?? []).map(
              (machine) => machine.imageReference
            ),
          };
        }).call(wentLive.authenticated, wentLive.deployment.friendlyId, {
          skipPromotion: true,
          imageDigest: DIGEST,
        })
      ).rejects.toThrow(loaded.DEPLOYMENT_CHECK_UNAVAILABLE_MESSAGE);
      const wentLiveRow = await prisma.workerDeployment.findFirstOrThrow({
        where: { id: wentLive.deployment.id },
      });
      expect(wentLiveRow.status).toBe("FAILED");
      expect(queued).toEqual([]);
    }
  );

  containerTest(
    "stores the digest check's digest and still queues the check after, and pins nothing without an image",
    async ({ prisma, redisOptions }) => {
      // Catches: the client's digest stored when the digest check enforced the tag's, the check
      // after the deploy skipped for it, or a "null@sha256:..." reference that looks runnable.
      const loaded = await load(redisOptions);
      const TAGGED = `sha256:${"f".repeat(64)}`;
      const queued: string[] = [];
      const serviceWith = (gate: Loaded["gateDeployment"]) =>
        new loaded.FinalizeDeploymentService(
          prisma,
          async (deploymentId) => {
            queued.push(deploymentId);
          },
          gate
        );

      const enforced = await seed(prisma, loaded, "DEPLOYING");
      await serviceWith(async () => ({
        kind: "proceed",
        checked: false,
        imageDigest: TAGGED,
      })).call(enforced.authenticated, enforced.deployment.friendlyId, {
        skipPromotion: true,
        imageDigest: DIGEST,
      });
      expect(
        (await prisma.workerDeployment.findFirstOrThrow({ where: { id: enforced.deployment.id } }))
          .imageReference
      ).toBe(`registry.example.com/deployments/proj_test:20260101.1.prod@${TAGGED}`);
      expect(queued).toEqual([enforced.deployment.id]);

      const imageless = await seed(prisma, loaded, "DEPLOYING");
      await prisma.workerDeployment.update({
        where: { id: imageless.deployment.id },
        data: { imageReference: null },
      });
      await serviceWith(async () => ({ kind: "proceed", checked: false })).call(
        imageless.authenticated,
        imageless.deployment.friendlyId,
        { skipPromotion: true, imageDigest: DIGEST }
      );
      const imagelessRow = await prisma.workerDeployment.findFirstOrThrow({
        where: { id: imageless.deployment.id },
      });
      expect(imagelessRow.status).toBe("DEPLOYED");
      expect(imagelessRow.imageReference).toBeNull();
    }
  );
});
