import { task } from "@trigger.dev/sdk/v3";

// Read when the file is imported, as a client constructed at module load would
const requiredAtLoad = process.env.REQUIRED_AT_LOAD;

if (!requiredAtLoad) {
  throw new Error("REQUIRED_AT_LOAD is not set");
}

export const needsEnvAtLoad = task({
  id: "needsEnvAtLoad",
  run: async () => {
    return { configured: requiredAtLoad.length > 0 };
  },
});
