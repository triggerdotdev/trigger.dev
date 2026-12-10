// Run Prisma migrations against the dedicated archive database (completed runs). It owns its own
// migration history, so it is migrated independently of the control-plane and run-ops databases.
// Connects via RUN_ARCHIVE_DATABASE_URL, so migrations always target the configured archive.
//
// Usage: node scripts/migrate.mjs [deploy|status]   (defaults to deploy)
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const expand = (value) => value?.replace(/\$\{(\w+)\}/g, (_, k) => process.env[k] ?? "");

const subcommand = process.argv[2] === "status" ? "status" : "deploy";

const databaseUrl = expand(process.env.RUN_ARCHIVE_DATABASE_URL);

if (!databaseUrl) {
  // Installs without an archive never set it — safe no-op.
  console.log(
    `archive migrate ${subcommand}: RUN_ARCHIVE_DATABASE_URL is not set. ` +
      "No archive database configured — skipping."
  );
  process.exit(0);
}

console.log(`Running \`prisma migrate ${subcommand}\` against the configured archive database`);

const result = spawnSync("prisma", ["migrate", subcommand, "--schema", "prisma/schema.prisma"], {
  cwd: packageRoot,
  stdio: "inherit",
  env: {
    ...process.env,
    RUN_ARCHIVE_DATABASE_URL: databaseUrl,
  },
});

process.exit(result.status ?? 1);
