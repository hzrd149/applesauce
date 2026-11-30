---
"applesauce-relay": minor
---

Reject relay operations with a `RelayConnectionClosedError` carrying the close code, reason, and `wasClean` instead of a raw `CloseEvent` when the socket closes
