import type { BuildManifest } from "@trigger.dev/core/v3/schemas";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { bundleSkills } from "./bundleSkills.js";

const silentLogger = {
  debug: () => {},
  log: () => {},
  warn: () => {},
  progress: () => {},
  spinner: () => ({ stop: () => {}, message: () => {} }),
};

describe("bundleSkills' discovery", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    vi.unstubAllEnvs();
    for (const dir of dirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  async function bunProject() {
    const dir = await mkdtemp(join(tmpdir(), "trigger-skills-"));
    dirs.push(dir);
    const runtimeBun = await writeRecordingBun(join(dir, "bun-install", "bin", "bun"));
    vi.stubEnv("BUN_INSTALL", join(dir, "bun-install"));
    const indexWorkerPath = join(dir, "index-worker.mjs");
    const buildManifest = {
      runtime: "bun-1.4",
      indexWorkerEntryPoint: indexWorkerPath,
    } as BuildManifest;

    return { dir, runtimeBun, indexWorkerPath, buildManifest };
  }

  // characterization: deploy's skill discovery runs a bun project's index worker on the runtime's
  // Bun (execPathForRuntime), here the one BUN_INSTALL names
  it.skipIf(process.platform === "win32")("runs on the runtime's Bun by default", async () => {
    const { dir, runtimeBun, indexWorkerPath, buildManifest } = await bunProject();

    const result = await bundleSkills({
      buildManifest,
      buildManifestPath: join(dir, "build.json"),
      workingDir: dir,
      env: { PATH: process.env.PATH },
      logger: silentLogger,
    });

    expect(result.skills).toEqual([]);
    expect(recordedCalls(runtimeBun)).toEqual([indexWorkerPath]);
  });

  // Catches: trigger build's skill discovery run by whichever bun its env's PATH finds (an
  // --env-file PATH included), not the one trigger build checked
  it.skipIf(process.platform === "win32")("runs on execPath when given", async () => {
    const { dir, runtimeBun, indexWorkerPath, buildManifest } = await bunProject();
    const checkedBun = await writeRecordingBun(join(dir, "checked", "bun"));

    await bundleSkills({
      buildManifest,
      buildManifestPath: join(dir, "build.json"),
      workingDir: dir,
      env: { PATH: process.env.PATH },
      execPath: checkedBun,
      logger: silentLogger,
    });

    expect(recordedCalls(checkedBun)).toEqual([indexWorkerPath]);
    expect(recordedCalls(runtimeBun)).toEqual([]);
  });
});

// A bun that records the script it was asked to run (its last argument, after any execArgv) and
// exits 1 without reporting, which skill discovery logs and skips
async function writeRecordingBun(path: string) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(
    path,
    `#!/bin/sh\nfor script; do :; done\necho "$script" >> '${path}.calls'\nexit 1\n`,
    { mode: 0o755 }
  );
  return path;
}

function recordedCalls(path: string) {
  const callsFile = `${path}.calls`;
  return existsSync(callsFile) ? readFileSync(callsFile, "utf8").split("\n").filter(Boolean) : [];
}
