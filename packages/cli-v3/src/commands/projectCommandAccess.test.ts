import { Command } from "commander";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { configureTasksCommand } from "./tasks/index.js";
import { configureWebhooksCommand } from "./webhooks/index.js";

type Seen = { method: string; path: string; authorization?: string; project?: string };

const run = {
  id: "run_1",
  status: "COMPLETED",
  taskIdentifier: "send-email",
  isQueued: false,
  isExecuting: false,
  isWaiting: false,
  isCompleted: true,
  isSuccess: true,
  isFailed: false,
  isCancelled: false,
  isTest: false,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  tags: [],
  costInCents: 0,
  baseCostInCents: 0,
  durationMs: 0,
  depth: 0,
  triggerFunction: "trigger",
  relatedRuns: {},
  output: "done",
};

// No secret yet, so the grace-period lookup is the only read and no TTL needs to be chosen.
const endpoint = {
  id: "wh_1",
  declaredId: "payments",
  source: "stripe",
  status: "active",
  secretProvisioning: "either",
  secretSet: false,
  tenantId: null,
  externalRef: null,
  url: "https://example.test/webhooks/v1/ingest/opaque",
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  subscribers: [],
  setupPrompt: "",
};

const ROOT_KEY_ROUTE = "/api/v1/projects/proj_test/prod";

// Every request the CLI makes, and how a server without these routes for login tokens answers.
const seen: Seen[] = [];
const deny = { path: "" };
let apiUrl: string;
const server = createServer(async (request, response) => {
  for await (const _ of request);
  const path = request.url!;
  seen.push({
    method: request.method!,
    path,
    authorization: request.headers.authorization,
    project: request.headers["x-trigger-project-ref"] as string | undefined,
  });
  const reply = (status: number, body: unknown) => {
    response.writeHead(status, { "Content-Type": "application/json" });
    response.end(JSON.stringify(body));
  };
  if (path === deny.path) return reply(403, { error: "Unauthorized" });
  if (path === "/api/v2/whoami") {
    return reply(200, { userId: "user_1", email: "a@b.co", dashboardUrl: apiUrl });
  }
  // The environment's root key, which only older servers' validation of a named key may reach.
  if (path === ROOT_KEY_ROUTE) {
    return reply(200, { apiKey: "tr_prod_root", name: "p", apiUrl, projectId: "proj_1" });
  }
  if (path === "/api/v1/tasks/send-email/trigger") return reply(200, { id: "run_1" });
  if (path === "/api/v3/runs/run_1") return reply(200, run);
  if (path === "/api/v1/webhooks/endpoints/payments") return reply(200, endpoint);
  if (path === "/api/v1/webhooks/endpoints/payments/secret") {
    return reply(200, { id: "wh_1", secretSet: true });
  }
  if (path === "/api/v1/webhooks/endpoints/payments/rotate-secret") {
    return reply(200, { id: "wh_1", secretSet: true, secret: "whsec_new" });
  }
  reply(404, { error: "Not found" });
});

let project: string;
const cwd = process.cwd();

beforeAll(async () => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  apiUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  project = await mkdtemp(join(tmpdir(), "project-command-access-"));
  await writeFile(join(project, "package.json"), JSON.stringify({ name: "access-test" }));
  await writeFile(join(project, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
  await writeFile(
    join(project, "trigger.config.ts"),
    'export default { project: "proj_test", maxDuration: 60, dirs: [] };\n'
  );
  process.chdir(project);
});

afterAll(async () => {
  process.chdir(cwd);
  await rm(project, { recursive: true, force: true });
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  seen.length = 0;
  deny.path = "";
  process.exitCode = undefined;
  vi.unstubAllEnvs();
});

async function cli(token: string, args: string[]) {
  vi.stubEnv("TRIGGER_API_URL", apiUrl);
  vi.stubEnv("TRIGGER_ACCESS_TOKEN", token);
  vi.stubEnv("WHSEC", "whsec_from_provider");
  const program = new Command().exitOverride();
  configureTasksCommand(program);
  configureWebhooksCommand(program);
  await program.parseAsync([...args, "--skip-telemetry"], {
    from: "user",
  });
  const exitCode = process.exitCode;
  process.exitCode = undefined;
  return exitCode;
}

const commands = {
  "tasks trigger --wait": ["tasks", "trigger", "send-email", "--env", "prod", "--wait"],
  "webhooks set-secret": ["webhooks", "set-secret", "payments", "--from-env", "WHSEC"],
  "webhooks generate-secret": ["webhooks", "generate-secret", "payments", "--print"],
};

const apiPaths = (requests: Seen[]) =>
  requests.filter(({ path }) => path.startsWith("/api/") && path !== "/api/v2/whoami");

describe("project commands with a login token", () => {
  // Catches: these commands fetching the environment's root key instead of sending the login token.
  it.each(Object.entries(commands))("%s sends the login token to the platform", async (_, args) => {
    const token = "tr_pat_login";
    expect(await cli(token, args)).toBeUndefined();

    const requests = apiPaths(seen);
    expect(requests.length).toBeGreaterThan(0);
    for (const request of requests) {
      expect(request.authorization).toBe(`Bearer ${token}`);
      // Project-scoped routes name the project in the path; the others need the header.
      if (!request.path.startsWith("/api/v1/projects/")) expect(request.project).toBe("proj_test");
    }
    expect(requests.some(({ path }) => path === ROOT_KEY_ROUTE)).toBe(false);
  });

  // Catches: a denied request making the CLI fall back to the root key.
  it.each([
    ["tasks trigger --wait", "/api/v1/tasks/send-email/trigger"],
    ["tasks trigger --wait", "/api/v3/runs/run_1"],
    ["webhooks set-secret", "/api/v1/webhooks/endpoints/payments"],
    ["webhooks generate-secret", "/api/v1/webhooks/endpoints/payments/rotate-secret"],
  ] as const)("%s stops when %s is denied", async (command, path) => {
    deny.path = path;
    expect(await cli("tr_oat_login", commands[command])).toBe(1);
    expect(seen.at(-1)?.path).toBe(path);
    expect(seen.some(({ path }) => path === ROOT_KEY_ROUTE)).toBe(false);
  });

  // Catches: a named key being swapped for, or upscoped to, the environment's root key.
  it("sends an environment key as is", async () => {
    for (const args of Object.values(commands)) {
      seen.length = 0;
      expect(await cli("tr_prod_sk_named", args)).toBeUndefined();
      const authorizations = new Set(apiPaths(seen).map(({ authorization }) => authorization));
      expect(authorizations).toEqual(new Set(["Bearer tr_prod_sk_named"]));
    }
  });
});
