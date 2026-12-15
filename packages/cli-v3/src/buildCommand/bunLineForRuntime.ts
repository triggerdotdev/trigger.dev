import { isBunRuntime } from "@trigger.dev/core/v3/build";
import type { BuildRuntime } from "@trigger.dev/core/v3/schemas";
import { BASE_IMAGE } from "../deploy/buildImage.js";

// "triggerdotdev/bun:1.4-bookworm@sha256:…" runs Bun 1.4; a patch in the tag would still be 1.4
const BUN_IMAGE_LINE = /^triggerdotdev\/bun:(\d+\.\d+)(?=[.\-@]|$)/;

/**
 * The Bun major.minor a bun runtime deploys with, read from its base image tag. Undefined for node
 * runtimes, and for a tag that doesn't name a line: the check it feeds is skipped then.
 */
export function bunLineForRuntime(
  runtime: BuildRuntime,
  baseImages: Partial<Record<BuildRuntime, string>> = BASE_IMAGE
): string | undefined {
  if (!isBunRuntime(runtime)) {
    return undefined;
  }

  return BUN_IMAGE_LINE.exec(baseImages[runtime] ?? "")?.[1];
}
