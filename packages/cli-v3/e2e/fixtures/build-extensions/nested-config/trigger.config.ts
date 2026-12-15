import { defineConfig } from "@trigger.dev/sdk/v3";

// A config below the project root, passed with --config: its directory is the project's
export default defineConfig({
  project: "<fixture project>",
  dirs: ["./src/trigger"],
  maxDuration: 3600,
  runtime: "bun",
});
