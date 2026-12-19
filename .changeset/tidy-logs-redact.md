---
"@trigger.dev/core": minor
"trigger.dev": minor
---

Add `telemetry.logProcessors` to `defineConfig`, mirroring `telemetry.spanProcessors` for logs. User log processors run before Trigger.dev's internal `/v1/logs` exporter and any external `logExporters`, so log records can be redacted in `onEmit` before they leave the worker. Errors thrown by a user processor are reported to the OTel error handler instead of failing the logging call.
