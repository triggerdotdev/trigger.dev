import { fenceUntrusted } from "./fence.server";

type McpAccessRefusalReason =
  | "remote_mcp_not_enabled"
  | "org_mcp_disabled"
  | "org_connections_disabled"
  | "org_pat_disabled"
  | "client_blocked"
  | "connection_blocked";

export type McpAccessDecision =
  | { allowed: true }
  | { allowed: false; reason: McpAccessRefusalReason; organizationSlug: string };

const REFUSALS: Record<McpAccessRefusalReason, (org: string) => string> = {
  remote_mcp_not_enabled: (org) =>
    `Remote MCP is not enabled for organization ${org} yet. Ask whoever runs this Trigger.dev instance to enable it.`,
  org_mcp_disabled: (org) => `Organization ${org} does not allow MCP access. Nothing changed.`,
  org_connections_disabled: (org) =>
    `Organization ${org} does not allow MCP connections. Nothing changed.`,
  org_pat_disabled: (org) =>
    `Organization ${org} does not allow MCP access with personal tokens. Nothing changed.`,
  client_blocked: (org) =>
    `Organization ${org} has blocked this MCP client for all its members. Nothing changed.`,
  connection_blocked: (org) =>
    `Organization ${org} has blocked your connection through this MCP client. Nothing changed.`,
};

export function mcpAccessRefusal(decision: Extract<McpAccessDecision, { allowed: false }>): string {
  return REFUSALS[decision.reason](fenceUntrusted(decision.organizationSlug, "organization-slug"));
}
