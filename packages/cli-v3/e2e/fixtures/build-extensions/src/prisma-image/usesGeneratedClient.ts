import { task } from "@trigger.dev/sdk/v3";
import { createRequire } from "node:module";
import { join } from "node:path";

// The client prisma generate wrote in the image, loaded at import as a prisma client is: a missing
// one fails the index step. Required from the image's /app, so the bundler leaves it to runtime.
const generated = createRequire(join(process.cwd(), "package.json"))("./generated/client.cjs");

export const usesGeneratedClient = task({
  id: "usesGeneratedClient",
  run: async () => {
    return { generated: generated.generated as boolean };
  },
});
