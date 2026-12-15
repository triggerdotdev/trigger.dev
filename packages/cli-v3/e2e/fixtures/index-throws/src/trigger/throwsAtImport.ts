import { task } from "@trigger.dev/sdk/v3";

// Runs when the file is imported, as a misconfigured client constructed at module load would
function connectAtLoad(): never {
  throw new Error("This task file throws when it is imported");
}

connectAtLoad();

export const throwsAtImport = task({
  id: "throwsAtImport",
  run: async () => {
    return { ok: true };
  },
});
