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
    result: (args: Record<string, unknown>) => Promise<any>;
    switchProfileDuringNextAuth: () => void;
    traceFetches: () => number;
  }) => Promise<void>,
  traceBody: unknown = trace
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
      return json(200, traceBody);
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

    const result = (args: Record<string, unknown>): Promise<any> =>
      (getRunDetailsTool.handler as any)(
        { runId: "run_1", projectRef: "proj_1", ...args },
        { ctx }
      );
    await test({
      call: async (args) => {
        const res = await result(args);
        expect(res.isError).toBeFalsy();
        return res.content[0].text as string;
      },
      result,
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
  const block = text.match(/^(`{3,})json\n(.*)\n\1$/m);
  if (!block) return undefined;
  const longestInside = Math.max(0, ...(block[2]!.match(/`+/g) ?? []).map((run) => run.length));
  expect(block[1]!.length).toBeGreaterThan(longestInside);
  return JSON.parse(block[2]!);
}

function traceLines(text: string): string[] {
  const range = text.match(/\b(\d+)-(\d+) of \d+\b.*\n/);
  if (!range) throw new Error("No trace line range in the response");
  const count = Number(range[2]) - Number(range[1]) + 1;
  const fenced = text
    .slice(range.index! + range[0].length)
    .match(
      /^<untrusted-data source="run-trace" boundary="(\w+)">([\s\S]*?)<\/untrusted-data boundary="\1">/
    );
  if (!fenced) throw new Error("No fenced trace in the response");
  const lines = fenced[2]!.split("\n");
  expect(lines).toHaveLength(count);
  return lines;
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
    { name: "", configPath: undefined },
    { name: " with a 2,000-character configPath", configPath: `/${"p".repeat(1_999)}` },
    { name: " with a 5,000-character configPath", configPath: `/${"p".repeat(4_999)}` },
  ])(
    "cuts a page at the size budget and continues from the next line$name",
    async ({ configPath }) => {
      const ids = Array.from({ length: 100 }, (_, i) => `s${i}`);
      const long = (id: string) => ({
        ...span(id),
        data: { ...span(id).data, message: "m".repeat(1_900) },
      });
      const body = {
        trace: { traceId: "trace_1", rootSpan: { ...long("root"), children: ids.map(long) } },
      };

      await withApi(
        ["prod"],
        async ({ call }) => {
          let page = await call({ environment: "prod", maxTraceLines: 1e6, configPath });
          const total = Number(page.match(/ of (\d+)\)/)![1]);
          const seen: string[] = [];
          let pages = 0;
          for (let args: Record<string, unknown> | undefined = {}; args && pages < 50; pages++) {
            if (pages > 0) page = await call(args);
            expect(page.length).toBeLessThanOrEqual(64_000);
            seen.push(...traceLines(page));
            args = nextPageArgs(page);
          }

          expect(pages).toBeGreaterThan(1);
          expect(seen).toHaveLength(total);
          expect(seen.flatMap((line) => line.match(/\[(\w+)\] m/)?.[1] ?? [])).toEqual([
            "root",
            ...ids,
          ]);
        },
        body
      );
    }
  );

  it.each([
    { cursor: "-5", refused: true },
    { cursor: "abc", refused: true },
    { cursor: "0", refused: false },
  ])("refuses cursor $cursor: $refused", async ({ cursor, refused }) => {
    await withApi(["dev"], async ({ result }) => {
      const res = await result({ environment: "dev", cursor });

      expect(Boolean(res.isError)).toBe(refused);
      expect(res.content[0].text).toMatch(
        refused
          ? /^The cursor is not valid for run run_1\. Call get_run_details without a cursor to start from the first page\.$/
          : /lines 1-\d+ of \d+/
      );
    });
  });

  it("returns the rest of a trace in one page when it fits only without the hint", async () => {
    const ids = Array.from({ length: 60 }, (_, i) => `s${i}`);
    const withMessages = (length: (i: number) => number) => ({
      trace: {
        traceId: "trace_1",
        rootSpan: {
          ...span("root"),
          children: ids.map((id, i) => ({
            ...span(id),
            data: { ...span(id).data, message: "m".repeat(length(i)) },
          })),
        },
      },
    });
    const chars = (lines: string[]) => lines.reduce((sum, line) => sum + line.length + 1, 0);
    const target = 62_500;

    let measured = 0;
    await withApi(
      ["prod"],
      async ({ call }) => {
        const page = await call({ environment: "prod", maxTraceLines: 1e6 });
        expect(nextPageArgs(page)).toBeUndefined();
        measured = chars(traceLines(page).slice(1));
      },
      withMessages(() => 500)
    );

    const extra = target - measured;
    await withApi(
      ["prod"],
      async ({ call }) => {
        const page = await call({
          environment: "prod",
          maxTraceLines: 1e6,
          cursor: "1",
          configPath: `/${"p".repeat(1_999)}`,
        });

        expect(nextPageArgs(page)).toBeUndefined();
        expect(page).not.toContain("More trace available");
        expect(page.length).toBeLessThanOrEqual(64_000);
        expect(chars(traceLines(page))).toBe(target);
      },
      withMessages((i) => 500 + Math.min(1_400, Math.max(0, extra - 1_400 * i)))
    );
  });

  it.each([
    { configPath: "/work/client`demo/trigger.config.ts" },
    { configPath: "/work/client```demo/trigger.config.ts" },
  ])(
    "repeats the arguments with configPath $configPath in a JSON block",
    async ({ configPath }) => {
      await withApi(["prod"], async ({ call }) => {
        const page = await call({ environment: "prod", maxTraceLines: 1, configPath });

        expect(nextPageArgs(page)).toEqual({
          runId: "run_1",
          cursor: "1",
          projectRef: "proj_1",
          configPath,
          environment: "prod",
          maxTraceLines: 1,
        });
      });
    }
  );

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
