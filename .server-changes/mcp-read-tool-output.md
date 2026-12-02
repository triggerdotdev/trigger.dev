---
area: webapp
type: fix
---

Trigger.dev MCP tools give shorter, more consistent and more reliable answers. Deployment details, task lists and project lists for large accounts now fit in one response, and list_projects can be narrowed by organization or search text. Run statuses read the same way in every tool, limits show their unit, and a mistyped period or cursor is refused with a hint instead of returning nothing. trigger_task refuses a task that is not in the current version, start_agent_chat refuses an agent that does not exist, and a project reference that cannot be used now says how to find the right one. Run tags and long span details are handled more safely, and a run log download link checks access again when it is used. The health report calls telemetry stale after 15 minutes of silence instead of 5.
