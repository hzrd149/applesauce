---
"applesauce-wallet-connect": patch
---

Only adopt a wallet service in `waitForService()` from a signed info event that echoes the auth URI `state`.
