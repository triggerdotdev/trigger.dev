import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { writeJSONFilePreserveOrder } from "./fileSystem.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true }))
  );
});

describe("writeJSONFilePreserveOrder", () => {
  it("preserves a requested trailing newline", async () => {
    const directory = await mkdtemp(join(tmpdir(), "trigger-file-system-"));
    temporaryDirectories.push(directory);
    const filePath = join(directory, "package.json");

    await writeJSONFilePreserveOrder(filePath, { name: "example" }, true, true);

    expect((await readFile(filePath, "utf8")).endsWith("\n")).toBe(true);
  });

  it("does not add a trailing newline when it is not requested", async () => {
    const directory = await mkdtemp(join(tmpdir(), "trigger-file-system-"));
    temporaryDirectories.push(directory);
    const filePath = join(directory, "package.json");

    await writeJSONFilePreserveOrder(filePath, { name: "example" }, true);

    expect((await readFile(filePath, "utf8")).endsWith("\n")).toBe(false);
  });
});
