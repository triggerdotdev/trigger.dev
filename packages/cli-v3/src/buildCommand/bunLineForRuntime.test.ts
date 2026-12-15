import { isBunRuntime } from "@trigger.dev/core/v3/build";
import type { BuildRuntime } from "@trigger.dev/core/v3/schemas";
import { describe, expect, it } from "vitest";
import { BASE_IMAGE } from "../deploy/buildImage.js";
import { bunLineForRuntime } from "./bunLineForRuntime.js";

const EXPECTED_BUN_LINES: Record<string, string> = {
  bun: "1.3",
  "bun-legacy": "1.3",
  "bun-1.4": "1.4",
};

describe("bunLineForRuntime", () => {
  // Catches: trigger build checking the local Bun against a line the image no longer runs, once a
  // bun base image is bumped, or a new bun runtime with no row here
  it("reads each bun runtime's Bun line from its base image tag", () => {
    const bunRuntimes = (Object.keys(BASE_IMAGE) as BuildRuntime[]).filter(isBunRuntime);
    expect(bunRuntimes.sort()).toEqual(Object.keys(EXPECTED_BUN_LINES).sort());

    for (const runtime of bunRuntimes) {
      expect(bunLineForRuntime(runtime), runtime).toBe(EXPECTED_BUN_LINES[runtime]);
    }
  });

  it.each(["node", "node-22", "node-24", "node-26", "deno", "bun-9.9"])(
    "has no Bun line for %s",
    (runtime) => {
      expect(bunLineForRuntime(runtime as BuildRuntime)).toBeUndefined();
    }
  );

  // A tag the check can't read skips it: failing every build on it would block CI for no reason
  it.each([
    "triggerdotdev/bun:latest@sha256:0",
    "triggerdotdev/bun:1@sha256:0",
    "oven/bun:1.4-bookworm@sha256:0",
  ])("has no Bun line for the image %s", (image) => {
    expect(bunLineForRuntime("bun-1.4", { ...BASE_IMAGE, "bun-1.4": image })).toBeUndefined();
  });
});
