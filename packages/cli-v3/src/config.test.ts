import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig, watchConfig } from "./config.js";

const projectDirs: string[] = [];

afterEach(async () => {
  await Promise.all(projectDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function createProject(runtime?: string) {
  const cwd = await mkdtemp(join(tmpdir(), "trigger-runtime-config-"));
  projectDirs.push(cwd);

  await mkdir(join(cwd, "trigger"));
  await writeFile(join(cwd, "package.json"), JSON.stringify({ name: "runtime-config-test" }));
  await writeFile(join(cwd, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
  await writeFile(
    join(cwd, "trigger.config.ts"),
    `export default {
  project: "proj_runtime_config_test",
  maxDuration: 60,
  dirs: ["./trigger"],
  ${runtime === undefined ? "" : `runtime: ${JSON.stringify(runtime)},`}
};
`
  );

  return cwd;
}

describe("loadConfig runtime", () => {
  it.each([
    ["node", "node-24"],
    ["node-22", "node-22"],
    ["node-24", "node-24"],
    ["node-26", "node-26"],
    ["experimental-node-24", "node-24"],
    ["experimental-node-26", "node-26"],
  ] as const)("normalizes %s before returning the resolved config", async (runtime, expected) => {
    const cwd = await createProject(runtime);

    await expect(loadConfig({ cwd, warn: false })).resolves.toMatchObject({
      runtime: expected,
      isDefaultRuntime: false,
    });
  });

  // trigger build's Node check names a runtime the config didn't set as the default
  it("uses the current Node.js LTS when runtime is omitted, and says it's the default", async () => {
    const cwd = await createProject();

    await expect(loadConfig({ cwd, warn: false })).resolves.toMatchObject({
      runtime: "node-24",
      isDefaultRuntime: true,
    });
  });

  it("doesn't call an overridden runtime the default", async () => {
    const cwd = await createProject();

    await expect(
      loadConfig({ cwd, warn: false, overrides: { runtime: "node-22" } })
    ).resolves.toMatchObject({ runtime: "node-22", isDefaultRuntime: false });
  });

  it.each(["node-23"])(
    "rejects unsupported public runtime %s while loading config",
    async (runtime) => {
      const cwd = await createProject(runtime);

      await expect(loadConfig({ cwd, warn: false })).rejects.toThrowError(
        new RegExp(`Unsupported runtime "${runtime}" in trigger\\.config`)
      );
    }
  );
});

describe("watchConfig reload", () => {
  it.each(["trigger.config.mjs", "trigger.config.js", "trigger.config.ts"])(
    "returns the edited %s",
    async (fileName) => {
      const cwd = await mkdtemp(join(tmpdir(), "trigger-watch-config-"));
      projectDirs.push(cwd);

      await mkdir(join(cwd, "trigger"));
      await writeFile(
        join(cwd, "package.json"),
        JSON.stringify({ name: "watch-config-test", type: "module" })
      );
      await writeFile(join(cwd, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");

      const configPath = join(cwd, fileName);
      const configSource = (maxDuration: number) =>
        `export default { project: "proj_watch_test", maxDuration: ${maxDuration}, dirs: ["./trigger"] };\n`;
      await writeFile(configPath, configSource(60));

      let resolveUpdate: (maxDuration: number) => void;
      const updated = new Promise<number>((resolve) => (resolveUpdate = resolve));

      const watcher = await watchConfig({
        cwd,
        onUpdate: (config) => resolveUpdate(config.maxDuration),
      });

      try {
        expect(watcher.config.maxDuration).toBe(60);

        await writeFile(configPath, configSource(99));

        await expect(updated).resolves.toBe(99);
      } finally {
        await watcher.stop();
      }
    }
  );
});

describe("loadConfig bun runtime warnings", () => {
  async function outputWhileLoading(runtime: string) {
    const cwd = await createProject(runtime);
    const write = vi.spyOn(process.stdout, "write");
    try {
      await loadConfig({ cwd, warn: true });
      return write.mock.calls.map(([chunk]) => String(chunk)).join("");
    } finally {
      write.mockRestore();
    }
  }

  it.each(["bun", "bun-legacy"])(
    "warns that %s is deprecated and points at bun-1.4",
    async (runtime) => {
      const output = await outputWhileLoading(runtime);

      expect(output).toMatch(/deprecated/i);
      expect(output).toContain("bun-1.4");
    }
  );

  it("does not deprecate bun-1.4", async () => {
    expect(await outputWhileLoading("bun-1.4")).not.toMatch(/deprecated/i);
  });
});
