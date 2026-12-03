import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTraceCache, closeLegacyTraceDir } from "./traceCache.js";

const posixIt = process.platform === "win32" ? it.skip : it;

describe("createTraceCache", () => {
  it.each([
    { status: "COMPLETED", expected: "trace" },
    { status: "EXECUTING", expected: undefined },
  ])("returns $expected for a $status run", ({ status, expected }) => {
    const cache = createTraceCache();
    cache.store("run_1", status, "trace");
    expect(cache.read("run_1")).toBe(expected);
  });

  it("keeps each run's own trace", () => {
    const cache = createTraceCache();
    cache.store("run_1", "COMPLETED", "one");
    cache.store("run_2", "COMPLETED", "two");
    expect([cache.read("run_1"), cache.read("run_2")]).toEqual(["one", "two"]);
  });

  it("evicts the oldest run beyond the limit", () => {
    const cache = createTraceCache(60_000, 1);
    cache.store("run_1", "COMPLETED", "one");
    cache.store("run_2", "COMPLETED", "two");
    expect([cache.read("run_1"), cache.read("run_2")]).toEqual([undefined, "two"]);
  });
});

describe("closeLegacyTraceDir", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "trigger-legacy-traces-"));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  posixIt("removes old trace files only and closes the folder", () => {
    const dir = path.join(root, "trigger-mcp-traces");
    fs.mkdirSync(dir);
    fs.chmodSync(dir, 0o755);
    const trace = path.join(dir, "run_abc123.txt");
    fs.writeFileSync(trace, "x");
    const other = path.join(dir, "notes.txt");
    fs.writeFileSync(other, "keep");
    const target = path.join(root, "target.txt");
    fs.writeFileSync(target, "keep");
    const link = path.join(dir, "run_link.txt");
    fs.symlinkSync(target, link);

    closeLegacyTraceDir(dir);

    expect(fs.existsSync(trace)).toBe(false);
    expect(fs.readFileSync(other, "utf-8")).toBe("keep");
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(target, "utf-8")).toBe("keep");
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
  });

  posixIt("keeps the closed folder once its trace files are gone", () => {
    const dir = path.join(root, "trigger-mcp-traces");
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "run_abc123.txt"), "x");

    closeLegacyTraceDir(dir);

    expect(fs.readdirSync(dir)).toEqual([]);
    expect(fs.lstatSync(dir).mode & 0o777).toBe(0o700);
  });

  const self = () => process.getuid!();

  posixIt.each([
    {
      name: "a symlink at the folder path",
      run: (dir: string, elsewhere: string) => {
        fs.symlinkSync(elsewhere, dir);
        closeLegacyTraceDir(dir);
      },
    },
    {
      name: "a folder owned by another user",
      run: (dir: string, elsewhere: string) => {
        fs.renameSync(elsewhere, dir);
        closeLegacyTraceDir(dir, { uid: self() + 1 });
        fs.renameSync(dir, elsewhere);
      },
    },
    {
      name: "a folder swapped for a symlink after the check",
      run: (dir: string, elsewhere: string) => {
        fs.mkdirSync(dir);
        closeLegacyTraceDir(dir, {
          beforeUse: () => {
            fs.renameSync(dir, `${dir}-checked`);
            fs.symlinkSync(elsewhere, dir);
          },
        });
      },
    },
  ])("leaves $name untouched", ({ run }) => {
    const elsewhere = path.join(root, "elsewhere");
    fs.mkdirSync(elsewhere);
    fs.chmodSync(elsewhere, 0o755);
    const expired = path.join(elsewhere, "run_old.txt");
    fs.writeFileSync(expired, "x");
    const anHourAgo = new Date(Date.now() - 60 * 60 * 1000);
    fs.utimesSync(expired, anHourAgo, anHourAgo);

    run(path.join(root, "trigger-mcp-traces"), elsewhere);

    expect(fs.statSync(elsewhere).mode & 0o777).toBe(0o755);
    expect(fs.existsSync(expired)).toBe(true);
  });
});
