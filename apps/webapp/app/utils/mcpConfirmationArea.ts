export type ConfirmationMode = "ask" | "skip";

type FilterableTool = { title: string; name: string };

export function filterAreas<T extends { tools: FilterableTool[] }>(areas: T[], query: string) {
  const needle = query.trim().toLowerCase();
  if (!needle) return areas;
  return areas
    .map((area) => ({
      ...area,
      tools: area.tools.filter(
        (tool) =>
          tool.title.toLowerCase().includes(needle) || tool.name.toLowerCase().includes(needle)
      ),
    }))
    .filter((area) => area.tools.length > 0);
}

export function areaSummary(tools: { mode: ConfirmationMode }[]) {
  const skipping = tools.filter((tool) => tool.mode === "skip").length;
  if (skipping === 0) return "All ask first";
  if (skipping === tools.length) return "All run without asking";
  return `${skipping} of ${tools.length} run without asking`;
}

export function allRunWithoutAsking(tools: { mode: ConfirmationMode }[]) {
  return tools.length > 0 && tools.every((tool) => tool.mode === "skip");
}

export function areaSubmission(
  area: { area: string; tools: { name: string; revision: string }[] },
  on: boolean
) {
  return {
    intent: "setAreaConfirmation",
    area: area.area,
    to: on ? "skip" : "ask",
    revisions: JSON.stringify(Object.fromEntries(area.tools.map((t) => [t.name, t.revision]))),
  };
}
