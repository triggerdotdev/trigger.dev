---
area: webapp
type: fix
---

Chat session streams no longer include a turn refresh token; clients renew session tokens through their own server, so a viewer given a fixed token stops when it expires.
