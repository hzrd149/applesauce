---
"applesauce-relay": patch
---

Make `Relay.sync` add the relay to the seen relays of local events it already has, so `getSeenRelays` stays accurate when a negentropy sync transfers nothing.
