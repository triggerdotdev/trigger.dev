import { postgresTest } from "@internal/testcontainers";
import type { PrismaClient } from "@trigger.dev/database";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, vi } from "vitest";
import type { safeWebhookFetch } from "./safeWebhookFetch.server";
import type { ControlPlaneResolver } from "~/v3/runOpsMigration/controlPlaneResolver.server";
import { createInMemoryTracing } from "../../../../test/utils/tracing";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

async function seedAlert(
  prisma: PrismaClient,
  { url, version, withRun }: { url: string; version: string; withRun?: boolean }
) {
  const { env } = await import("~/env.server");
  const { encryptSecret } = await import("~/services/secrets/secretStore.server");
  const slug = `s${Math.random().toString(36).slice(2, 10)}`;

  const organization = await prisma.organization.create({ data: { title: slug, slug } });
  const project = await prisma.project.create({
    data: { name: slug, slug, organizationId: organization.id, externalRef: slug },
  });
  const environment = await prisma.runtimeEnvironment.create({
    data: {
      slug: "prod",
      type: "PRODUCTION",
      apiKey: `tr_${slug}`,
      pkApiKey: `pk_${slug}`,
      shortcode: slug,
      organizationId: organization.id,
      projectId: project.id,
    },
  });
  const channel = await prisma.projectAlertChannel.create({
    data: {
      friendlyId: slug,
      name: "hook",
      type: "WEBHOOK",
      properties: {
        type: "WEBHOOK",
        url,
        version,
        secret: await encryptSecret(env.ENCRYPTION_KEYRING, "whsec_test"),
      },
      alertTypes: ["DEPLOYMENT_SUCCESS"],
      environmentTypes: ["PRODUCTION"],
      deduplicationKey: slug,
      projectId: project.id,
    },
  });
  const deployment = await prisma.workerDeployment.create({
    data: {
      friendlyId: `d_${slug}`,
      contentHash: slug,
      shortCode: slug,
      version: "20240101.1",
      projectId: project.id,
      environmentId: environment.id,
    },
  });

  const run = withRun
    ? await prisma.taskRun.create({
        data: {
          friendlyId: `run_${slug}`,
          taskIdentifier: "t",
          payload: "{}",
          traceId: slug,
          spanId: slug,
          queue: "task/t",
          runtimeEnvironmentId: environment.id,
          projectId: project.id,
        },
      })
    : undefined;

  return prisma.projectAlert.create({
    data: {
      taskRunId: run?.id,
      friendlyId: `a_${slug}`,
      type: "DEPLOYMENT_SUCCESS",
      projectId: project.id,
      environmentId: environment.id,
      channelId: channel.id,
      workerDeploymentId: deployment.id,
    },
  });
}

async function deliver(
  prisma: PrismaClient,
  alertId: string,
  isLastAttempt: boolean,
  controlPlaneResolver?: ControlPlaneResolver
) {
  const { DeliverAlertService } = await import("./deliverAlert.server");
  return new DeliverAlertService({ prisma, controlPlaneResolver }).call(alertId, {
    isLastAttempt,
  });
}

const statusOf = async (prisma: PrismaClient, id: string) =>
  (await prisma.projectAlert.findUniqueOrThrow({ where: { id } })).status;

describe("DeliverAlertService failure status", () => {
  postgresTest(
    "a permanently refused send marks the alert FAILED without throwing",
    async ({ prisma, postgresContainer }) => {
      process.env.DATABASE_URL = postgresContainer.getConnectionUri();
      const alert = await seedAlert(prisma, { url: "http://127.0.0.1/hook", version: "v1" });

      await deliver(prisma, alert.id, false);

      expect(await statusOf(prisma, alert.id)).toBe("FAILED");
    }
  );

  postgresTest(
    "a throw stays PENDING until the last attempt, then marks FAILED and rethrows",
    async ({ prisma, postgresContainer }) => {
      process.env.DATABASE_URL = postgresContainer.getConnectionUri();
      const alert = await seedAlert(prisma, { url: "https://example.com/hook", version: "v9" });

      await expect(deliver(prisma, alert.id, false)).rejects.toThrow("Unknown webhook version");
      expect(await statusOf(prisma, alert.id)).toBe("PENDING");

      await expect(deliver(prisma, alert.id, true)).rejects.toThrow("Unknown webhook version");
      expect(await statusOf(prisma, alert.id)).toBe("FAILED");

      await expect(deliver(prisma, alert.id, false)).rejects.toThrow("Unknown webhook version");
      expect(await statusOf(prisma, alert.id)).toBe("FAILED");
    }
  );

  postgresTest(
    "a FAILED alert is delivered again and becomes SENT, a SENT alert is not sent",
    async ({ prisma, postgresContainer }) => {
      process.env.DATABASE_URL = postgresContainer.getConnectionUri();
      const received: string[] = [];
      const server = createServer((req, res) => {
        received.push(`${req.method} ${req.url}`);
        res.end();
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address() as AddressInfo;
      const url = `http://127.0.0.1:${port}/hook`;
      const unguardedFetch = ((input: string, init?: RequestInit) =>
        fetch(input, init)) as unknown as typeof safeWebhookFetch;

      try {
        const failed = await seedAlert(prisma, { url, version: "v1" });
        const sent = await seedAlert(prisma, { url, version: "v1" });
        await prisma.projectAlert.update({ where: { id: failed.id }, data: { status: "FAILED" } });
        await prisma.projectAlert.update({ where: { id: sent.id }, data: { status: "SENT" } });
        const { DeliverAlertService } = await import("./deliverAlert.server");
        const service = new DeliverAlertService({ prisma, fetchWebhook: unguardedFetch });

        await service.call(sent.id, { isLastAttempt: false });
        expect(received).toEqual([]);
        expect(await statusOf(prisma, sent.id)).toBe("SENT");

        await service.call(failed.id, { isLastAttempt: false });
        expect(received).toEqual(["POST /hook"]);
        expect(await statusOf(prisma, failed.id)).toBe("SENT");
      } finally {
        server.close();
      }
    }
  );

  postgresTest(
    "a throw before the send follows the same attempt rule",
    async ({ prisma, postgresContainer }) => {
      process.env.DATABASE_URL = postgresContainer.getConnectionUri();
      const alert = await seedAlert(prisma, {
        url: "https://example.com/hook",
        version: "v1",
        withRun: true,
      });
      const unresolvable = {
        resolveAuthenticatedEnv: async () => null,
      } as unknown as ControlPlaneResolver;

      await expect(deliver(prisma, alert.id, false, unresolvable)).rejects.toThrow(
        "Could not resolve environment"
      );
      expect(await statusOf(prisma, alert.id)).toBe("PENDING");

      await expect(deliver(prisma, alert.id, true, unresolvable)).rejects.toThrow(
        "Could not resolve environment"
      );
      expect(await statusOf(prisma, alert.id)).toBe("FAILED");
    }
  );

  postgresTest(
    "markAlertFailed leaves a SENT alert alone",
    async ({ prisma, postgresContainer }) => {
      process.env.DATABASE_URL = postgresContainer.getConnectionUri();
      const alert = await seedAlert(prisma, { url: "https://example.com/hook", version: "v1" });
      await prisma.projectAlert.update({ where: { id: alert.id }, data: { status: "SENT" } });

      const { markAlertFailed } = await import("./deliverAlert.server");
      await markAlertFailed(prisma, alert.id);

      expect(await statusOf(prisma, alert.id)).toBe("SENT");
    }
  );

  postgresTest(
    "a send failure tags the active span with reason, channel type and channel id",
    async ({ prisma, postgresContainer }) => {
      process.env.DATABASE_URL = postgresContainer.getConnectionUri();
      const { tracer, exporter } = createInMemoryTracing();

      const failing = await seedAlert(prisma, { url: "https://example.com/hook", version: "v9" });
      const sent = await seedAlert(prisma, { url: "https://example.com/hook", version: "v1" });
      await prisma.projectAlert.update({ where: { id: sent.id }, data: { status: "SENT" } });

      const run = (name: string, alertId: string) =>
        tracer.startActiveSpan(name, async (span) => {
          try {
            await deliver(prisma, alertId, false);
          } catch {
          } finally {
            span.end();
          }
        });

      await run("failing", failing.id);
      await run("early-return", sent.id);

      const attributesOf = (name: string) =>
        exporter.getFinishedSpans().find((s) => s.name === name)?.attributes;

      expect(attributesOf("failing")).toEqual({
        alert_failure_reason: "Error",
        alert_channel_type: "WEBHOOK",
        alert_channel_id: failing.channelId,
      });
      expect(attributesOf("early-return")).toEqual({});
    }
  );

  postgresTest(
    "a failing FAILED write never replaces the delivery outcome",
    async ({ prisma, postgresContainer }) => {
      process.env.DATABASE_URL = postgresContainer.getConnectionUri();
      try {
        await prisma.$executeRawUnsafe(`
        CREATE FUNCTION reject_failed() RETURNS trigger AS $$
        BEGIN
          IF NEW.status = 'FAILED' THEN RAISE EXCEPTION 'status write refused'; END IF;
          RETURN NEW;
        END $$ LANGUAGE plpgsql`);
        await prisma.$executeRawUnsafe(
          `CREATE TRIGGER reject_failed BEFORE UPDATE ON "ProjectAlert"
         FOR EACH ROW EXECUTE FUNCTION reject_failed()`
        );

        const retrying = await seedAlert(prisma, {
          url: "https://example.com/hook",
          version: "v9",
        });
        await expect(deliver(prisma, retrying.id, true)).rejects.toThrow("Unknown webhook version");
        expect(await statusOf(prisma, retrying.id)).toBe("PENDING");

        const refused = await seedAlert(prisma, { url: "http://127.0.0.1/hook", version: "v1" });
        await expect(deliver(prisma, refused.id, false)).resolves.toBeUndefined();
        expect(await statusOf(prisma, refused.id)).toBe("PENDING");
      } finally {
        await prisma.$executeRawUnsafe(`DROP FUNCTION IF EXISTS reject_failed() CASCADE`);
      }
    }
  );
});
