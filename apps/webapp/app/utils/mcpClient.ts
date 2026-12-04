import { escapeName } from "~/mcp/tools/format/previewEscape";

const MCP_CLIENT_KIND_LABELS: Record<string, string> = {
  PREREGISTERED: "Pre-registered",
  CIMD: "Metadata URL",
  DCR: "Registered dynamically",
};

export function mcpClientKindLabel(kind: string) {
  return MCP_CLIENT_KIND_LABELS[kind] ?? kind;
}

/** The name we set wins; otherwise the client's own name, which it chose and we haven't checked. */
export function mcpClientName(client: {
  displayName: string | null;
  selfReportedName: string | null;
}) {
  const name = client.displayName ?? client.selfReportedName;
  return {
    name: name === null ? null : escapeName(name),
    selfReported: client.displayName === null && client.selfReportedName !== null,
  };
}

export const CONNECTIONS_CURSOR_PARAM = "connections";

export function hasConnectionTypes(tokens: { mcpClient: unknown }[]) {
  return tokens.some((token) => token.mcpClient !== null);
}
