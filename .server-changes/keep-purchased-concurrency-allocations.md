---
area: webapp
type: fix
---

Concurrency you've allocated to your environments is no longer reset when your plan or billing changes. If you lower your purchased concurrency, allocations come off preview and staging first, then production.
