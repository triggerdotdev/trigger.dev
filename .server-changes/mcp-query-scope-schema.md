---
area: webapp
type: fix
---

The remote MCP `query` and `run_dashboard_query` tools no longer advertise the `project` and `organization` scopes, which were always refused.
