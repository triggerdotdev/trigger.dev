---
"@trigger.dev/core": patch
---

Add helpers for checksummed API keys: the key keeps its `tr_` prefix and ends in a 6 character checksum, so a typo or a lookalike can be spotted without a server call.
