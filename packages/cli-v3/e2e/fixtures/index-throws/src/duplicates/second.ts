import { task } from "@trigger.dev/sdk/v3";

export const second = task({
  id: "duplicated",
  run: async () => {
    return { from: "second" };
  },
});
