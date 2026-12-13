---
"@trigger.dev/core": patch
---

Snapshots returned by the worker API now include the `runnerId` of the runner an attempt was started for, and keep it while the run is blocked on a waitpoint and after it continues. A supervisor can use it to tell whether an executing attempt belongs to its own runner.
