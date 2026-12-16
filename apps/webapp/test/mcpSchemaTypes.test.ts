import { describe, expect, it, vi } from "vitest";
import { mcpTools } from "~/mcp/registry.server";
import { toolArgumentsSchema } from "~/mcp/toolArguments.server";

// The tool modules import env.server at load; nothing here connects.
vi.hoisted(() => {
  process.env.DATABASE_URL ??= "postgresql://u:p@localhost:5432/db";
  process.env.DIRECT_URL ??= "postgresql://u:p@localhost:5432/db";
  process.env.MAGIC_LINK_SECRET ??= "test-magic-link-secret";
  process.env.ENCRYPTION_KEY ??= "0123456789abcdef0123456789abcdef";
  process.env.DEPLOY_REGISTRY_HOST ??= "localhost";
  process.env.V4_DEPLOY_REGISTRY_HOST ??= "localhost";
  process.env.CLICKHOUSE_URL ??= "http://localhost:8123";
});

type JsonSchema = {
  type?: unknown;
  $ref?: string;
  properties?: Record<string, JsonSchema>;
  items?: JsonSchema | JsonSchema[];
  prefixItems?: JsonSchema[];
  additionalProperties?: JsonSchema | boolean;
  anyOf?: JsonSchema[];
  oneOf?: JsonSchema[];
  allOf?: JsonSchema[];
};

// The same conversion the MCP SDK runs for tools/list.
const servedInputSchema = (shape: Parameters<typeof toolArgumentsSchema>[0]) =>
  toolArgumentsSchema(shape)["~standard"].jsonSchema.input({
    target: "draft-2020-12",
  }) as JsonSchema;

// Paths to every named field, array item or union branch with neither a type nor typed branches.
// Record values (additionalProperties) are skipped: the record itself is typed as an object.
// A $ref is skipped here because the $defs are walked on their own.
function untyped(schema: JsonSchema, path: string): string[] {
  if (schema.$ref) return [];
  const branches = schema.anyOf ?? schema.oneOf ?? schema.allOf ?? [];
  const items = Array.isArray(schema.items) ? schema.items : schema.items ? [schema.items] : [];
  const own = schema.type === undefined && branches.length === 0 ? [path] : [];
  return [
    ...own,
    ...Object.entries(schema.properties ?? {}).flatMap(([k, v]) => untyped(v, `${path}.${k}`)),
    ...[...items, ...(schema.prefixItems ?? [])].flatMap((v) => untyped(v, `${path}[]`)),
    ...branches.flatMap((v, i) => untyped(v, `${path}|${i}`)),
  ];
}

describe("MCP tool input schemas", () => {
  it.each(mcpTools.map((tool) => [tool.name, tool] as const))(
    "%s gives every input field a JSON Schema type",
    (name, tool) => {
      const schema = servedInputSchema(tool.inputSchema) as JsonSchema & {
        $defs?: Record<string, JsonSchema>;
      };
      expect([
        ...untyped(schema, name),
        ...Object.entries(schema.$defs ?? {}).flatMap(([k, v]) => untyped(v, `$defs.${k}`)),
      ]).toEqual([]);
    }
  );
});
