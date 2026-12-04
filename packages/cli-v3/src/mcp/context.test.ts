import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ListRootsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chooseRunTarget, McpContext, splitConfigPath } from "./context.js";
import { errorKindOfResult, errorKindOfThrown } from "./errorKind.js";
import { switchProfileTool } from "./tools/profiles.js";

const newContext = (projectRef?: string) =>
  new McpContext(new McpServer({ name: "test", version: "0.0.0" }), {
    skipTelemetry: true,
    projectRef,
  });

describe("splitConfigPath", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "trigger-mcp-split-"));
    fs.mkdirSync(path.join(root, "apps", "worker.v2"), { recursive: true });
    fs.writeFileSync(path.join(root, "apps", "worker.v2", "trigger.partner.config.ts"), "");
    fs.writeFileSync(path.join(root, "apps", "triggerconfig"), "");
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it.each([
    {
      name: "a relative dotted directory",
      input: "apps/worker.v2",
      relative: true,
      expected: { dir: "apps/worker.v2", configFile: undefined },
    },
    {
      name: "an absolute dotted directory",
      input: "apps/worker.v2",
      relative: false,
      expected: { dir: "apps/worker.v2", configFile: undefined },
    },
    {
      name: "a config file",
      input: "apps/worker.v2/trigger.partner.config.ts",
      relative: true,
      expected: { dir: "apps/worker.v2", configFile: "trigger.partner.config.ts" },
    },
    {
      name: "an existing file without an extension",
      input: "apps/triggerconfig",
      relative: false,
      expected: { dir: "apps", configFile: "triggerconfig" },
    },
    {
      name: "a missing path with an extension",
      input: "apps/missing.config.ts",
      relative: false,
      expected: { dir: "apps", configFile: "missing.config.ts" },
    },
  ])("splits $name", ({ input, relative, expected }) => {
    const split = relative ? splitConfigPath(input, root) : splitConfigPath(path.join(root, input));
    expect(split).toEqual({ dir: path.join(root, expected.dir), configFile: expected.configFile });
  });

  it("resolves a relative dotted directory under the client's root", async () => {
    const server = new McpServer({ name: "test", version: "0.0.0" });
    const client = new Client({ name: "test", version: "0.0.0" }, { capabilities: { roots: {} } });
    client.setRequestHandler(ListRootsRequestSchema, async () => ({
      roots: [{ uri: pathToFileURL(root).href }],
    }));
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const ctx = new McpContext(server, { skipTelemetry: true });
      expect(process.cwd()).not.toBe(root);
      await expect(ctx.getProjectDir({ cwd: "apps/worker.v2" })).resolves.toMatchObject({
        ok: true,
        cwd: path.join(root, "apps", "worker.v2"),
        configFile: undefined,
      });
    } finally {
      await client.close();
    }
  });
});

describe("McpContext.getProjectRef", () => {
  it("points the model at list_projects when no ref can be found", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "trigger-mcp-noref-"));
    try {
      const caught = await newContext()
        .getProjectRef({ cwd: dir })
        .catch((e: unknown) => e);
      expect((caught as Error).message).toMatch(/No project ref found.*list_projects/);
      expect(errorKindOfThrown(caught)).toBe("missing_project");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("tells the model to pass configPath when the project directory is unknown", async () => {
    await expect(newContext().getProjectRef({})).rejects.toThrow(/configPath.*list_projects/);
  });

  it("keeps the directory error free of projectRef for tools that need a directory", async () => {
    const result = await newContext().getProjectDir({});
    expect(result.error).toMatch(/configPath/);
    expect(result.error).not.toMatch(/projectRef|list_projects/);
  });

  it("does not use the --project-ref option when a cwd is given", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "trigger-mcp-cwd-"));
    try {
      await expect(newContext("proj_flag").getProjectRef({ cwd: dir })).rejects.toThrow(
        /No project ref found/
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  describe("with two config files", () => {
    let dir: string;

    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "trigger-mcp-configs-"));
      fs.writeFileSync(path.join(dir, "package.json"), '{ "name": "configs" }');
      fs.writeFileSync(path.join(dir, "package-lock.json"), "{}");
      const config = (project: string) =>
        `export default { project: "${project}", maxDuration: 60, dirs: ["./trigger"] };\n`;
      fs.writeFileSync(path.join(dir, "trigger.config.ts"), config("proj_main"));
      fs.writeFileSync(path.join(dir, "trigger.partner.config.ts"), config("proj_partner"));
    });

    afterEach(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });

    it.each([
      {
        name: "the named file's project",
        file: "trigger.partner.config.ts",
        expected: "proj_partner",
      },
      { name: "the default file's project for a directory", file: "", expected: "proj_main" },
    ])("uses $name", async ({ file, expected }) => {
      const cwd = file ? path.join(dir, file) : dir;
      await expect(newContext().getProjectRef({ cwd })).resolves.toBe(expected);
    });
  });

  it.each([
    [
      "uses the --project-ref option when the argument is absent",
      "proj_flag",
      undefined,
      "proj_flag",
    ],
    [
      "prefers the tool argument over the --project-ref option",
      "proj_flag",
      "proj_arg",
      "proj_arg",
    ],
  ])("%s", async (_, flag, arg, expected) => {
    await expect(newContext(flag).getProjectRef({ projectRef: arg })).resolves.toBe(expected);
  });
});

describe("McpContext.getApiClient", () => {
  it.each([
    [404, /environment.*list_projects.*login/s, "project_unavailable"],
    [403, /environment.*list_projects.*login/s, "project_unavailable"],
    [401, /branch.*login/s, "project_unavailable"],
    [500, /retry/, "token_failed"],
    [undefined, /retry/, "token_failed"],
  ])("explains a failed token request with status %s", async (statusCode, expected, kind) => {
    const ctx = newContext();
    ctx.getCliApiClient = (async () => ({
      apiURL: "http://localhost",
      getJWT: async () => ({ success: false, error: "x", statusCode }),
    })) as any;

    const error = await ctx
      .getApiClient({ projectRef: "proj_a", environment: "prod", scopes: [] })
      .catch((e: Error) => e);

    expect((error as Error).message).toMatch(expected);
    expect(errorKindOfThrown(error)).toBe(kind);
    expect(/retry/.test((error as Error).message)).toBe(
      statusCode === undefined || statusCode === 500
    );
  });
});

describe("McpContext.switchProfile", () => {
  it("drops traces cached under the previous profile", () => {
    const ctx = new McpContext(new McpServer({ name: "test", version: "0.0.0" }), {
      skipTelemetry: true,
    });
    ctx.traceCache.store("run_1", "COMPLETED", "trace");

    ctx.switchProfile("other");

    expect(ctx.traceCache.read("run_1")).toBeUndefined();
  });

  describe("with a project folder", () => {
    let projectDir: string;

    beforeEach(() => {
      projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "trigger-mcp-profile-"));
    });

    afterEach(() => {
      fs.rmSync(projectDir, { recursive: true, force: true });
    });

    it.each([
      { profileFromFlag: true, expected: "pinned", saved: undefined },
      { profileFromFlag: false, expected: "other", saved: "other" },
    ])(
      "keeps $expected when profileFromFlag is $profileFromFlag",
      ({ profileFromFlag, expected, saved }) => {
        const ctx = new McpContext(new McpServer({ name: "test", version: "0.0.0" }), {
          skipTelemetry: true,
          profile: "pinned",
          profileFromFlag,
        });

        ctx.switchProfile("other", projectDir);

        const file = path.join(projectDir, ".trigger", "mcp.json");
        const written = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf-8")) : {};
        expect(ctx.options.profile).toBe(expected);
        expect(written.profile).toBe(saved);
      }
    );
  });

  it("switch_profile refuses when the server was started with --profile", async () => {
    const ctx = new McpContext(new McpServer({ name: "test", version: "0.0.0" }), {
      skipTelemetry: true,
      profile: "pinned",
      profileFromFlag: true,
    });

    const res: any = await (switchProfileTool.handler as any)({ profile: "other" }, { ctx });

    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/started with --profile/);
    expect(errorKindOfResult(res)).toBe("profile_fixed");
    expect(ctx.options.profile).toBe("pinned");
  });
});

describe("chooseRunTarget", () => {
  const found = { projectRef: "proj_B", environment: "prod", branch: "feat" } as const;

  it.each([
    { name: "an explicit project disagrees", explicit: { projectRef: "proj_A" } },
    { name: "an explicit environment disagrees", explicit: { environment: "staging" } },
    { name: "an explicit branch disagrees", explicit: { branch: "other" } },
  ] as const)("drops the result when $name", ({ explicit }) => {
    expect(chooseRunTarget(explicit, found, false)).toBeUndefined();
  });

  it("drops a non-dev result under --dev-only", () => {
    expect(chooseRunTarget({}, found, true)).toBeUndefined();
  });

  it("fills in everything the call left out", () => {
    expect(chooseRunTarget({}, found, false)).toEqual(found);
  });

  it("fills in only what the call left out when the rest agrees", () => {
    expect(chooseRunTarget({ environment: "prod" }, found, false)).toEqual({
      projectRef: "proj_B",
      environment: undefined,
      branch: "feat",
    });
  });
});
