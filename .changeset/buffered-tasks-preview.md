---
"@trigger.dev/sdk": patch
"@trigger.dev/core": patch
---

Add buffered tasks to `@trigger.dev/sdk/preview`: a task that collects triggers over a time or count window and runs once with the array of payloads. They're in preview and need to be enabled for your organization. Run tokens can buffer items too.

```ts
import { buffer } from "@trigger.dev/sdk/preview";
import { z } from "zod";

export const embedItems = buffer.task({
  id: "embed-items",
  schema: z.object({ id: z.string() }),
  buffer: { maxItems: 100, maxDelay: "10s" },
  run: async (items) => {
    // one run per window, with every item it collected
  },
});

await embedItems.trigger({ id: "item_1" });
```
