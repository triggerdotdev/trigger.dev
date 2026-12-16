---
"@trigger.dev/sdk": patch
---

Fix `session.in.wait()` failing the run, or returning a different type, when the waking record's data is a string. A plain-text record such as `hello` threw `SyntaxError: ... is not valid JSON`, and a string like `"123"` came back as the number `123`. `wait()` and the suspend phase of `waitWithIdleTimeout()` now return the same value `once()` does: a record whose body is a JSON-encoded string comes back as that string rather than a parsed object, and an empty record comes back as `""` rather than `undefined`.
