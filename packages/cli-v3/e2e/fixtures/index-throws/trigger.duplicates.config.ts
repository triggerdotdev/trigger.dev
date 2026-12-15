import { defineConfig } from "@trigger.dev/sdk/v3";

// Built with --config: two files define the same task id
export default defineConfig({
  project: "<fixture project>",
  dirs: ["./src/duplicates"],
  maxDuration: 3600,
});
