---
area: webapp
type: fix
---

A blocked MCP client stays blocked when it connects again from another local port, and a client that connects under a different name or address counts as a new one. A blocked client is no longer removed by the unused-client cleanup.
