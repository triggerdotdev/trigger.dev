---
"@trigger.dev/core": patch
---

Fix the task logger dropping log fields when two properties reference the same object. `flattenAttributes` kept every object it had visited for the whole call, so the second reference was emitted as `$@circular((` and its fields were lost. It now tracks only the current ancestor chain: shared objects are flattened under every prefix, while true cycles still produce the circular sentinel.
