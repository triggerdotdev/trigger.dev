---
area: webapp
type: feature
---

Secret Proxy only replaces a secret's placeholder in the request headers you allow for that secret, `Authorization` and `x-api-key` by default, so services that echo other request headers back can't return the real value to your task.
