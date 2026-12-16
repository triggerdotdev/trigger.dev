import { resourceCatalog, TaskManifest, TaskResource } from "@trigger.dev/core/v3";
import { StandardResourceCatalog } from "@trigger.dev/core/v3/workers";
import { afterEach, beforeEach, describe, expect, expectTypeOf, it } from "vitest";
import { sandboxes, type CommandContext, type Sandbox } from "./sandboxes.js";
import { task } from "./tasks.js";

describe("sandboxes.define", () => {
  beforeEach(() => {
    resourceCatalog.disable();
    resourceCatalog.setGlobalResourceCatalog(new StandardResourceCatalog());
    resourceCatalog.setCurrentFileContext("sandboxes.ts", "sandboxes.ts");
  });

  afterEach(() => {
    resourceCatalog.clearCurrentFileContext();
    resourceCatalog.disable();
  });

  function indexed(id: string) {
    return TaskResource.parse(TaskManifest.parse(resourceCatalog.getTaskManifest(id)));
  }

  it("registers a sandbox task that is never retried and can receive calls", () => {
    sandboxes.define({ id: "plain" });
    sandboxes.define({
      id: "configured",
      sandbox: { scopes: ["oidc"], network: { allow: ["github.com"] } },
    });

    // Without the run scopes of `basic` the sandbox cannot read its calls or suspend.
    for (const id of ["plain", "configured"]) {
      const task = indexed(id);
      expect(task.triggerSource).toBe("sandbox");
      expect(task.retry?.maxAttempts).toBe(1);
      expect(task.sandbox?.scopes?.some((scope) => scope.startsWith("write:runs:"))).toBe(true);
    }
    expect(indexed("configured").sandbox).toMatchObject({ network: { allow: ["github.com"] } });
    expect(indexed("configured").sandbox?.scopes).toContain("write:oidc");
  });

  it("only lets a sandbox be created or connected to, and a command without input be called bare", () => {
    const plain = task({ id: "plain-task", run: async () => "done" });
    const box = sandboxes.define({ id: "bare", commands: { pid: async () => 1 } });

    // @ts-expect-error an ordinary task never answers sandbox commands
    void (() => sandboxes.create(plain, undefined));
    // @ts-expect-error
    void (() => sandboxes.connect<typeof plain>("run_123"));
    // Never called: a real call would need an API client.
    const callBare = () => sandboxes.connect<typeof box>("run_123").call("pid");
    expectTypeOf(callBare).returns.resolves.toEqualTypeOf<number>();
  });

  it("refuses a custom command that would replace exec or file access", () => {
    for (const name of ["exec", "files.read", "files.write"]) {
      expect(() =>
        sandboxes.define({ id: `reserved-${name}`, commands: { [name]: async () => null } })
      ).toThrow(name);
    }
  });

  it("gives a command's context its type without an annotation", () => {
    const box = sandboxes.define({
      id: "contextual",
      commands: {
        go: async (input: { n: number }, { emit, signal }) => {
          expectTypeOf(signal).toEqualTypeOf<AbortSignal>();
          await emit({ step: input.n });
          return input.n;
        },
      },
    });

    const call = () => sandboxes.connect<typeof box>("run_123").call("go", { n: 1 });
    expectTypeOf(call).returns.resolves.toEqualTypeOf<number>();
    // Events are only typed when the command annotates CommandContext<Event>.
    type Options = NonNullable<
      Parameters<ReturnType<typeof sandboxes.connect<typeof box>>["call"]>[2]
    >;
    expectTypeOf<Options["onEvent"]>().toEqualTypeOf<((event: unknown) => void) | undefined>();
  });

  it("types the payload and the commands of a handle from the definition", () => {
    const devbox = sandboxes.define({
      id: "devbox",
      onBoot: async ({ payload }: { payload: { repo: string } }) => ({
        cwd: `/tmp/${payload.repo}`,
      }),
      commands: {
        count: async (input: { by: number }) => ({ total: input.by }),
        ticks: async (input: { n: number }, { emit }: CommandContext<{ tick: number }>) => {
          await emit({ tick: input.n });
        },
      },
    });

    const box = sandboxes.connect<typeof devbox>("run_123");
    expectTypeOf(box.call<"count">).returns.resolves.toEqualTypeOf<{ total: number }>();
    expectTypeOf(box.call<"count">)
      .parameter(1)
      .toEqualTypeOf<{ by: number }>();
    expectTypeOf(box.call<"ticks">)
      .parameter(2)
      .toMatchTypeOf<{ onEvent?: (event: { tick: number }) => void } | undefined>();
    // @ts-expect-error not a command of this sandbox
    void (() => box.call("missing", {}));
    // @ts-expect-error this command needs its input
    void (() => box.call("count"));

    expectTypeOf(sandboxes.create<typeof devbox>)
      .parameter(1)
      .toEqualTypeOf<{ repo: string }>();
    expectTypeOf(sandboxes.create<typeof devbox>).returns.resolves.toEqualTypeOf<
      Sandbox<{
        count: (input: { by: number }) => Promise<{ total: number }>;
        ticks: (input: { n: number }, ctx: CommandContext<{ tick: number }>) => Promise<void>;
      }>
    >();
  });
});
