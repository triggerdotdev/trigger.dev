---
"@trigger.dev/sdk": patch
"@trigger.dev/core": patch
"trigger.dev": patch
---

Use `machine()` from `@trigger.dev/sdk/preview` to give tasks their own image and default preset. Add apt packages or Containerfile instructions to customize the project image. Pass the result as the task's `machine` option to build its image at deploy time. Available only to early testers.
