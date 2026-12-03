import { describe, expect, it } from "vitest";
import { agentQueryTables, queryErrorText, unknownTableText } from "~/mcp/tools/format/queryTables";
import { querySchemas } from "~/v3/querySchemas";

const engineError = `Table "secrets" is not accessible. Available tables: ${querySchemas
  .map((s) => s.name)
  .join(", ")}`;

describe("MCP query tables", () => {
  it.each([false, true])(
    "query errors and get_query_schema refusals name the same tables (queue metrics %s)",
    (flag) => {
      const listable = agentQueryTables(flag).map((t) => t.name);
      const fromQuery = /Available tables: ([^\n<]*)/.exec(queryErrorText(engineError, flag))![1]!;
      const fromSchema = unknownTableText("nope", flag);

      expect(fromQuery.split(", ")).toEqual(listable);
      for (const schema of querySchemas) {
        expect(fromSchema.includes(`${schema.name} (`)).toBe(listable.includes(schema.name));
      }
    }
  );
});
