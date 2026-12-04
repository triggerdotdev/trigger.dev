import { prisma } from "~/db.server";
import { mcpRefusedOrganizationIds } from "../policy/mcpAccess.server";
import type { McpIdentity } from "../types";

export const LIST_PROJECTS_AUTH = { user: true, action: "read", subject: "projects" } as const;

// Membership is read from the primary: the result now decides what this connection may see.
export async function withoutRefused<T>(
  items: T[],
  organizationIdOf: (item: T) => string,
  identity: McpIdentity
): Promise<{ items: T[]; hidden: number }> {
  const ids = [...new Set(items.map(organizationIdOf))];
  const refused = await mcpRefusedOrganizationIds(ids, identity);
  return {
    items: items.filter((item) => !refused.has(organizationIdOf(item))),
    hidden: refused.size,
  };
}

export function memberProjects(userId: string) {
  return prisma.project.findMany({
    where: {
      organization: {
        deletedAt: null,
        members: { some: { userId } },
      },
      version: "V3",
      deletedAt: null,
    },
    include: { organization: true },
    orderBy: [{ organizationId: "asc" }, { createdAt: "asc" }, { id: "asc" }],
  });
}

export async function listUsableProjects(identity: McpIdentity) {
  const projects = await memberProjects(identity.userId);
  return withoutRefused(projects, (project) => project.organizationId, identity);
}
