import { prisma } from "~/db.server";
import { mcpRefusedOrganizationIds } from "../policy/mcpAccess.server";
import type { McpIdentity } from "../types";
import type { McpToolDefinition } from "../registry.server";
import { fenceUntrusted } from "../gate/fence.server";
import { defineReadTool, textResult } from "./define.server";
import { ListOrgsInput, ListProjectsInput } from "./schemas/orgs";

// Membership is read from the primary: the result now decides what this connection may see.
async function withoutRefused<T>(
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

const notAvailableText = (count: number) =>
  count === 1
    ? "1 organization is not available to this connection: remote MCP is not enabled for it yet, or its MCP access settings refuse this connection."
    : `${count} organizations are not available to this connection: remote MCP is not enabled for them yet, or their MCP access settings refuse this connection.`;

// A partial list says how many organizations were left out, never which.
const withHidden = (text: string, hidden: number) =>
  hidden === 0 ? text : [text, notAvailableText(hidden)].filter(Boolean).join("\n\n");

const listOrgs = defineReadTool({
  name: "list_orgs",
  title: "List Organizations",
  description:
    "List all organizations for the current user. Useful when looking up an org slug or ID.",
  shape: ListOrgsInput.shape,
  auth: { user: true, action: "read", subject: "organizations" },
  run: async (_input, { identity }) => {
    const member = await prisma.organization.findMany({
      where: {
        deletedAt: null,
        members: { some: { userId: identity.userId } },
      },
    });
    const { items: orgs, hidden } = await withoutRefused(member, (org) => org.id, identity);
    return textResult(
      withHidden(
        orgs
          .map(
            (org) =>
              `- ${fenceUntrusted(org.title, "org-title")} (id=${org.id}) (slug=${org.slug}) (createdAt=${org.createdAt.toISOString()})`
          )
          .join("\n"),
        hidden
      )
    );
  },
});

const listProjects = defineReadTool({
  name: "list_projects",
  title: "List Projects",
  description:
    "List all projects for the current user, useful for when searching for a project and for looking up a projectRef",
  shape: ListProjectsInput.shape,
  auth: { user: true, action: "read", subject: "projects" },
  run: async (_input, { identity }) => {
    const memberProjects = await prisma.project.findMany({
      where: {
        organization: {
          deletedAt: null,
          members: { some: { userId: identity.userId } },
        },
        version: "V3",
        deletedAt: null,
      },
      include: { organization: true },
    });
    const { items: projects, hidden } = await withoutRefused(
      memberProjects,
      (project) => project.organizationId,
      identity
    );

    const groupedByOrg = new Map<
      string,
      { organization: (typeof projects)[number]["organization"]; projects: typeof projects }
    >();
    for (const project of projects) {
      const group = groupedByOrg.get(project.organization.id) ?? {
        organization: project.organization,
        projects: [],
      };
      group.projects.push(project);
      groupedByOrg.set(project.organization.id, group);
    }

    const contents = [...groupedByOrg.values()]
      .map((group) => {
        const parts = [
          `## Organization ${fenceUntrusted(group.organization.title, "org-title")} (id=${group.organization.id}) (slug=${group.organization.slug}) projects:`,
        ];

        for (const project of group.projects) {
          parts.push(
            `- ${fenceUntrusted(project.name, "project-name")} (projectRef=${project.externalRef}) (slug=${project.slug}) (createdAt=${project.createdAt.toISOString()})`
          );
        }

        return parts.join("\n");
      })
      .join("\n");

    return textResult(withHidden(contents, hidden));
  },
});

export const orgsTools: McpToolDefinition[] = [listOrgs, listProjects];
