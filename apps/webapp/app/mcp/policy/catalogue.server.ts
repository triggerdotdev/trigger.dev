import { orgCanSkipConfirmation } from "../gate/approval.server";
import { mcpTools, type McpToolDefinition } from "../registry.server";

export type McpWriteToolEntry = {
  name: string;
  title: string;
  area: string;
  areaLabel: string;
  approval: "required" | "configurable";
  orgConfigurable: boolean;
};

const AREA_LABELS: Record<string, string> = {
  alerts: "Alerts",
  batch: "Batches",
  branches: "Preview branches",
  deployments: "Deployments",
  environments: "Environments",
  envvars: "Environment variables",
  errors: "Errors",
  organizations: "Organization",
  project: "Project settings",
  projects: "Projects",
  prompts: "Prompts",
  query: "Dashboards",
  runs: "Runs",
  sessions: "Sessions",
  tasks: "Tasks and schedules",
  waitpoints: "Waitpoints",
  webhooks: "Webhooks",
};

export function mcpWriteToolCatalogue(tools: McpToolDefinition[] = mcpTools): McpWriteToolEntry[] {
  return tools
    .flatMap((tool): McpWriteToolEntry[] => {
      const approval = tool.approval;
      if (approval !== "required" && approval !== "configurable") return [];
      const auth = tool.auth;
      const area = auth && "subject" in auth ? auth.subject : "other";
      return [
        {
          name: tool.name,
          title: tool.title ?? titleFromName(tool.name),
          area,
          areaLabel: AREA_LABELS[area] ?? titleFromName(area),
          approval,
          orgConfigurable: !!auth && orgCanSkipConfirmation(auth),
        },
      ];
    })
    .sort(
      (a, b) =>
        a.areaLabel.localeCompare(b.areaLabel) ||
        approvalRank(a) - approvalRank(b) ||
        a.name.localeCompare(b.name)
    );
}

const approvalRank = (entry: McpWriteToolEntry) => (entry.approval === "required" ? 0 : 1);

function titleFromName(name: string) {
  const words = name
    .split(/[_\s]+/)
    .filter(Boolean)
    .join(" ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}
