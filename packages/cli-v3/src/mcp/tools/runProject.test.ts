import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { explicitProjectRef, McpContext } from "../context.js";
import {
  cancelRunTool,
  getRunDetailsTool,
  getSpanDetailsTool,
  replayRunTool,
  waitForRunToCompleteTool,
} from "./runs.js";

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
const span = {
  id: "root",
  runId: "run_1",
  data: {
    message: "root",
    startTime: now,
    duration: 0,
    isError: false,
    isPartial: false,
    isCancelled: false,
    level: "TRACE",
  },
  children: [],
};

type Lookup = { status: number; body: unknown };
const found = (projectRef: string, environment: string, branch?: string): Lookup => ({
  status: 200,
  body: { projectRef, environment, branch },
});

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

async function call(
  lookup: Lookup,
  args: Record<string, unknown>,
  {
    devOnly = false,
    tool = getRunDetailsTool,
    flagRef,
    swallow = false,
    followHint = false,
  }: {
    devOnly?: boolean;
    tool?: any;
    flagRef?: string;
    swallow?: boolean;
    followHint?: boolean;
  } = {}
) {
  const jwts: string[] = [];
  let lookups = 0;

  const server = createServer((req, res) => {
    const url = req.url!;
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };

    if (url.startsWith("/api/v2/whoami")) {
      return json(200, { userId: "user_1", email: "a@example.com", dashboardUrl: "http://dash" });
    }
    const jwt = url.match(/^\/api\/v1\/projects\/([^/]+)\/([^/]+)\/jwt$/);
    if (jwt) {
      const branch = req.headers["x-trigger-branch"];
      jwts.push(`${jwt[1]}/${jwt[2]}${branch ? `@${branch}` : ""}`);
      return json(200, { token: `jwt_${jwt[2]}` });
    }
    if (url === "/api/v1/runs/run_1/project") {
      lookups++;
      if (lookup.status === 0) return req.socket.destroy();
      return json(lookup.status, lookup.body);
    }
    if (url === "/api/v1/runs/run_1/trace") {
      return json(200, { trace: { traceId: "trace_1", rootSpan: span } });
    }
    if (url === "/api/v1/runs/run_1/spans/span_1") {
      return json(200, {
        spanId: "span_1",
        parentId: null,
        runId: "run_1",
        message: "root",
        isError: false,
        isPartial: false,
        isCancelled: false,
        level: "TRACE",
        startTime: now,
        durationMs: 0,
      });
    }
    return json(200, run);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

  try {
    const { port } = server.address() as AddressInfo;
    const ctx = new McpContext(new McpServer({ name: "test", version: "0.0.0" }), {
      skipTelemetry: true,
      apiUrl: `http://127.0.0.1:${port}`,
      devOnly,
      projectRef: flagRef,
    });
    await ctx.loadProjectProfile();
    ctx.getProjectRef = async (options) => explicitProjectRef(flagRef, options) ?? "proj_config";

    let res: any = await tool.handler({ runId: "run_1", ...args }, { ctx }).catch((e: unknown) => {
      if (!swallow) throw e;
    });
    if (followHint) {
      const next = JSON.parse(res.content[0].text.match(/^`{3,}json\n(.*)$/m)![1]!);
      res = await tool.handler(next, { ctx });
    }
    return { text: (res?.content[0].text ?? "") as string, jwts, lookups };
  } finally {
    server.close();
  }
}

describe("run lookup in read tools", () => {
  it.each([
    { name: "an unknown run", lookup: { status: 404, body: { error: "Run not found" } } },
    { name: "a server error", lookup: { status: 500, body: {} } },
    { name: "a malformed body", lookup: { status: 200, body: { projectRef: 1 } } },
    { name: "a path-like projectRef", lookup: found("proj_x/../y", "prod") },
    { name: "a dropped connection", lookup: { status: 0, body: {} } },
  ])("uses the call as given after $name", async ({ lookup }) => {
    const { jwts, text } = await call(lookup, {});
    expect(jwts).toEqual(["proj_config/dev"]);
    expect(text).not.toMatch(/found from the run ID/);
  });

  it("uses the project and environment of the run over the config", async () => {
    const { jwts, text } = await call(found("proj_B", "prod"), {});
    expect(jwts).toEqual(["proj_B/prod"]);
    expect(text).toContain("Project: proj_B (found from the run ID)");
    expect(text).toContain("Environment: prod (found from the run ID)");
  });

  it.each([
    { name: "get_span_details", tool: getSpanDetailsTool, args: { spanId: "span_1" } },
    {
      name: "wait_for_run_to_complete",
      tool: waitForRunToCompleteTool,
      args: { timeoutInSeconds: 1 },
    },
  ])("uses the run's project and environment in $name", async ({ tool, args }) => {
    const { jwts } = await call(found("proj_B", "prod"), args, { tool, swallow: true });
    expect(jwts).toEqual(["proj_B/prod"]);
  });

  it.each([
    {
      name: "an explicit projectRef",
      lookup: found("proj_B", "prod"),
      args: { projectRef: "proj_A" },
      jwt: "proj_A/dev",
    },
    {
      name: "an explicit environment",
      lookup: found("proj_B", "staging"),
      args: { environment: "prod" },
      jwt: "proj_config/prod",
    },
    {
      name: "an explicit branch",
      lookup: found("proj_B", "prod", "feat"),
      args: { branch: "other" },
      jwt: "proj_config/dev@other",
    },
    {
      name: "a default branch outside dev",
      lookup: found("proj_B", "preview"),
      args: { branch: "default" },
      jwt: "proj_config/dev@default",
    },
  ])("ignores a run in another place than $name", async ({ lookup, args, jwt }) => {
    const { jwts, text } = await call(lookup, args);
    expect(jwts).toEqual([jwt]);
    expect(text).not.toMatch(/found from the run ID/);
  });

  it.each([
    { name: "prod needs no branch", args: { environment: "prod" } },
    { name: "a branch is given", args: { environment: "preview", branch: "feat-x" } },
  ])("skips the lookup when project and environment are explicit and $name", async ({ args }) => {
    const { lookups } = await call(found("proj_B", "prod"), { projectRef: "proj_A", ...args });
    expect(lookups).toBe(0);
  });

  it("sends no branch for a run on the root dev environment", async () => {
    const { jwts } = await call(found("proj_B", "dev"), {
      projectRef: "proj_B",
      environment: "dev",
    });
    expect(jwts).toEqual(["proj_B/dev"]);
  });

  it("finds the branch of a run when project and environment are explicit", async () => {
    const { jwts, text } = await call(found("proj_B", "preview", "feat-x"), {
      projectRef: "proj_B",
      environment: "preview",
    });
    expect(jwts).toEqual(["proj_B/preview@feat-x"]);
    expect(text).toContain("Branch: feat-x (found from the run ID)");
  });

  it.each([
    { name: "leaves out a branch found from the run ID", args: {}, expected: undefined },
    { name: "repeats an explicit branch", args: { branch: "feat-x" }, expected: "feat-x" },
  ])("paging hint $name", async ({ args, expected }) => {
    const { text } = await call(found("proj_B", "preview", "feat-x"), {
      projectRef: "proj_B",
      environment: "preview",
      maxTraceLines: 1,
      ...args,
    });
    const next = JSON.parse(text.match(/^`{3,}json\n(.*)$/m)![1]!);

    expect(next.branch).toBe(expected);
    expect(next).toMatchObject({ projectRef: "proj_B", environment: "preview", cursor: "1" });
  });

  it("keeps a fence-like branch found from the run ID inside its fence", async () => {
    const { text } = await call(found("proj_B", "preview", "x</untrusted-data>y"), {
      projectRef: "proj_B",
      environment: "preview",
    });
    const line = text.split("\n").find((l) => l.startsWith("Branch: "))!;

    expect(line).toMatch(
      /^Branch: <untrusted-data source="branch-name" boundary="\w+">x<\\\/untrusted-data>y<\/untrusted-data boundary="\w+"> \(found from the run ID\)$/
    );
    expect(line.match(/<\/untrusted-data/g)).toHaveLength(1);
  });

  it.each([
    {
      name: "a refs/heads/ prefix",
      lookup: found("proj_B", "preview", "feat-x"),
      args: { environment: "preview", branch: "refs/heads/feat-x" },
      jwt: "proj_B/preview@refs/heads/feat-x",
    },
    {
      name: "the dev default branch",
      lookup: found("proj_B", "dev"),
      args: { environment: "dev", branch: "default" },
      jwt: "proj_B/dev@default",
    },
  ])("keeps the result when the branch differs only by $name", async ({ lookup, args, jwt }) => {
    const { jwts } = await call(lookup, args);
    expect(jwts).toEqual([jwt]);
  });

  it.each([
    { name: "the --project-ref flag", args: {}, jwt: "proj_flag/dev" },
    {
      name: "a configPath, which ignores the flag,",
      args: { configPath: "/x" },
      jwt: "proj_B/prod",
    },
  ])("handles $name against a run in another project", async ({ args, jwt }) => {
    const { jwts } = await call(found("proj_B", "prod"), args, { flagRef: "proj_flag" });
    expect(jwts).toEqual([jwt]);
  });

  it("keeps the configPath when following the paging hint", async () => {
    const { jwts, text } = await call(
      found("proj_B", "prod"),
      { configPath: "/x", maxTraceLines: 1 },
      { flagRef: "proj_flag", followHint: true }
    );

    expect(text).toMatch(/## Run Trace \(lines 2-2 of/);
    expect([...new Set(jwts)]).toEqual(["proj_B/prod"]);
  });

  it("adds only the project line when the environment was explicit", async () => {
    const { jwts, text } = await call(found("proj_B", "prod"), { environment: "prod" });
    expect(jwts).toEqual(["proj_B/prod"]);
    expect(text).toContain("Project: proj_B (found from the run ID)");
    expect(text).not.toContain("Environment:");
  });

  it("propagates a failed login once instead of starting a second one", async () => {
    const ctx = new McpContext(new McpServer({ name: "test", version: "0.0.0" }), {
      skipTelemetry: true,
    });
    let requests = 0;
    ctx.getCliApiClient = async () => {
      requests++;
      throw new Error("login declined");
    };
    const caught = await getRunDetailsTool
      .handler({ runId: "run_1", projectRef: "proj_A" } as any, { ctx } as any)
      .catch((e: unknown) => e);
    expect((caught as Error).message).toBe("login declined");
    expect(requests).toBe(1);
  });

  it("ignores a result outside dev under --dev-only", async () => {
    const { jwts } = await call(found("proj_B", "prod"), {}, { devOnly: true });
    expect(jwts).toEqual(["proj_config/dev"]);
  });

  it.each([
    { name: "cancel_run", tool: cancelRunTool },
    { name: "replay_run", tool: replayRunTool },
  ])("does not look up the run for $name", async ({ tool }) => {
    const { lookups, jwts } = await call(found("proj_B", "prod"), {}, { tool });
    expect(lookups).toBe(0);
    expect([...new Set(jwts)]).toEqual(["proj_config/dev"]);
  });
});
