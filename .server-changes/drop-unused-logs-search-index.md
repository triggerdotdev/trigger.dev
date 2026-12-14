---
area: webapp
type: improvement
---

Drop an unused index from the logs search table in ClickHouse, which lowers disk use and the work done on every insert and merge. Search results don't change.
