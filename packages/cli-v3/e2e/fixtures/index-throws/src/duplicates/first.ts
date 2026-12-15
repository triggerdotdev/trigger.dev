import { task } from "@trigger.dev/sdk/v3";

export const first = task({
  id: "duplicated",
  run: async () => {
    return { from: "first" };
  },
});
