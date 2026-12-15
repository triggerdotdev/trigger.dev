import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const printErrorAndExit = pathToFileURL(join(import.meta.dirname, "printErrorAndExit.ts")).href;
const tsx = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;

// How long the reader leaves a child's stderr unread, unless the child exits first: a reader
// slower than the child, as a docker build can be, decides whether the child's exit drops output
const READ_AFTER_MS = 2_000;

async function runUnderSlowReader(script: string) {
  const child = spawn(process.execPath, ["--no-warnings", "--import", tsx, script], {
    stdio: ["ignore", "ignore", "pipe"],
  });
  const closed = once(child, "close");
  const chunks: Buffer[] = [];
  // Listening before the pause: child_process discards an unlistened stdio stream on exit
  child.stderr.on("data", (chunk: Buffer) => chunks.push(chunk));
  child.stderr.pause();

  await Promise.race([once(child, "exit"), setTimeout(READ_AFTER_MS)]);

  child.stderr.resume();
  const [code] = await closed;

  return { stderr: Buffer.concat(chunks).toString("utf8"), code };
}

describe("printErrorAndExit", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "trigger-print-error-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  // Catches: the index step exiting before a piped stderr (a docker build step's) has taken its
  // error, so the output is cut at the pipe's buffer and the CLI can't read the error line
  it(
    "writes all of a large error to a piped stderr before it exits with code 1",
    { timeout: 30_000 },
    async () => {
      const error = Array.from({ length: 15_000 }, (_, line) => `line ${line} of the error`).join(
        "\n"
      );
      const script = join(dir, "child.mjs");
      await writeFile(
        script,
        `import { printErrorAndExit } from ${JSON.stringify(printErrorAndExit)};\n` +
          `printErrorAndExit(${JSON.stringify(error)});\n`
      );

      const { stderr, code } = await runUnderSlowReader(script);

      expect(error.length).toBeGreaterThan(300_000);
      expect(stderr.length).toBe(error.length + 1);
      expect(stderr).toBe(`${error}\n`);
      expect(code).toBe(1);
    }
  );
});
