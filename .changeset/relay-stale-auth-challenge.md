---
"applesauce-relay": patch
"applesauce-loaders": patch
---

Withhold queued AUTH events whose challenge or connection changed before sending, re-signing them in `authenticate()` and rejecting `auth()` with `RelayAuthChallengeStaleError`
