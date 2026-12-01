import { describe, expect, it, vi } from "vitest";

// The tool modules import env.server at load; nothing here connects.
vi.hoisted(() => {
  process.env.DATABASE_URL ??= "postgresql://u:p@localhost:5432/db";
  process.env.DIRECT_URL ??= "postgresql://u:p@localhost:5432/db";
  process.env.MAGIC_LINK_SECRET ??= "test-magic-link-secret";
  process.env.ENCRYPTION_KEY ??= "0123456789abcdef0123456789abcdef";
  process.env.DEPLOY_REGISTRY_HOST ??= "localhost";
  process.env.CLICKHOUSE_URL ??= "http://localhost:8123";
});

import { mcpTools } from "~/mcp/registry.server";

// Tools the gate cannot tie to an organization, so its MCP access check does not run on its own.
// Each one says why that is safe.
const SUBJECTLESS: Record<string, string> = {
  search_docs: "public documentation; reads no organization data",
  submit_feedback:
    "only logs a report; resolves the optional project id for the event through membership",
  list_orgs: "leaves out organizations whose MCP access settings refuse the caller",
  list_projects: "leaves out organizations whose MCP access settings refuse the caller",
  create_project_in_org: "organizationOf: the gate checks the target organization first",
};

describe("MCP tools without an organization subject", () => {
  it("are exactly the reviewed ones", () => {
    const subjectless = mcpTools.filter(
      (tool) => !tool.auth || "public" in tool.auth || "user" in tool.auth
    );

    expect(subjectless.map((tool) => tool.name).sort()).toEqual(Object.keys(SUBJECTLESS).sort());
    const create = subjectless.find((tool) => tool.name === "create_project_in_org");
    expect(create?.auth && "user" in create.auth && typeof create.auth.organizationOf).toBe(
      "function"
    );
  });
});
