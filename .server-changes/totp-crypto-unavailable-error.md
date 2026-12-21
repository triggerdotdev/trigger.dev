---
area: webapp
type: fix
---

Authenticator (TOTP) MFA no longer returns a 500 when the server's crypto runtime refuses HMAC-SHA1, such as Node in FIPS mode with a provider that excludes it. The login and setup pages now say authenticator codes can't be verified and suggest a recovery code, and the cause is logged at `error`.
