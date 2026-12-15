import { defineConfig } from "@trigger.dev/sdk/v3";

export default defineConfig({
  project: "<fixture project>",
  dirs: ["./src/trigger"],
  maxDuration: 3600,
  build: {
    extensions: [
      {
        name: "BrokenExtension",
        onBuildComplete() {
          throw new Error("The extension broke on purpose");
        },
      },
    ],
  },
});
