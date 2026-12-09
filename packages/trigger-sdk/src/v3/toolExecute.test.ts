import { createServer, type Server } from "node:http";
import { apiClientManager, resourceCatalog, SubtaskUnwrapError } from "@trigger.dev/core/v3";
import { runInMockTaskContext } from "@trigger.dev/core/v3/test";
import { tool } from "ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod/v4";
import { ai, chat } from "./ai.js";
import { configure } from "./auth.js";
import { schemaTask } from "./tasks.js";

const secretLocal = chat.local<{ secret: string }>({ id: "toolExecuteTestSecret" });

const sandboxSnippet = schemaTask({
  id: "sandbox-snippet",
  schema: z.object({ code: z.string() }),
  sandbox: true,
  run: async () => ({ stdout: "" }),
});

const scopedSandboxSnippet = schemaTask({
  id: "scoped-sandbox-snippet",
  schema: z.object({ code: z.string() }),
  sandbox: { scopes: "basic" },
  run: async () => ({ stdout: "" }),
});

const ordinaryTask = schemaTask({
  id: "ordinary-snippet",
  schema: z.object({ code: z.string() }),
  run: async () => ({ stdout: "" }),
});

describe("ai.toolExecute", () => {
  let server: Server;
  let triggerRequests: Array<{ taskId: string; runId: string; body: any }>;
  let cancels: string[];
  let runFields: Record<string, unknown>;

  beforeEach(async () => {
    triggerRequests = [];
    cancels = [];
    runFields = { status: "EXECUTING" };
    let nextRunId = 0;

    server = createServer(async (request, response) => {
      const url = new URL(request.url ?? "/", "http://localhost");
      let body = "";
      for await (const chunk of request) body += chunk;

      const triggerMatch = url.pathname.match(/^\/api\/v1\/tasks\/([^/]+)\/trigger$/);
      if (triggerMatch) {
        const runId = `run_child_${++nextRunId}`;
        triggerRequests.push({ taskId: triggerMatch[1]!, runId, body: JSON.parse(body) });
        response.writeHead(200, { "content-type": "application/json" });
        return response.end(JSON.stringify({ id: runId }));
      }
      if (url.pathname === "/api/v1/auth/public-tokens") {
        response.writeHead(200, { "content-type": "application/json" });
        return response.end(JSON.stringify({ token: "pat_test" }));
      }
      const cancelMatch = url.pathname.match(/^\/api\/v2\/runs\/([^/]+)\/cancel$/);
      if (cancelMatch) {
        cancels.push(cancelMatch[1]!);
        response.writeHead(200, { "content-type": "application/json" });
        return response.end(JSON.stringify({ id: cancelMatch[1]! }));
      }
      const realtimeMatch = url.pathname.match(/^\/realtime\/v1\/runs\/([^/]+)$/);
      if (realtimeMatch) {
        const runId = realtimeMatch[1]!;
        const triggered = triggerRequests.find((r) => r.runId === runId);
        const now = new Date().toISOString().slice(0, -1);
        const run = {
          id: runId,
          friendlyId: runId,
          taskIdentifier: triggered?.taskId ?? "sandbox-snippet",
          createdAt: now,
          updatedAt: now,
          ...runFields,
        };
        response.writeHead(200, {
          "content-type": "application/json",
          "electric-offset": "0_1",
          "electric-handle": "h",
          "electric-schema": "{}",
          "electric-cursor": "1",
          "electric-up-to-date": "true",
        });
        return response.end(
          JSON.stringify([
            { key: runId, headers: { operation: "insert" }, value: run },
            { headers: { control: "up-to-date" } },
          ])
        );
      }
      return response.writeHead(404).end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected a TCP address");

    configure({ baseURL: `http://127.0.0.1:${address.port}`, accessToken: "tr_dev_test" });
  });

  afterEach(async () => {
    apiClientManager.disable();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("omits metadata, chat.local, and tool context when executing a sandbox task", async () => {
    runFields = {
      status: "COMPLETED_SUCCESSFULLY",
      output: JSON.stringify({ stdout: "hi" }),
      outputType: "application/json",
    };
    // Verify detection does not depend on the worker resource catalog.
    resourceCatalog.disable();

    await runInMockTaskContext(async () => {
      secretLocal.init({ secret: "private-local" });

      for (const taskDef of [sandboxSnippet, scopedSandboxSnippet]) {
        triggerRequests = [];
        const runCode = tool({
          inputSchema: taskDef.schema!,
          execute: ai.toolExecute(taskDef),
        });

        const output = await runCode.execute!({ code: "console.log('hi')" }, {
          toolCallId: "call_1",
          abortSignal: new AbortController().signal,
          messages: [{ role: "user", content: "private message history" }],
          context: { userId: "private-ctx" },
          experimental_context: { userId: "private-ctx" },
        } as never);

        expect(output).toEqual({ stdout: "hi" });
        expect(triggerRequests).toHaveLength(1);
        expect(JSON.parse(triggerRequests[0]!.body.payload).json).toEqual({
          code: "console.log('hi')",
        });
        expect(triggerRequests[0]!.body.options.tags).toEqual(["toolCallId:call_1"]);
        expect(triggerRequests[0]!.body.options.metadata).toBeUndefined();
        expect(JSON.stringify(triggerRequests[0]!.body)).not.toContain("private");
      }
    });
  });

  it("still forwards chat.local and tool context metadata for non-sandbox tasks", async () => {
    runFields = {
      status: "COMPLETED_SUCCESSFULLY",
      output: JSON.stringify({ stdout: "ok" }),
      outputType: "application/json",
    };

    await runInMockTaskContext(async () => {
      secretLocal.init({ secret: "private-local" });

      const output = await ai.toolExecute(ordinaryTask)({ code: "1" }, {
        toolCallId: "call_ordinary",
        abortSignal: new AbortController().signal,
        context: { userId: "user_123" },
      } as never);

      expect(output).toEqual({ stdout: "ok" });
      expect(triggerRequests).toHaveLength(1);
      expect(triggerRequests[0]!.body.options.metadata).toBeDefined();
      expect(JSON.stringify(triggerRequests[0]!.body.options.metadata)).toContain("private-local");
      expect(JSON.stringify(triggerRequests[0]!.body.options.metadata)).toContain("user_123");
    });
  });

  it("exposes ai.toolCallId() from run tags inside a sandbox run without chat context or locals", async () => {
    runFields = {
      status: "COMPLETED_SUCCESSFULLY",
      output: JSON.stringify({ stdout: "hi" }),
      outputType: "application/json",
    };

    await runInMockTaskContext(async () => {
      secretLocal.init({ secret: "private-local" });
      await ai.toolExecute(sandboxSnippet)({ code: "1" }, {
        toolCallId: "call_sandbox_42",
        abortSignal: new AbortController().signal,
      } as never);
    });

    const childTags = triggerRequests[0]!.body.options.tags as string[];
    await runInMockTaskContext(
      async () => {
        expect(ai.toolCallId()).toBe("call_sandbox_42");
        expect(ai.chatContext()).toBeUndefined();
        expect(() => ai.chatContextOrThrow()).toThrow();
        expect(() => secretLocal.get()).toThrow();
      },
      { ctx: { run: { tags: childTags } } }
    );
  });

  it("throws SubtaskUnwrapError when the child run fails", async () => {
    runFields = {
      status: "COMPLETED_WITH_ERRORS",
      error: { type: "BUILT_IN_ERROR", name: "Error", message: "boom", stackTrace: "" },
    };

    await runInMockTaskContext(async () => {
      const result = ai.toolExecute(sandboxSnippet)({ code: "throw" }, {} as never);

      await expect(result).rejects.toBeInstanceOf(SubtaskUnwrapError);
      await expect(result).rejects.toThrow(/boom/);
    });
  });

  it("does not start a run when the tool call is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();

    await runInMockTaskContext(async () => {
      await expect(
        ai.toolExecute(sandboxSnippet)({ code: "1" }, { abortSignal: controller.signal } as never)
      ).rejects.toThrow();
      expect(triggerRequests).toHaveLength(0);
    });
  });

  it("cancels the child run when the tool call is aborted", async () => {
    const controller = new AbortController();

    await runInMockTaskContext(async () => {
      const result = ai.toolExecute(sandboxSnippet)({ code: "while (true) {}" }, {
        toolCallId: "call_2",
        abortSignal: controller.signal,
      } as never);

      await expect.poll(() => triggerRequests.length).toBe(1);
      controller.abort();

      await expect(result).rejects.toThrow();
      await expect.poll(() => cancels).toEqual(["run_child_1"]);
    });
  });
});
