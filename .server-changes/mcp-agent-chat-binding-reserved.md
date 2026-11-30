---
area: webapp
type: fix
---

Session metadata updates now keep the `mcpBinding` key that MCP agent chats use. Creating or updating a session with metadata that sets or changes that key returns a 422 error.
