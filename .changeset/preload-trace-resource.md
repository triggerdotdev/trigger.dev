---
"trigger.dev": patch
---

Fix runs on a preloaded task process exporting their spans and logs without the environment, project and machine, so their traces showed only the root span and no logs.
