---
area: webapp
type: fix
---

Requeue runs left stuck in Queued, holding a concurrency slot, when a worker failed while picking them up. Also stop a duplicate delivery of a run that is already starting from releasing its concurrency slot.
