---
area: webapp
type: improvement
---

Keep ClickHouse task and platform metrics for 37 days instead of 60, which is still longer than the 30 days the dashboard lets you query. Metrics already stored age out on their own, and the migration doesn't rewrite any existing data.
