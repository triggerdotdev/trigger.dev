---
"trigger.dev": patch
---

`dev --branch` now receives run notifications for the branch's runs and, if the CLI exits unexpectedly, cancels the branch's active runs. Previously both acted on the default dev environment instead of the branch.
