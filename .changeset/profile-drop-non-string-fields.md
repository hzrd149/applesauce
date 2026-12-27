---
"applesauce-core": patch
---

Make `getProfileContent` drop text fields that are not strings, including `nip05` values that were converted to a string before.
