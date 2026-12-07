---
area: webapp
type: fix
---

Helm chart: several webapp replicas now start on any node, large payloads work with the bundled object store, and external S3 can use the pod's AWS credentials instead of access keys. A Postgres `existingSecret` no longer needs a direct URL key.
