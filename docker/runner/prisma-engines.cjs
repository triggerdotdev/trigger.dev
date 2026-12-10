// Build-time step of the webapp image's runner stage (mounted into the build, not in the image).
//
// Prisma picks its engines by the platform it runs on. The build stages install and generate on
// Debian, so the app tree arrives with Debian's engines only. When the runner stage is built on
// another platform (Alpine, Red Hat), this step adds that platform's query engine and schema
// engine, then checks them. On the default base everything is already there and nothing is fetched.
//
// Where the engines come from, in order:
//   1. the app tree (the build stages' platform);
//   2. the `prisma-engines` build context, for builds with no route to Prisma's download host:
//      `--build-context prisma-engines=<directory>` holding the two files this step names;
//   3. Prisma's own install script, which downloads them from binaries.prisma.sh (or from
//      PRISMA_ENGINES_MIRROR) and verifies their checksums.
//
// The build fails if an engine is missing, is not the version the generated clients were built
// for, or does not load on this base.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const ROOT = "/triggerdotdev";
const SUPPLIED = "/mnt/prisma-engines";
// Each generated client loads the query engine from its own directory.
const CLIENTS = [
  "internal-packages/database/generated/prisma",
  "internal-packages/run-ops-database/generated/run-ops",
  "internal-packages/run-archive-database/generated/run-archive",
];

const enginesDir = fs.realpathSync(path.join(ROOT, "node_modules/@prisma/engines"));
const fromEngines = (name) => require(require.resolve(name, { paths: [enginesDir] }));

function fail(message) {
  console.error(`prisma-engines: ${message}`);
  process.exit(1);
}

async function main() {
  const platform = await fromEngines("@prisma/get-platform").getBinaryTargetForCurrentPlatform();
  const version = fromEngines("@prisma/engines-version").enginesVersion;
  const queryEngine = `libquery_engine-${platform}.so.node`;
  const schemaEngine = `schema-engine-${platform}`;
  const missing = () =>
    [queryEngine, schemaEngine].filter((name) => !fs.existsSync(path.join(enginesDir, name)));
  console.log(`prisma-engines: platform ${platform}, engine version ${version}`);

  for (const name of missing()) {
    if (!fs.existsSync(path.join(SUPPLIED, name))) continue;
    fs.copyFileSync(path.join(SUPPLIED, name), path.join(enginesDir, name));
    fs.chmodSync(path.join(enginesDir, name), 0o755);
    console.log(`prisma-engines: ${name} from the prisma-engines build context`);
  }

  if (missing().length > 0) {
    console.log(`prisma-engines: fetching ${missing().join(" and ")}`);
    // Checksum verification stays on, whatever the build environment sets. The install script
    // keeps a download cache in the home directory, so it gets one that is thrown away.
    const { PRISMA_ENGINES_CHECKSUM_IGNORE_MISSING: _ignored, ...env } = process.env;
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "prisma-engines-"));
    try {
      execFileSync(process.execPath, [path.join(enginesDir, "dist/scripts/postinstall.js")], {
        env: { ...env, HOME: home },
        stdio: "inherit",
      });
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  }

  if (missing().length > 0) {
    fail(
      `Prisma's engines for ${platform} are not in the image and could not be downloaded ` +
        `(${process.env.PRISMA_ENGINES_MIRROR || "https://binaries.prisma.sh"}). Set the ` +
        `PRISMA_ENGINES_MIRROR build argument, or supply ${missing().join(" and ")} at engine ` +
        `version ${version} with --build-context prisma-engines=<directory>.`
    );
  }

  for (const client of CLIENTS) {
    const target = path.join(ROOT, client, queryEngine);
    if (fs.existsSync(target)) continue;
    const built = /"engineVersion":\s*"([0-9a-f]+)"/.exec(
      fs.readFileSync(path.join(ROOT, client, "index.js"), "utf8")
    )?.[1];
    if (built !== version) {
      fail(
        `${client} was generated for engine version ${built}, but @prisma/engines is ${version}.`
      );
    }
    fs.copyFileSync(path.join(enginesDir, queryEngine), target);
    console.log(`prisma-engines: ${queryEngine} added to ${client}`);
  }

  // Load and run them: a base without OpenSSL 3 (libssl.so.3) or with another libc fails here and
  // not when the container starts.
  for (const directory of [enginesDir, ...CLIENTS.map((client) => path.join(ROOT, client))]) {
    let loaded;
    try {
      loaded = require(path.join(directory, queryEngine)).version().commit;
    } catch (error) {
      fail(`${path.join(directory, queryEngine)} does not load on this base: ${error.message}`);
    }
    if (loaded !== version) {
      fail(
        `${path.join(directory, queryEngine)} is engine version ${loaded}, expected ${version}.`
      );
    }
  }
  let reported;
  try {
    reported = execFileSync(path.join(enginesDir, schemaEngine), ["--version"], {
      encoding: "utf8",
    });
  } catch (error) {
    fail(`${schemaEngine} does not run on this base: ${error.message}`);
  }
  if (!reported.includes(version)) {
    fail(`${schemaEngine} is "${reported.trim()}", expected engine version ${version}.`);
  }
  console.log(`prisma-engines: query engine and schema engine for ${platform} load and match`);
}

main().catch((error) => fail(error.stack ?? String(error)));
