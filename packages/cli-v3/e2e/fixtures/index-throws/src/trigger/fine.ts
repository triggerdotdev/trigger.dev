import { task } from "@trigger.dev/sdk/v3";

export const fine = task({
  id: "fine",
  run: async () => {
    return { ok: true };
  },
});
