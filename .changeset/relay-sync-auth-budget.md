---
"applesauce-relay": patch
---

Stop `sync()` from failing when concurrent transfers are refused together by giving each operation its own consecutive `authRetries` and sharing one auth phase across simultaneous refusals
