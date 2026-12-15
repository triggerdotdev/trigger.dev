import { task } from "@trigger.dev/sdk/v3";

export const nested = task({
  id: "nested",
  run: async () => {
    return { ok: true };
  },
});
