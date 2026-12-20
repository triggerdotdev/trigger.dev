---
"@trigger.dev/core": patch
---

Reject branch names that git itself rejects in `isValidGitBranchName`, such as names with consecutive dots, a trailing `.lock`, or a leading dash.
