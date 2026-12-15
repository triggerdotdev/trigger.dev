import { isBunRuntime } from "@trigger.dev/core/v3/build";
import type { BuildRuntime } from "@trigger.dev/core/v3/schemas";
import { describe, expect, it } from "vitest";
import { BASE_IMAGE } from "../deploy/buildImage.js";
import { nodeMajorForRuntime } from "./nodeMajorForRuntime.js";

describe("nodeMajorForRuntime", () => {
  // Catches: trigger build checking the CLI's Node against a major the image no longer runs, once
  // a base image is bumped to a new major
  it("reads each node runtime's major from its base image tag", () => {
    const nodeRuntimes = (Object.keys(BASE_IMAGE) as BuildRuntime[]).filter(
      (runtime) => !isBunRuntime(runtime)
    );
    expect(nodeRuntimes).toEqual(expect.arrayContaining(["node", "node-22", "node-24", "node-26"]));

    for (const runtime of nodeRuntimes) {
      expect(BASE_IMAGE[runtime], runtime).toMatch(
        new RegExp(`^triggerdotdev/node:${nodeMajorForRuntime(runtime)}-`)
      );
    }
  });

  // A bun project indexes with bun, though the "bun" and "bun-legacy" images carry a Node too
  it.each(["bun", "bun-legacy", "bun-1.4"] as const)("has no Node major for %s", (runtime) => {
    expect(nodeMajorForRuntime(runtime)).toBeUndefined();
  });
});
