import { prisma, type PrismaClientOrTransaction } from "~/db.server";
import {
  resolveCardVerificationGate,
  type CardVerificationGate,
} from "./cardVerificationGate.server";

/** Shown when a connection is refused, including one started from GitHub or Vercel. */
export const CARD_REQUIRED_TO_CONNECT_MESSAGE =
  "Verify a card on the Billing page to connect GitHub and Vercel. It’s a verification check only, so you won’t be charged.";

export type IntegrationAccess = {
  github: boolean;
  vercel: boolean;
  /** The org must verify a card before it can start a new GitHub or Vercel connection. */
  cardRequired: boolean;
};

export type IntegrationAccessDependencies = {
  client?: PrismaClientOrTransaction;
  resolveGate?: (organizationId: string) => Promise<CardVerificationGate>;
};

/**
 * Whether the org may start a new GitHub or Vercel connection. The card gate decides, as it does
 * for deploys: only a Free org in the cohort without a verified card or a deploy access override
 * is refused. Fails open when billing can't say, so a billing outage never blocks paying orgs.
 */
export async function canConnectIntegration(
  organizationId: string,
  { resolveGate = resolveCardVerificationGate }: IntegrationAccessDependencies = {}
): Promise<boolean> {
  return (await resolveGate(organizationId)) !== "gated";
}

/**
 * Which integration panels a project shows. An org that can't start new connections keeps the
 * panel for a connection it already has, so it can still inspect and disconnect it.
 */
export async function resolveIntegrationAccess(
  organizationId: string,
  projectId: string,
  { client = prisma, resolveGate = resolveCardVerificationGate }: IntegrationAccessDependencies = {}
): Promise<IntegrationAccess> {
  if (await canConnectIntegration(organizationId, { resolveGate })) {
    return { github: true, vercel: true, cardRequired: false };
  }

  const [githubRepository, vercelProject] = await Promise.all([
    client.connectedGithubRepository.findFirst({
      where: {
        projectId,
        repository: { installation: { deletedAt: null, suspendedAt: null } },
      },
      select: { id: true },
    }),
    client.organizationProjectIntegration.findFirst({
      where: {
        projectId,
        deletedAt: null,
        organizationIntegration: { service: "VERCEL", deletedAt: null },
      },
      select: { id: true },
    }),
  ]);

  return {
    github: githubRepository !== null,
    vercel: vercelProject !== null,
    cardRequired: true,
  };
}
