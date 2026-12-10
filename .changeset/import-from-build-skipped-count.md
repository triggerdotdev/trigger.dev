---
"@trigger.dev/core": patch
---

The environment variable import request accepts `fromBuild`, and its response gives `skippedCount`. An import marked as coming from a build skips existing variables that builds cannot read and reports how many it skipped. When parent variables are sent, the response also says whether they were imported (`parentSucceeded`).
