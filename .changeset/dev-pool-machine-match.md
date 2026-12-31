---
"trigger.dev": patch
---

With `processKeepAlive` on, `trigger dev` now only reuses a process for runs on the same machine size. Before, a run on a larger machine could get a process started for a smaller one and run out of memory.
