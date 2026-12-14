import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { verifyDirectory } from "./deploy.js";

const missingProjectPath = join(import.meta.dirname, "no-such-project-dir");

describe("verifyDirectory", () => {
  it.each([
    ["staging", 'To deploy to staging, you need to pass "--env staging", not just "staging".'],
    ["production", 'To deploy to production, you need to pass "--env prod", not "production".'],
    ["stg", 'To deploy to staging, you need to pass "--env staging", not "stg".'],
  ])("keeps deploy's message for an environment passed as %s", (dir, message) => {
    expect(() => verifyDirectory(dir, missingProjectPath)).toThrow(message);
  });

  it.each([
    ["staging", 'To build for staging, you need to pass "--env staging", not just "staging".'],
    ["production", 'To build for production, you need to pass "--env prod", not "production".'],
    ["stg", 'To build for staging, you need to pass "--env staging", not "stg".'],
  ])("names build when trigger build gets an environment passed as %s", (dir, message) => {
    expect(() => verifyDirectory(dir, missingProjectPath, "build for")).toThrow(message);
  });
});
