---
"@trigger.dev/core": patch
"trigger.dev": patch
---

The deployed run worker's warmup mode (`--trigger-warmup`) no longer exports spans, logs or metrics and runs none of the project's span processors, so its telemetry opens no network connections while it primes a snapshot.
