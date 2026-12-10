---
"@trigger.dev/core": patch
---

The Composio webhook setup prompt now tells coding agents to choose payload version V3, checks for the project's existing webhook subscription and updates it (with the user's OK) instead of creating a second one, and filters on `event.metadata.trigger_slug` instead of `event.type`, which is the same for every V3 trigger event.
