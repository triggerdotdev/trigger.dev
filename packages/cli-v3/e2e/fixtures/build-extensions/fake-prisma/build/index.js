// Stands in for the prisma CLI at the path prismaExtension's commands run: records each call
// (generate, migrate, ...) and what it could see, instead of touching a database
const { writeFileSync } = require("node:fs");
const { join } = require("node:path");

const args = process.argv.slice(2);

writeFileSync(
  join(process.env.MARKER_DIR, `prisma-${args[0]}.json`),
  JSON.stringify({
    args,
    databaseUrl: process.env.DATABASE_URL ?? null,
    sawCliOnlyVariable: "ONLY_IN_CLI_ENV" in process.env,
    sawBuildEnvVariable: "ONLY_IN_BUILD_ENV" in process.env,
  })
);
