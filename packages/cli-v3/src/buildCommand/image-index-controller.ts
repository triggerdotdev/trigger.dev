// The index step of `trigger build --image` (buildCommand/localImage.ts), never part of a deploy bundle:
// deploy's managed-index-controller.ts without the API. The env is the JSON file given as the first
// argument (the --env-file variables, mounted as a build secret), as deploy's index step gets only
// the server's variables. A failure prints the indexing error and fails the image build.
import { serializeIndexingError } from "@trigger.dev/core/v3/errors";
import { BuildManifest } from "@trigger.dev/core/v3/schemas";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { indexDeployBundle } from "../indexing/indexWorkerManifest.js";
import { writeJSONFile } from "../utilities/fileSystem.js";
import { indexFailureLog } from "./indexErrorLine.js";
import { printErrorAndExit } from "./printErrorAndExit.js";

const BUILD_MANIFEST_PATH = "./build.json";

async function readEnvFile(envFile: string | undefined): Promise<Record<string, string>> {
  return envFile
    ? z.record(z.string(), z.string()).parse(JSON.parse(await readFile(envFile, "utf8")))
    : {};
}

const buildManifest = BuildManifest.parse(JSON.parse(await readFile(BUILD_MANIFEST_PATH, "utf8")));
const env = await readEnvFile(process.argv[2]);
const stderr: string[] = [];

try {
  // No named-machines refusal, unlike deploy's: whether a deploy can build machine images depends
  // on its build route and the server, which an offline build can't know
  const { timings: _timings, ...workerManifest } = await indexDeployBundle(buildManifest, {
    buildManifestPath: BUILD_MANIFEST_PATH,
    env,
    handleStderr(data) {
      if (!data.includes("DeprecationWarning")) {
        stderr.push(data);
      }
    },
  });

  await writeJSONFile(join(process.cwd(), "index.json"), workerManifest, true);
  console.log(`Indexed ${workerManifest.tasks.length} tasks`);
} catch (error) {
  printErrorAndExit(indexFailureLog(serializeIndexingError(error, stderr.join("\n"))));
}
