---
"@trigger.dev/core": patch
---

Fix run metadata changes made while a flush request was in flight disappearing from `metadata.get()` when that flush's response arrived. The response no longer overwrites newer queued changes, so a later change back to the flushed value is also sent instead of being skipped.
