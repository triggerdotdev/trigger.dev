---
area: webapp
type: fix
---

The MCP `get_limits` and `list_regions` tools now require the `read:environments` scope instead of `read:projects`. Connections with the default scopes need no action; if yours lacks it, reconnect the client and request `read:environments`.
