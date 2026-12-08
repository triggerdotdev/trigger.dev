---
"@trigger.dev/sdk": patch
"@trigger.dev/core": patch
---

`sandbox` and machines from `machine()` are now accepted by `task()`, `schemaTask()` and `schedules.task()` from `@trigger.dev/sdk`, and by `chat.agent()` and `chat.customAgent()` from `@trigger.dev/sdk/ai`, so a whole chat agent can run in a sandbox. Both are in preview and need to be enabled for your organization. The `task`, `schemaTask` and `schedules` exports of `@trigger.dev/sdk/preview` keep working and are deprecated.

```ts
import { chat } from "@trigger.dev/sdk/ai";

export const codingAgent = chat.agent({
  id: "coding-agent",
  sandbox: { scopes: "basic", envVars: ["ANTHROPIC_API_KEY"] },
  run: async ({ messages, signal }) => streamText({ model, messages, abortSignal: signal }),
});
```

The `basic` sandbox scope now also covers what a chat agent needs on its own session: resuming, keeping its transcript, and moving to a new version.
