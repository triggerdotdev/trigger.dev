---
area: webapp
type: improvement
---

Keep logs search entries in ClickHouse for 37 days instead of 90, in line with task event retention, which lowers ClickHouse disk use. The logs page already shows at most 30 days, so search results don't change.
