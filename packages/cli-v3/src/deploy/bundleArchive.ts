import { createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";
import { glob } from "tinyglobby";
import * as tar from "tar";
import { logger } from "../utilities/logger.js";

// The bundle dir is generated build output, so the usual source ignores (dist,
// node_modules, ...) would strip load-bearing files: under npx the controller
// entry points live beneath a node_modules path segment.
const BUNDLE_IGNORES = ["**/.DS_Store"];

// Bundle contents land at the archive root; the build server extracts without stripping
export async function createBundleArchive(bundleDir: string, outputPath: string) {
  logger.debug("Creating bundle archive", { bundleDir, outputPath });

  const files = await glob(["**/*"], {
    cwd: bundleDir,
    ignore: BUNDLE_IGNORES,
    dot: true, // .trigger/skills and .dockerignore must be included
    absolute: false,
    onlyFiles: true,
    followSymbolicLinks: false,
  });

  if (files.length === 0) {
    throw new Error("No files found in the bundle output. This is likely a bug.");
  }

  await writeTarGz(bundleDir, files, outputPath);

  logger.debug("Bundle archive created", { outputPath, fileCount: files.length });
}

export async function writeTarGz(cwd: string, files: string[], outputPath: string) {
  const archive = tar.create(
    { cwd, portable: true, preservePaths: false, mtime: new Date(0) },
    files
  );
  await pipeline(archive, createGzip(), createWriteStream(outputPath));
}
