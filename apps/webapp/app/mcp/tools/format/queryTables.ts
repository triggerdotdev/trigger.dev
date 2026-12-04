import { listableQuerySchemas } from "~/v3/querySchemas";
import { echo, fence } from "./toolErrors";

export const agentQueryTables = (includeQueueMetrics: boolean) =>
  listableQuerySchemas({ includeQueueMetrics });

// The query engine names every compiled table; keep only the ones an agent may describe.
function limitTableList(message: string, tables: { name: string }[]): string {
  return message.replace(
    /Available tables: [^\n]*/g,
    `Available tables: ${tables.map((t) => t.name).join(", ")}`
  );
}

export const queryErrorText = (engineMessage: string, includeQueueMetrics: boolean) =>
  `The query could not be run: ${fence(
    limitTableList(engineMessage, agentQueryTables(includeQueueMetrics)),
    "query-error",
    1_000
  )}`;

export const unknownTableText = (table: string, includeQueueMetrics: boolean) => {
  const available = agentQueryTables(includeQueueMetrics)
    .map((t) => `${t.name} (${t.description ?? ""})`)
    .join(", ");
  return `Table ${echo(table, "table-name")} was not found. Use one of the available tables: ${available}`;
};
