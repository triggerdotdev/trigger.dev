import { defineConfig } from "@trigger.dev/sdk/v3";

export default defineConfig({
  project: "<fixture project>",
  dirs: ["./src/trigger"],
  maxDuration: 3600,
  build: {
    extensions: [
      // Adds the commands prismaExtension({ migrate: true }) adds, in its order, plus one more.
      // The prisma they run is a fake that records each call (fake-prisma/build/index.js).
      {
        name: "PrismaExtension",
        onBuildComplete(context) {
          context.addLayer({
            id: "prisma",
            dependencies: { prisma: `file:${context.workingDir}/fake-prisma` },
            commands: [
              "node node_modules/prisma/build/index.js migrate deploy",
              "node node_modules/prisma/build/index.js generate --schema=./prisma/schema.prisma ",
              "node scripts/codegen.js --api-key=fixture-value",
            ],
            // What prismaExtension copies into build.env for the image build: generate never sees it
            build: { env: { ONLY_IN_BUILD_ENV: "set" } },
          });
        },
      },
      // Stands in for syncEnvVars(), which `build` recognizes by its name: the fixture doesn't
      // install @trigger.dev/build
      { name: "SyncEnvVarsExtension" },
    ],
  },
});
