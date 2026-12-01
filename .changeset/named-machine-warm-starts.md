---
"@trigger.dev/core": patch
"trigger.dev": patch
---

Runs on a named machine (`machine()`) can warm start again. A runner on a machine's image now only takes runs for that same machine, so warm starts no longer have to be turned off for those runs.
