---
"@trigger.dev/core": patch
---

`runs.retrieve()` returns a `buffer` field on a buffered task's run: its buffer key, how many items it collected, and when and why its window closed.
