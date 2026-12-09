---
"trigger.dev": patch
---

The `runs`, `report`, and `promote` commands now use your login token directly instead of fetching an environment secret key. The API checks permissions for the selected environment and branch.
