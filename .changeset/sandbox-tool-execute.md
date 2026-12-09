---
"@trigger.dev/sdk": patch
---

`ai.toolExecute()` now omits parent chat metadata (`chatId`, `turn`, `clientData`, `chat.local` values, and tool `context`) when given a task with `sandbox` enabled, so ambient parent state is not sent into a sandboxed microVM. It also skips triggering a child run when the tool call's `abortSignal` is already aborted.
