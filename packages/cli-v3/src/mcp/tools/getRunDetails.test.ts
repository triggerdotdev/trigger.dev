import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { McpContext } from "../context.js";
import { getRunDetailsTool } from "./runs.js";

const now = new Date().toISOString();
const run = {
  id: "run_1",
  status: "COMPLETED",
  taskIdentifier: "my-task",
  isQueued: false,
  isExecuting: false,
  isWaiting: false,
  isCompleted: true,
  isSuccess: true,
  isFailed: false,
  isCancelled: false,
  isTest: false,
  createdAt: now,
  updatedAt: now,
  tags: [],
  costInCents: 0,
  baseCostInCents: 0,
  durationMs: 0,
  depth: 0,
  triggerFunction: "trigger",
  relatedRuns: {},
};
const span = (id: string, children: unknown[] = []) => ({
  id,
  runId: "run_1",
  data: {
    message: id,
    startTime: now,
    duration: 0,
    isError: false,
    isPartial: false,
    isCancelled: false,
    level: "TRACE",
  },
  children,
});
const trace = { trace: { traceId: "trace_1", rootSpan: span("root", [span("child")]) } };

let previousToken: string | undefined;
let previousApiUrl: string | undefined;

beforeAll(() => {
  previousToken = process.env.TRIGGER_ACCESS_TOKEN;
  previousApiUrl = process.env.TRIGGER_API_URL;
  process.env.TRIGGER_ACCESS_TOKEN = "tr_pat_test";
  delete process.env.TRIGGER_API_URL;
});

afterAll(() => {
  if (previousToken === undefined) delete process.env.TRIGGER_ACCESS_TOKEN;
  else process.env.TRIGGER_ACCESS_TOKEN = previousToken;
  if (previousApiUrl !== undefined) process.env.TRIGGER_API_URL = previousApiUrl;
});

// A local API that issues one JWT per environment and serves the run only in `runEnvironments`.
async function withApi(
  runEnvironments: string[],
  test: (api: {
    call: (args: Record<string, unknown>) => Promise<string>;
    switchProfileDuringNextAuth: () => void;
    traceFetches: () => number;
  }) => Promise<void>
) {
  let fetches = 0;
  let switchPending = false;
  let ctx: McpContext;

  const server = createServer((req, res) => {
    const url = req.url!;
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };

    if (url.startsWith("/api/v2/whoami")) {
      return json(200, { userId: "user_1", email: "a@example.com", dashboardUrl: "http://dash" });
    }
    const jwt = url.match(/^\/api\/v1\/projects\/[^/]+\/([^/]+)\/jwt$/);
    if (jwt) {
      if (switchPending) {
        switchPending = false;
        ctx.switchProfile("other");
      }
      return json(200, { token: `jwt_${jwt[1]}` });
    }

    const environment = req.headers.authorization?.replace("Bearer jwt_", "") ?? "";
    if (!runEnvironments.includes(environment)) return json(404, { error: "Run not found" });
    if (url === "/api/v1/runs/run_1/trace") {
      fetches++;
      return json(200, trace);
    }
    return json(200, run);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

  try {
    const { port } = server.address() as AddressInfo;
    ctx = new McpContext(new McpServer({ name: "test", version: "0.0.0" }), {
      skipTelemetry: true,
      apiUrl: `http://127.0.0.1:${port}`,
    });
    await ctx.loadProjectProfile();

    await test({
      call: async (args) => {
        const res: any = await (getRunDetailsTool.handler as any)(
          { runId: "run_1", projectRef: "proj_1", ...args },
          { ctx }
        );
        expect(res.isError).toBeFalsy();
        return res.content[0].text as string;
      },
      switchProfileDuringNextAuth: () => {
        switchPending = true;
      },
      traceFetches: () => fetches,
    });
  } finally {
    server.close();
  }
}

function nextPageArgs(text: string): Record<string, unknown> | undefined {
  for (const [, json] of text.matchAll(/(\{"[^\n]*?\})/g)) {
    try {
      const args = JSON.parse(json!);
      if (args.cursor) return args;
    } catch {}
  }
  return undefined;
}

function traceLines(text: string): string[] {
  const range = text.match(/\b(\d+)-(\d+) of \d+\b.*\n/);
  if (!range) throw new Error("No trace line range in the response");
  const count = Number(range[2]) - Number(range[1]) + 1;
  return text
    .slice(range.index! + range[0].length)
    .split("\n")
    .slice(0, count);
}

describe("get_run_details", () => {
  it.each([
    { name: "a partial last page", pageSize: (total: number) => total - 1, continuation: 1 },
    { name: "an exactly full last page", pageSize: () => 1, continuation: 1 },
    { name: "several lines on a continuation page", pageSize: () => 2, continuation: 2 },
  ])("pages through a prod trace with $name", async ({ pageSize, continuation }) => {
    await withApi(["prod"], async ({ call }) => {
      const full = traceLines(await call({ environment: "prod", maxTraceLines: 10_000 }));
      expect(full.length).toBeGreaterThanOrEqual(3);
      const size = pageSize(full.length);

      let page = await call({ environment: "prod", maxTraceLines: size });
      const paged = traceLines(page);
      let pages = 1;
      let args = nextPageArgs(page);
      let longestContinuation = 0;
      while (args && pages <= full.length) {
        page = await call(args);
        const lines = traceLines(page);
        paged.push(...lines);
        longestContinuation = Math.max(longestContinuation, lines.length);
        pages++;
        args = nextPageArgs(page);
      }

      expect(longestContinuation).toBeGreaterThanOrEqual(continuation);
      expect(args).toBeUndefined();
      expect(pages).toBe(Math.ceil(full.length / size));
      expect(paged).toEqual(full);
    });
  });

  it.each([
    { name: "the same scope", environment: "dev", expected: 1 },
    { name: "another environment", environment: "prod", expected: 2 },
  ])("serves the cached trace only within $name", async ({ environment, expected }) => {
    await withApi(["dev", "prod"], async ({ call, traceFetches }) => {
      await call({ environment: "dev" });
      await call({ environment, cursor: "1" });

      expect(traceFetches()).toBe(expected);
    });
  });

  it.each([
    { name: "a fetch that outlived it", populateFirst: false, expected: 2 },
    { name: "a cache filled before it", populateFirst: true, expected: 3 },
  ])(
    "does not let $name serve a trace after a profile switch",
    async ({ populateFirst, expected }) => {
      await withApi(["dev"], async ({ call, switchProfileDuringNextAuth, traceFetches }) => {
        if (populateFirst) await call({ environment: "dev" });
        switchProfileDuringNextAuth();
        await call({ environment: "dev", cursor: "1" });
        await call({ environment: "dev", cursor: "1" });

        expect(traceFetches()).toBe(expected);
      });
    }
  );
});
