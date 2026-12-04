import { fenceUntrusted } from "../../gate/fence.server";
import { quoted } from "./logFields";

const VALUE_CHARS = 512;
const MAX_TASKS = 200;

export function deploymentTaskLines(tasks: Array<{ slug: string; filePath: string }>): string[] {
  if (tasks.length === 0) return [];
  const rows = tasks
    .slice(0, MAX_TASKS)
    .map((task) => `- ${quoted(task.slug, VALUE_CHARS)} ${quoted(task.filePath, VALUE_CHARS)}`);
  return [
    "",
    "Tasks (slug, file):",
    fenceUntrusted(["", ...rows, ""].join("\n"), "deploy-tasks"),
    ...(tasks.length > MAX_TASKS
      ? [
          `… ${tasks.length - MAX_TASKS} more tasks not shown. Use get_current_worker for the current version's full task list.`,
        ]
      : []),
  ];
}
