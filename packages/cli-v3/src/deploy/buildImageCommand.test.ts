import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Spawned = { command: string; args: string[]; env?: Record<string, string | undefined> };

const spawned: Spawned[] = [];

vi.mock("tinyexec", () => ({
  x: (command: string, args: string[], options?: { nodeOptions?: { env?: Spawned["env"] } }) => {
    spawned.push({ command, args, env: options?.nodeOptions?.env });
    const isBuild = args[0] === "buildx" && args[1] === "build";
    return {
      // Report the builder as existing, and fail the build itself so the call returns early.
      exitCode: isBuild ? 1 : 0,
      async *[Symbol.asyncIterator]() {
        if (args[1] === "ls") yield "test-builder";
      },
    };
  },
}));

vi.mock("@depot/cli", () => ({
  depot: (args: string[], options?: { env?: Spawned["env"] }) => {
    spawned.push({ command: "depot", args, env: options?.env });
    const child = Object.assign(new EventEmitter(), { stderr: new EventEmitter() });
    setImmediate(() => child.emit("close", 1));
    return child;
  },
}));

const { buildImage } = await import("./buildImage.js");

const options = {
  imagePlatform: "linux/amd64",
  authAccessToken: "access-token",
  imageTag: "registry.example.com/proj:1",
  deploymentId: "deployment_1",
  deploymentVersion: "1",
  contentHash: "hash",
  compilationPath: "/tmp/build",
  projectId: "project_1",
  projectRef: "proj_ref",
  apiUrl: "https://api.example.com",
  apiKey: "tr_prod_key_value",
  apiClient: {} as never,
  builder: "test-builder",
  buildEnvVars: {
    DATABASE_URL: "postgres://user:db-password@db/app",
    HTTPS_PROXY: "http://proxy:3128",
    EMPTY: undefined,
  },
};

function buildCommand() {
  const build = spawned.find((s) => s.command === "depot" || s.args[1] === "build");
  if (!build) throw new Error("no build command was spawned");
  return build;
}

describe("buildImage command", () => {
  beforeEach(() => {
    spawned.length = 0;
    vi.stubEnv("HTTPS_PROXY", undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  for (const [name, extra] of [
    ["local build", { isLocalBuild: true }],
    [
      "remote build",
      {
        isLocalBuild: false,
        externalBuildId: "build_1",
        externalBuildToken: "build-token",
        externalBuildProjectId: "depot_project",
      },
    ],
  ] as const) {
    it(`${name}: passes the API key and build env vars to the builder through its environment`, async () => {
      const result = await buildImage({ ...options, ...extra });
      expect(result.ok).toBe(false);

      const { args, env } = buildCommand();

      expect(args.join(" ")).not.toContain("tr_prod_key_value");
      expect(args.join(" ")).not.toContain("db-password");
      expect(args).toContain("TRIGGER_SECRET_KEY");
      expect(args).toContain("DATABASE_URL");
      expect(args).not.toContain("EMPTY");
      expect(args).toContain(`TRIGGER_PROJECT_REF=${options.projectRef}`);

      expect(args).toContain("HTTPS_PROXY=http://proxy:3128");
      expect(env).not.toHaveProperty("HTTPS_PROXY");

      expect(env).toMatchObject({
        TRIGGER_SECRET_KEY: "tr_prod_key_value",
        DATABASE_URL: "postgres://user:db-password@db/app",
      });
    });

    it(`${name}: passes builder settings on the command line and other values through the environment`, async () => {
      vi.stubEnv("HOME", "/home/runner");
      vi.stubEnv("DATABASE_URL", "postgres://localhost/dev");
      vi.stubEnv("HTTPS_PROXY", "http://user:proxy-password@proxy:3128");
      vi.stubEnv("SSH_AUTH_SOCK", "/run/user/1000/agent.sock");
      vi.stubEnv("PATH", "/usr/local/bin:/usr/bin:/bin");

      await buildImage({
        ...options,
        ...extra,
        buildEnvVars: {
          HOME: "/app",
          HTTPS_PROXY: "http://user:proxy-password@proxy:3128",
          DATABASE_URL: "postgres://user:db-password@db/app",
          SSH_AUTH_SOCK: "/run/build-agent.sock",
          SSH_PRIVATE_KEY: "ssh-key-material",
          PATH: "/usr/local/bin:/usr/bin:/bin",
          TRIGGER_SECRET_KEY: "",
        },
      });

      const { args, env } = buildCommand();

      expect(args).toContain("HOME=/app");
      expect(env).not.toHaveProperty("HOME");
      expect(args).toContain("HTTPS_PROXY");
      expect(args.join(" ")).not.toContain("proxy-password");
      expect(args).toContain("DATABASE_URL");
      expect(args.join(" ")).not.toContain("db-password");
      expect(env).toHaveProperty("DATABASE_URL", "postgres://user:db-password@db/app");
      expect(args).toContain("SSH_AUTH_SOCK=/run/build-agent.sock");
      expect(args).toContain("SSH_PRIVATE_KEY");
      expect(args.join(" ")).not.toContain("ssh-key-material");
      expect(args).toContain("PATH=/usr/local/bin:/usr/bin:/bin");
      expect(env).not.toHaveProperty("PATH");
      expect(env).toHaveProperty("TRIGGER_SECRET_KEY", "tr_prod_key_value");
    });
  }
});
