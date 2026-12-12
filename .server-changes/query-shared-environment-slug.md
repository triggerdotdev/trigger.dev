---
area: webapp
type: fix
---

Query filters on `environment` that name a slug several environments share (such as `prod` across projects, or `dev` across members) now match all of them at project and organization scope, instead of only one.
