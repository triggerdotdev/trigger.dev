import { defineConfig } from "@trigger.dev/sdk/v3";
import { cp } from "node:fs/promises";
import { join } from "node:path";

// For `build --image`: the commands prismaExtension adds, run by the real prisma CLI from the
// registry inside the image, on a schema whose generator stands in for prisma-client-js
// (prisma-image/generator.cjs) and needs the --env-file's DATABASE_URL
export default defineConfig({
  project: "<fixture project>",
  dirs: ["./src/prisma-image"],
  maxDuration: 3600,
  build: {
    extensions: [
      {
        name: "PrismaExtension",
        async onBuildComplete(context, manifest) {
          await cp(join(context.workingDir, "prisma-image"), join(manifest.outputPath, "prisma"), {
            recursive: true,
          });
          context.addLayer({
            id: "prisma",
            dependencies: { prisma: "6.14.0" },
            commands: [
              "node node_modules/prisma/build/index.js migrate deploy",
              "node node_modules/prisma/build/index.js generate --schema=./prisma/schema.prisma",
            ],
            // What prismaExtension copies into build.env for the image build
            build: { env: { DATABASE_URL: "set-by-the-extension" } },
          });
        },
      },
    ],
  },
});
