---
"@trigger.dev/sdk": patch
---

`chat.customAgent` and `chat.createSession` loops can now hold Head Start tool calls that need approval: pass the `tools` (and AI SDK 7's `toolApproval`) you give your `streamText` to `consumeHandover`, `chat.createSession` or `applyHandover`. `chat.createSession` now also continues the same assistant message when the client answers a tool call, as `chat.agent` does, so save replies by message id.
