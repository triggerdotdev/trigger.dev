import { isBunRuntime } from "@trigger.dev/core/v3/build";
import type { BuildRuntime } from "@trigger.dev/core/v3/schemas";
import { BASE_IMAGE } from "../deploy/buildImage.js";

const NODE_IMAGE_MAJOR = /^triggerdotdev\/node:(\d+)-/;

/**
 * The Node.js major a node runtime deploys on, read from its base image tag. Undefined for bun
 * runtimes: they index with bun, though the "bun" and "bun-legacy" images carry a Node too.
 */
export function nodeMajorForRuntime(runtime: BuildRuntime): number | undefined {
  if (isBunRuntime(runtime)) {
    return undefined;
  }

  const major = NODE_IMAGE_MAJOR.exec(BASE_IMAGE[runtime])?.[1];
  if (major === undefined) {
    throw new Error(`The ${runtime} base image isn't a triggerdotdev/node:<major>- image`);
  }

  return Number(major);
}
