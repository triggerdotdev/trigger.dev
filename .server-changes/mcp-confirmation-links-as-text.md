---
area: webapp
type: improvement
---

An MCP connection can ask for write confirmation links as plain text with the `X-Trigger-Confirmation: text` header or the `?confirmation=text` URL parameter, and the confirmation message states how long the link is valid.
