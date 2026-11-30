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

import { orgCanSkipConfirmation } from "~/mcp/gate/approval.server";
import { mcpWriteToolCatalogue } from "~/mcp/policy/catalogue.server";
import { mcpTools } from "~/mcp/registry.server";

describe("mcpWriteToolCatalogue", () => {
  const catalogue = mcpWriteToolCatalogue();

  it("lists every write tool once with the registry's class, and nothing else", () => {
    const writes = mcpTools.filter(
      (t) => t.approval === "required" || t.approval === "configurable"
    );
    expect(catalogue.map((e) => e.name).sort()).toEqual(writes.map((t) => t.name).sort());
    for (const tool of writes) {
      expect(catalogue.find((e) => e.name === tool.name)?.approval).toBe(tool.approval);
    }
  });

  it("makes only configurable tools with an organization subject org-configurable", () => {
    expect(catalogue.find((e) => e.name === "create_project_in_org")?.orgConfigurable).toBe(false);
    expect(catalogue.filter((e) => e.approval === "required" && e.orgConfigurable)).toEqual([]);
    expect(catalogue.find((e) => e.name === "cancel_run")?.orgConfigurable).toBe(true);
  });

  it("offers exactly the tools the gate can skip", () => {
    const offered = catalogue.filter((e) => e.orgConfigurable).map((e) => e.name);
    const skippable = mcpTools
      .filter((t) => t.auth && orgCanSkipConfirmation(t.auth))
      .map((t) => t.name);
    expect(offered.sort()).toEqual(skippable.sort());
  });
});
