---
"@trigger.dev/core": patch
"@trigger.dev/sdk": patch
---

`envvars.create()`, `envvars.update()` and `envvars.upload()` accept an optional `availability: { runs, builds }` that sets whether a value is available in runs, in builds, or both, and `envvars.list()` and `envvars.retrieve()` return it. Runs get only values available in runs. Builds honor the setting for deploys made with this release of the CLI or later. Leaving it out keeps today's behavior: an existing value keeps its setting and a new one is available in both. Some values are always available in runs only, and the field is ignored for them. Servers older than this release ignore the field, and do not return it from `envvars.list()` or `envvars.retrieve()`.
