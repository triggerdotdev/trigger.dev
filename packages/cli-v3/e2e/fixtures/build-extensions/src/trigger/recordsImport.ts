import { task } from "@trigger.dev/sdk/v3";
import { appendFileSync } from "node:fs";
import { join } from "node:path";

// Every process that imports this file records what it could see, when the test asks it to
if (process.env.MARKER_DIR) {
  appendFileSync(
    join(process.env.MARKER_DIR, "imports.jsonl"),
    `${JSON.stringify({ sawCliOnlyVariable: "ONLY_IN_CLI_ENV" in process.env })}\n`
  );
}

export const recordsImport = task({
  id: "recordsImport",
  run: async () => {
    return { ok: true };
  },
});
