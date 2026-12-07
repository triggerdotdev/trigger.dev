import { containerTest } from "@internal/testcontainers";
import type { AuditLogContext } from "@trigger.dev/plugins";
import rbacPlugin from "@trigger.dev/rbac";
import { afterEach, describe, expect, vi } from "vitest";
import { createEnvironmentApiKey, revokePreviousRootApiKey } from "~/models/api-key.server";
import {
  respondToCompromisedApiKey,
  respondToCompromisedOrganizationAccessToken,
  respondToCompromisedRootApiKey,
} from "~/models/compromisedApiKey.server";
import { createAuditLogs } from "~/services/auditLogs/auditLogHost.server";
import { hashApiKey } from "~/utils/apiKeys";
import {
  createRuntimeEnvironment,
  createTestOrgProjectWithMember,
} from "./fixtures/environmentVariablesFixtures";
import { installAuditLogPlugin, uninstallAuditLogPlugin } from "./helpers/auditLogPlugin";

vi.setConfig({ testTimeout: 60_000 });

afterEach(uninstallAuditLogPlugin);

/**
 * Audit logs with recording on, writing to an in-memory plugin that drops events the real plugin
 * would. The request has no actor or source unless `request` gives them, like the billing
 * service's admin request. `events` waits for every recording in flight and returns the inputs
 * kept; `clear` forgets them.
 */
function captureAuditEvents(
  request: Pick<AuditLogContext, "actor" | "source"> = {
    actor: null,
    source: null,
  }
) {
  const { recorded, controller } = installAuditLogPlugin();
  const auditLogs = createAuditLogs({
    controller: async () => controller,
    isRecordingEnabled: () => true,
    isRecordingEnabledFor: async () => true,
    captureContext: (occurredAt) => () => ({
      occurredAt,
      ...request,
      credential: null,
      onBehalfOf: null,
      endpoint: null,
      origin: null,
      requestId: null,
    }),
  });
  return {
    auditLogs,
    events: async () => {
      await auditLogs.flush();
      return recorded.map((event) => event.input);
    },
    clear: async () => {
      await auditLogs.flush();
      recorded.length = 0;
    },
    /** Each kept event with the context it was recorded in. */
    recorded,
  };
}

const fullAccess = (prisma: Parameters<typeof rbacPlugin.create>[0]["primary"]) =>
  rbacPlugin.create({ primary: prisma, replica: prisma }, { forceFallback: true });

describe("API key quarantine audit events", () => {
  // Catches: leaked keys attributed to whoever happened to call the admin API.
  containerTest("a leaked production root key records a leaked quarantine", async ({ prisma }) => {
    const { auditLogs, events } = captureAuditEvents();
    const { organization, project } = await createTestOrgProjectWithMember(prisma);
    const environment = await createRuntimeEnvironment(prisma, {
      projectId: project.id,
      organizationId: organization.id,
      type: "PRODUCTION",
    });

    const result = await respondToCompromisedRootApiKey(
      { environmentId: environment.id, apiKeySha256: hashApiKey(environment.apiKey) },
      { prismaClient: prisma, auditLogs }
    );
    expect(result.outcome).toBe("quarantined");

    const recorded = await events();
    expect(recorded).toEqual([
      expect.objectContaining({
        action: "api_key.quarantined",
        target: { type: "root_api_key", id: environment.id, name: null },
        changes: expect.objectContaining({ reason: "leaked" }),
        actor: { type: "system", id: null },
        source: "system",
      }),
    ]);
  });

  // Catches: billing's retry after a lost answer moving the deadline or logging a second quarantine.
  containerTest(
    "a production root key reported again keeps its deadline and one event",
    async ({ prisma }) => {
      const { auditLogs, events } = captureAuditEvents();
      const { organization, project } = await createTestOrgProjectWithMember(prisma);
      const environment = await createRuntimeEnvironment(prisma, {
        projectId: project.id,
        organizationId: organization.id,
        type: "PRODUCTION",
      });
      const report = {
        environmentId: environment.id,
        apiKeySha256: hashApiKey(environment.apiKey),
      };

      const first = await respondToCompromisedRootApiKey(report, {
        prismaClient: prisma,
        auditLogs,
      });
      const second = await respondToCompromisedRootApiKey(report, {
        prismaClient: prisma,
        auditLogs,
      });

      expect(first.outcome).toBe("quarantined");
      expect(second).toEqual(first);
      expect((await events()).filter((e) => e.action === "api_key.quarantined")).toHaveLength(1);
    }
  );

  containerTest("a leaked development root key records a leaked revoke", async ({ prisma }) => {
    const { auditLogs, events } = captureAuditEvents();
    const { organization, project, orgMember } = await createTestOrgProjectWithMember(prisma);
    const environment = await createRuntimeEnvironment(prisma, {
      projectId: project.id,
      organizationId: organization.id,
      type: "DEVELOPMENT",
      orgMemberId: orgMember.id,
    });

    await respondToCompromisedRootApiKey(
      { environmentId: environment.id, apiKeySha256: hashApiKey(environment.apiKey) },
      { prismaClient: prisma, auditLogs }
    );

    const recorded = await events();
    expect(recorded).toEqual([
      expect.objectContaining({
        action: "api_key.revoked",
        changes: expect.objectContaining({ reason: "leaked" }),
        actor: { type: "system", id: null },
        source: "system",
      }),
    ]);
  });

  // Catches: a second report of the same leak logging a second quarantine.
  containerTest("an additional key records its quarantine once", async ({ prisma }) => {
    const { auditLogs, events, clear } = captureAuditEvents();
    const { organization, project, user } = await createTestOrgProjectWithMember(prisma);
    const environment = await createRuntimeEnvironment(prisma, {
      projectId: project.id,
      organizationId: organization.id,
      type: "PRODUCTION",
    });
    const created = await createEnvironmentApiKey(
      {
        environmentId: environment.id,
        taskEnvironmentId: environment.id,
        userId: user.id,
        name: "CI",
        presetId: "FULL_ACCESS",
      },
      { prismaClient: prisma, rbacController: fullAccess(prisma) }
    );
    const apiKeyId = created.apiKey.id;
    await clear();

    await respondToCompromisedApiKey({ apiKeyId }, { prismaClient: prisma, auditLogs });
    await respondToCompromisedApiKey({ apiKeyId }, { prismaClient: prisma, auditLogs });

    const recorded = await events();
    const { lastFour } = await prisma.apiKey.findUniqueOrThrow({ where: { id: apiKeyId } });
    expect(recorded).toEqual([
      expect.objectContaining({
        action: "api_key.quarantined",
        target: { type: "additional_api_key", id: apiKeyId, name: "CI" },
        keyLast4s: [lastFour],
        changes: expect.objectContaining({ reason: "leaked" }),
      }),
    ]);
  });

  // Catches: a quarantine deadline later than the key's own expiry, which the key never reaches.
  containerTest("a key that expires sooner is quarantined until its expiry", async ({ prisma }) => {
    const { organization, project, user } = await createTestOrgProjectWithMember(prisma);
    const environment = await createRuntimeEnvironment(prisma, {
      projectId: project.id,
      organizationId: organization.id,
      type: "PRODUCTION",
    });
    const created = await createEnvironmentApiKey(
      {
        environmentId: environment.id,
        taskEnvironmentId: environment.id,
        userId: user.id,
        name: "CI",
        presetId: "FULL_ACCESS",
      },
      { prismaClient: prisma, rbacController: fullAccess(prisma) }
    );
    const expiresAt = new Date(Date.now() + 2 * 60 * 60 * 1000);
    await prisma.apiKey.update({ where: { id: created.apiKey.id }, data: { expiresAt } });

    const result = await respondToCompromisedApiKey(
      { apiKeyId: created.apiKey.id },
      { prismaClient: prisma, auditLogs: captureAuditEvents().auditLogs }
    );

    expect(result).toEqual({ outcome: "quarantined", quarantineExpiresAt: expiresAt });
    const row = await prisma.apiKey.findUniqueOrThrow({ where: { id: created.apiKey.id } });
    expect(row.quarantineExpiresAt).toEqual(expiresAt);
  });

  // Catches: a leaked organization access token revoked with no audit event, or recorded twice
  // when GitHub reports it at a second location.
  containerTest(
    "a leaked organization access token records one system revoke",
    async ({ prisma }) => {
      const { auditLogs, events } = captureAuditEvents();
      const { organization } = await createTestOrgProjectWithMember(prisma);
      const token = await prisma.organizationAccessToken.create({
        data: {
          name: "deploys",
          hashedToken: hashApiKey(`tr_oat_${organization.id}`),
          organizationId: organization.id,
        },
      });

      const first = await respondToCompromisedOrganizationAccessToken(token.id, {
        prismaClient: prisma,
        auditLogs,
      });
      const second = await respondToCompromisedOrganizationAccessToken(token.id, {
        prismaClient: prisma,
        auditLogs,
      });

      expect(first).toEqual({ outcome: "revoked" });
      expect(second).toEqual({ outcome: "not_current" });
      const row = await prisma.organizationAccessToken.findUniqueOrThrow({
        where: { id: token.id },
      });
      expect(row.revokedAt).not.toBeNull();
      expect(await events()).toEqual([
        expect.objectContaining({
          action: "oat.revoked",
          organizationId: organization.id,
          target: { type: "oat", id: token.id, name: "deploys" },
          changes: { reason: "leaked" },
          actor: { type: "system", id: null },
          source: "system",
        }),
      ]);
    }
  );

  // Catches: a leaked development sk_ key revoked with no event, or attributed to whoever called
  // the admin API.
  containerTest("a leaked development key records a leaked revoke", async ({ prisma }) => {
    const { auditLogs, events, clear } = captureAuditEvents();
    const { organization, project, user, orgMember } = await createTestOrgProjectWithMember(prisma);
    const environment = await createRuntimeEnvironment(prisma, {
      projectId: project.id,
      organizationId: organization.id,
      type: "DEVELOPMENT",
      orgMemberId: orgMember.id,
    });
    const created = await createEnvironmentApiKey(
      {
        environmentId: environment.id,
        taskEnvironmentId: environment.id,
        userId: user.id,
        name: "laptop",
        presetId: "FULL_ACCESS",
      },
      { prismaClient: prisma, rbacController: fullAccess(prisma) }
    );
    await clear();

    const result = await respondToCompromisedApiKey(
      { apiKeyId: created.apiKey.id },
      { prismaClient: prisma, auditLogs }
    );

    expect(result).toEqual({ outcome: "revoked" });
    expect(await events()).toEqual([
      expect.objectContaining({
        action: "api_key.revoked",
        target: { type: "additional_api_key", id: created.apiKey.id, name: "laptop" },
        changes: expect.objectContaining({ reason: "leaked" }),
        actor: { type: "system", id: null },
        source: "system",
      }),
    ]);
  });

  // Catches: the owner's "Revoke now" on a quarantined key recorded as the system's, or with no
  // event at all.
  containerTest(
    "revoking a quarantined key now records the owner's manual revoke",
    async ({ prisma }) => {
      const { organization, project, user } = await createTestOrgProjectWithMember(prisma);
      const environment = await createRuntimeEnvironment(prisma, {
        projectId: project.id,
        organizationId: organization.id,
        type: "PRODUCTION",
      });
      await respondToCompromisedRootApiKey(
        { environmentId: environment.id, apiKeySha256: hashApiKey(environment.apiKey) },
        { prismaClient: prisma, auditLogs: captureAuditEvents().auditLogs }
      );
      const quarantined = await prisma.revokedApiKey.findFirstOrThrow({
        where: { runtimeEnvironmentId: environment.id, quarantinedAt: { not: null } },
      });

      const dashboard = captureAuditEvents({
        actor: { type: "user", id: user.id },
        source: "dashboard",
      });
      const revoked = await revokePreviousRootApiKey(
        { environmentId: environment.id, revokedApiKeyId: quarantined.id, userId: user.id },
        { prismaClient: prisma, auditLogs: dashboard.auditLogs }
      );

      expect(revoked).toBe(true);
      const inputs = await dashboard.events();
      expect(inputs).toEqual([
        expect.objectContaining({
          action: "api_key.revoked",
          target: { type: "root_api_key", id: environment.id, name: null },
          changes: expect.objectContaining({ reason: "manual" }),
        }),
      ]);
      // The request's user and source, not an override.
      expect(inputs[0]).not.toHaveProperty("actor", expect.anything());
      expect(dashboard.recorded[0]!.context).toMatchObject({
        actor: { type: "user", id: user.id },
        source: "dashboard",
      });
    }
  );
});
