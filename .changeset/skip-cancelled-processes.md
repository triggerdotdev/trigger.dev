---
"trigger.dev": patch
---

With `processKeepAlive` on, a run no longer gets a process that is still being cancelled. Before, cancelling a run just as it finished could make the next run fail when that process stopped.
