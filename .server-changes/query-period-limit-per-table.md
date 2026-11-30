---
area: webapp
type: fix
---

Queries now apply your plan's query period limit to every table of your data they read, and queries without a table, such as `SELECT 1`, now run.
