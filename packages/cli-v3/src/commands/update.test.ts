import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { z } from "zod";

const confirmMock = vi.fn();
const installDependenciesMock = vi.fn();
const detectPackageManagerMock = vi.fn();

vi.mock("../cli/common.js", () => ({
  CommonCommandOptions: z.object({
    logLevel: z.string().optional(),
    skipTelemetry: z.boolean().optional(),
  }),
  OutroCommandError: class OutroCommandError extends Error {},
  wrapCommandAction: vi.fn(),
}));

vi.mock("@clack/prompts", () => ({
  confirm: confirmMock,
  intro: vi.fn(),
  isCancel: () => false,
  log: { message: vi.fn(), warn: vi.fn() },
  outro: vi.fn(),
}));

vi.mock("nypm", () => ({
  detectPackageManager: detectPackageManagerMock,
  installDependencies: installDependenciesMock,
}));

vi.mock("../utilities/initialBanner.js", () => ({
  printStandloneInitialBanner: vi.fn(),
  updateCheck: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../utilities/windows.js", () => ({
  spinner: () => ({
    start: vi.fn(),
    message: vi.fn(),
    stop: vi.fn(),
  }),
}));

vi.mock("std-env", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    hasTTY: true,
    isCI: false,
  };
});

vi.mock("../version.js", () => ({
  VERSION: "4.8.10",
}));

const { getPackageJson, updateTriggerPackages } = await import("./update.js");

describe("updateTriggerPackages trailing newline preservation", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "trigger-update-test-"));
    confirmMock.mockResolvedValue(true);
    detectPackageManagerMock.mockResolvedValue({ name: "npm" });
    installDependenciesMock.mockResolvedValue(undefined);
  });

  afterEach(async () => {
    vi.clearAllMocks();
    await rm(tempDir, { recursive: true, force: true });
  });

  it("preserves trailing LF newline on updated package.json", async () => {
    const pkgPath = join(tempDir, "package.json");
    await writeFile(
      pkgPath,
      '{\n  "name": "test-app",\n  "dependencies": {\n    "@trigger.dev/sdk": "4.8.9"\n  }\n}\n',
      "utf8"
    );

    await updateTriggerPackages(tempDir, {}, true, false);

    const updated = await readFile(pkgPath, "utf8");
    expect(updated.endsWith("\n")).toBe(true);
    expect(updated).toContain('"@trigger.dev/sdk": "4.8.10"');
  });

  it("preserves trailing newline on backup and restored package.json on rollback", async () => {
    const pkgPath = join(tempDir, "package.json");
    const bakPath = `${pkgPath}.bak`;
    const original =
      '{\n  "name": "test-app",\n  "dependencies": {\n    "@trigger.dev/sdk": "4.8.9"\n  }\n}\n';
    await writeFile(pkgPath, original, "utf8");

    let backupContentsDuringInstall = "";
    installDependenciesMock.mockImplementationOnce(async () => {
      backupContentsDuringInstall = await readFile(bakPath, "utf8");
      throw new Error("install failed");
    });

    await expect(updateTriggerPackages(tempDir, {}, true, false)).rejects.toThrow("install failed");

    expect(backupContentsDuringInstall.endsWith("\n")).toBe(true);
    expect(backupContentsDuringInstall).toContain('"@trigger.dev/sdk": "4.8.9"');

    const restored = await readFile(pkgPath, "utf8");
    expect(restored.endsWith("\n")).toBe(true);
    expect(restored).toContain('"@trigger.dev/sdk": "4.8.9"');
  });

  it("preserves CRLF trailing newline and absence of trailing newline", async () => {
    const crlfDir = join(tempDir, "crlf");
    const noneDir = join(tempDir, "none");
    await import("node:fs/promises").then(async (fs) => {
      await fs.mkdir(crlfDir);
      await fs.mkdir(noneDir);
    });

    const crlfPkg = join(crlfDir, "package.json");
    await writeFile(
      crlfPkg,
      '{\r\n  "name": "crlf-app",\r\n  "dependencies": {\r\n    "@trigger.dev/sdk": "4.8.9"\r\n  }\r\n}\r\n',
      "utf8"
    );
    await updateTriggerPackages(crlfDir, {}, true, false);
    expect((await readFile(crlfPkg, "utf8")).endsWith("\r\n")).toBe(true);

    const nonePkg = join(noneDir, "package.json");
    await writeFile(
      nonePkg,
      '{\n  "name": "no-nl-app",\n  "dependencies": {\n    "@trigger.dev/sdk": "4.8.9"\n  }\n}',
      "utf8"
    );
    await updateTriggerPackages(noneDir, {}, true, false);
    expect((await readFile(nonePkg, "utf8")).endsWith("\n")).toBe(false);

    const parsed = await getPackageJson(noneDir);
    expect(parsed.trailingNewline).toBe("");
  });
});
