---
"@trigger.dev/sdk": patch
---

`ai.toolExecute()` now omits parent chat metadata (`chatId`, `turn`, `clientData`, `chat.local` values, and tool `context`) when given a task with `sandbox` enabled, so ambient parent state is not sent into a sandboxed microVM. Inside a sandbox tool run, `ai.toolCallId()` still returns the call ID from the run's `toolCallId:<id>` tag, while `ai.chatContext()` returns `undefined` and `chat.local` values are not hydrated. `ai.toolExecute()` also skips triggering a child run when the tool call's `abortSignal` is already aborted.
