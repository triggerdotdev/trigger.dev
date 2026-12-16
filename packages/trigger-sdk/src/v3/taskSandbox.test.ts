import { resourceCatalog, TaskManifest, TaskResource } from "@trigger.dev/core/v3";
import { StandardResourceCatalog } from "@trigger.dev/core/v3/workers";
import { afterEach, beforeEach, describe, expect, expectTypeOf, it } from "vitest";
import { z } from "zod/v4";
import { machine, schedules, schemaTask, task } from "./preview.js";
import type { Task } from "./shared.js";
import { task as stableTask } from "./tasks.js";

function indexedTask(id: string) {
  return TaskResource.parse(TaskManifest.parse(resourceCatalog.getTaskManifest(id)));
}

describe("task sandbox registration", () => {
  beforeEach(() => {
    resourceCatalog.disable();
    resourceCatalog.setGlobalResourceCatalog(new StandardResourceCatalog());
    resourceCatalog.setCurrentFileContext("tasks.ts", "tasks.ts");
  });

  afterEach(() => {
    resourceCatalog.clearCurrentFileContext();
    resourceCatalog.disable();
  });

  it("indexes the default sandbox without additional grants, and leaves ordinary tasks unchanged", () => {
    const run = async () => undefined;

    for (const [id, sandbox] of Object.entries({
      enabled: true,
      empty: {},
      noScopes: { scopes: [] },
    })) {
      task({ id, run, sandbox });
      const indexed = indexedTask(id);
      expect(indexed).toMatchObject({ triggerSource: "sandbox", sandbox: { scopes: [] } });
      expect(indexed.sandbox?.envVars).toBeUndefined();
    }

    task({ id: "default", run });
    task({ id: "disabled", run, sandbox: false });
    expect(() => task({ id: "invalid", run, sandbox: null as never })).toThrow();
    for (const id of ["default", "disabled"]) {
      expect(indexedTask(id).sandbox).toBeUndefined();
      expect(indexedTask(id).triggerSource).toBeUndefined();
    }
  });

  it("indexes expanded presets and explicit scope templates for schema tasks", () => {
    const schema = z.object({ value: z.string() });
    schemaTask({
      id: "schema",
      schema,
      sandbox: { scopes: "basic" },
      run: async (payload) => payload.value,
    });
    schemaTask({
      id: "tool",
      schema,
      sandbox: { envVars: "all", scopes: ["basic", "oidc", "read:tasks:allowed"] },
      run: async (payload) => payload.value,
    });

    const basic = [
      "read:runs:$run",
      "write:runs:$run",
      "create:waitpoints:$run",
      "read:sessions:$session:in",
      "write:sessions:$session:out",
      "read:sessions:$session:out",
      "read:sessionSnapshots:$session",
      "write:sessionSnapshots:$session",
      "read:sessionPins:$session",
      "write:sessionHandoffs:$session",
    ];
    expect(indexedTask("schema").sandbox?.scopes).toEqual(basic);
    expect(indexedTask("tool").sandbox).toMatchObject({
      envVars: "all",
      scopes: [...basic, "write:oidc", "read:tasks:allowed"],
    });
  });

  it("indexes a sandbox config declared as const", () => {
    const sandbox = {
      scopes: ["oidc"],
      envVars: ["API_KEY"],
      network: { allow: ["api.example.com"] },
    } as const;
    stableTask({ id: "readonly", sandbox, run: async () => undefined });

    expect(indexedTask("readonly").sandbox).toMatchObject({
      scopes: ["write:oidc"],
      envVars: ["API_KEY"],
      network: { allow: ["api.example.com"] },
    });
  });

  it("preserves the original trigger source when indexing declarative schedules", () => {
    schedules.task({
      id: "scheduled",
      cron: "0 * * * *",
      sandbox: { envVars: ["API_KEY"] },
      run: async () => undefined,
    });

    expect(indexedTask("scheduled")).toMatchObject({
      triggerSource: "sandbox",
      sandbox: { triggerSource: "schedule", envVars: ["API_KEY"] },
      schedule: { cron: "0 * * * *" },
    });
  });

  // Catches: the root `task()` losing `sandbox` or a named machine, or the `/preview` aliases
  // drifting from it.
  it("accepts sandbox and a named machine from the root task()", () => {
    const box = machine({ id: "box", preset: "medium-1x" });
    const root = stableTask({
      id: "root-machine",
      machine: box,
      sandbox: true,
      run: async (payload: { value: string }) => payload.value,
    });
    expectTypeOf(root).toEqualTypeOf<Task<"root-machine", { value: string }, string>>();
    expect(indexedTask("root-machine")).toMatchObject({
      triggerSource: "sandbox",
      machine: { preset: "medium-1x", name: "box" },
    });
    expect(task).toBe(stableTask);
  });
});
