---
area: webapp
type: feature
---

Remote MCP can now be turned on for selected organizations, and self-hosted installs turn it on with the `hasRemoteMcp` feature flag. Organizations without it get a clear message from MCP tools and don't see the Access settings page. If you already run remote MCP with `MCP_SERVER_ENABLED`, turn on `hasRemoteMcp` globally or per organization after upgrading, or MCP tools will refuse organization calls.
