import { prisma } from "~/db.server";
import type { McpToolDefinition } from "../registry.server";
import type { McpIdentity } from "../types";
import { fenceUntrusted } from "../gate/fence.server";
import { projectListText } from "./format/projectList";
import { defineReadTool, textResult } from "./define.server";
import { LIST_PROJECTS_AUTH, listUsableProjects, withoutRefused } from "./projectsList.server";
import { ListOrgsInput, ListProjectsInput } from "./schemas/orgs";

const notAvailableText = (count: number) =>
  count === 1
    ? "1 organization is not available to this connection: remote MCP is not enabled for it yet, or its MCP access settings refuse this connection."
    : `${count} organizations are not available to this connection: remote MCP is not enabled for them yet, or their MCP access settings refuse this connection.`;

// A partial list says how many organizations were left out, never which.
const withHidden = (text: string, hidden: number) =>
  hidden === 0 ? text : [text, notAvailableText(hidden)].filter(Boolean).join("\n\n");

const memberOrganizations = async (identity: McpIdentity) => {
  const member = await prisma.organization.findMany({
    where: {
      deletedAt: null,
      members: { some: { userId: identity.userId } },
    },
  });
  return withoutRefused(member, (org) => org.id, identity);
};

const listOrgs = defineReadTool({
  name: "list_orgs",
  title: "List Organizations",
  description:
    "List all organizations for the current user. Useful when looking up an org slug or ID.",
  shape: ListOrgsInput.shape,
  auth: { user: true, action: "read", subject: "organizations" },
  run: async (_input, { identity }) => {
    const { items: orgs, hidden } = await memberOrganizations(identity);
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
  auth: LIST_PROJECTS_AUTH,
  run: async (input, { identity }) => {
    const { items: projects, hidden } = await listUsableProjects(identity);
    const organizations =
      input.organization !== undefined
        ? (await memberOrganizations(identity)).items.map((org) => org.slug)
        : [];
    return textResult(withHidden(projectListText(projects, input, organizations), hidden));
  },
});

export const orgsTools: McpToolDefinition[] = [listOrgs, listProjects];
