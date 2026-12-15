import { randomUUID } from "node:crypto";
import { postgresTest } from "@internal/testcontainers";
import { describe, expect, it, vi } from "vitest";
import type { CardVerificationGate } from "~/v3/cardVerificationGate.server";
import { canConnectIntegration, resolveIntegrationAccess } from "~/v3/integrationAccess.server";

vi.setConfig({ testTimeout: 60_000 });

describe("canConnectIntegration", () => {
  // Catches: an org held by the card gate connecting GitHub or Vercel, or a billing outage
  // ("unknown") locking paying orgs out of their integrations.
  it("refuses only while the card gate holds the org", async () => {
    const connect = (gate: CardVerificationGate) =>
      canConnectIntegration("org_1", { resolveGate: async () => gate });

    expect(await connect("gated")).toBe(false);
    expect(await connect("not_gated")).toBe(true);
    expect(await connect("unknown")).toBe(true);
  });
});

// Catches: an org that can't start new connections also losing the panel for a connection it
// already has, so it can't inspect or disconnect it.
postgresTest(
  "an org that can't connect integrations keeps the ones it already has so it can disconnect them",
  async ({ prisma }) => {
    const org = await prisma.organization.create({
      data: { title: "Org", slug: randomUUID() },
    });
    const createProject = () =>
      prisma.project.create({
        data: {
          name: "Project",
          slug: randomUUID(),
          externalRef: `proj_${randomUUID()}`,
          organizationId: org.id,
        },
      });
    const empty = await createProject();
    const connected = await createProject();

    const installation = await prisma.githubAppInstallation.create({
      data: {
        appInstallationId: BigInt(Math.floor(Math.random() * 1e9)),
        targetId: 1n,
        targetType: "Organization",
        accountHandle: "acme",
        repositorySelection: "SELECTED",
        organizationId: org.id,
      },
    });
    const repository = await prisma.githubRepository.create({
      data: {
        githubId: 1n,
        name: "app",
        fullName: "acme/app",
        htmlUrl: "https://github.com/acme/app",
        private: true,
        defaultBranch: "main",
        installationId: installation.id,
      },
    });
    await prisma.connectedGithubRepository.create({
      data: { projectId: connected.id, repositoryId: repository.id, branchTracking: {} },
    });
    const token = await prisma.secretReference.create({ data: { key: randomUUID() } });
    const vercel = await prisma.organizationIntegration.create({
      data: {
        friendlyId: randomUUID(),
        service: "VERCEL",
        integrationData: {},
        tokenReferenceId: token.id,
        organizationId: org.id,
      },
    });
    await prisma.organizationProjectIntegration.create({
      data: {
        organizationIntegrationId: vercel.id,
        projectId: connected.id,
        externalEntityId: "prj_vercel",
        integrationData: {},
      },
    });

    const access = (projectId: string, gate: CardVerificationGate) =>
      resolveIntegrationAccess(org.id, projectId, {
        client: prisma,
        resolveGate: async () => gate,
      });
    const refused = { github: false, vercel: false, cardRequired: true };

    expect(await access(empty.id, "not_gated")).toEqual({
      github: true,
      vercel: true,
      cardRequired: false,
    });
    expect(await access(empty.id, "gated")).toEqual(refused);
    expect(await access(connected.id, "gated")).toEqual({
      github: true,
      vercel: true,
      cardRequired: true,
    });

    await prisma.githubAppInstallation.update({
      where: { id: installation.id },
      data: { deletedAt: new Date() },
    });
    await prisma.organizationProjectIntegration.updateMany({
      where: { projectId: connected.id },
      data: { deletedAt: new Date() },
    });
    expect(await access(connected.id, "gated")).toEqual(refused);
  }
);
