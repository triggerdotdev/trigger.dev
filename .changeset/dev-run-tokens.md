---
"trigger.dev": patch
"@trigger.dev/core": patch
---

`trigger dev` now gives each run attempt a short-lived run token and refreshes it while the run is active, as deployed runs do. When an environment has root key injection disabled, dev tasks get only the run token and never receive the CLI's own key.
