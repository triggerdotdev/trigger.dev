import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FileLogger, openLogFile } from "./logger.js";
import { handleInitialized } from "./startup.js";

const posixIt = process.platform === "win32" ? it.skip : it;

let root: string;
let previousUmask: number;
const server = new McpServer({ name: "test", version: "0.0.0" });

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "trigger-mcp-log-"));
  previousUmask = process.umask(0o022);
});

afterEach(() => {
  process.umask(previousUmask);
  fs.rmSync(root, { recursive: true, force: true });
});

describe("FileLogger", () => {
  posixIt("creates the log file readable only by the user", () => {
    const logFile = path.join(root, "mcp.log");
    new FileLogger(logFile, server).log("hello");

    expect(fs.statSync(logFile).mode & 0o777).toBe(0o600);
  });

  posixIt("makes an existing log file of ours readable only by the user", () => {
    const logFile = path.join(root, "mcp.log");
    fs.writeFileSync(logFile, "", { mode: 0o644 });

    new FileLogger(logFile, server).log("hello");

    expect(fs.statSync(logFile).mode & 0o777).toBe(0o600);
  });

  posixIt("does not log into a hard link to another file", () => {
    const target = path.join(root, "target");
    fs.writeFileSync(target, "original");
    const logFile = path.join(root, "mcp.log");
    fs.linkSync(target, logFile);

    new FileLogger(logFile, server).log("hello");

    expect(fs.readFileSync(target, "utf-8")).toBe("original");
  });

  posixIt("refuses a FIFO without blocking", () => {
    const fifo = path.join(root, "mcp.log");
    execFileSync("mkfifo", [fifo]);
    const script = `import { openLogFile } from ${JSON.stringify(
      path.join(import.meta.dirname, "logger.ts")
    )};
try { openLogFile(${JSON.stringify(fifo)}); console.log("opened"); } catch { console.log("refused"); }`;

    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      encoding: "utf-8",
      timeout: 2000,
    });

    expect(result.stdout.trim()).toBe("refused");
  });

  posixIt("refuses a FIFO that has a reader", () => {
    const fifo = path.join(root, "mcp.log");
    execFileSync("mkfifo", [fifo]);
    const reader = fs.openSync(fifo, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    try {
      expect(() => openLogFile(fifo)).toThrow();
    } finally {
      fs.closeSync(reader);
    }
  });

  posixIt("keeps logging through the user's own symlink", () => {
    const target = path.join(root, "target.log");
    fs.writeFileSync(target, "");
    const logFile = path.join(root, "mcp.log");
    fs.symlinkSync(target, logFile);

    new FileLogger(logFile, server).log("hello");

    expect(fs.readFileSync(target, "utf-8")).toContain("hello");
  });

  posixIt("does not create a file through a dangling symlink", () => {
    const target = path.join(root, "target.log");
    const logFile = path.join(root, "mcp.log");
    fs.symlinkSync(target, logFile);

    new FileLogger(logFile, server).log("hello");

    expect(fs.existsSync(target)).toBe(false);
  });

  const otherUserIt = process.platform === "win32" || process.getuid?.() === 0 ? it.skip : it;

  otherUserIt.each([
    { kind: "file", owner: "another user", make: (p: string) => fs.writeFileSync(p, "") },
    { kind: "symlink", owner: "another user", make: (p: string) => fs.symlinkSync("/dev/null", p) },
    { kind: "file", owner: "root", make: (p: string) => fs.writeFileSync(p, "") },
  ])("refuses a $kind owned by $owner", ({ owner, make }) => {
    const logFile = path.join(root, "mcp.log");
    make(logFile);
    const self = process.getuid!();
    const rootUid = owner === "root" ? self : 0;

    expect(() => openLogFile(logFile, self + 1, rootUid)).toThrow();
  });

  it("still loads the project profile when the log path is unwritable", async () => {
    const logger = new FileLogger(path.join(root, "missing", "mcp.log"), server);
    let loaded = false;

    await handleInitialized({
      log: () => logger.log("initialized"),
      loadProjectProfile: async () => {
        loaded = true;
      },
      sessionStarted: () => {},
    });

    expect(loaded).toBe(true);
  });
});
