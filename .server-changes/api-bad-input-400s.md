---
area: webapp
type: fix
---

Requests with data nested too deeply to process, a delay or timeout too far in the future, or a body that can't be parsed now fail with a clear error message instead of a 500. This covers triggering and batch triggering, run metadata updates, rescheduling, schedules, deployments, environment variables, alert channels, waitpoint tokens, input streams, signals, and agent chat sessions and messages. Triggering a task and creating or updating an agent chat session also return a 400 for text containing a NUL character or an unpaired surrogate.
