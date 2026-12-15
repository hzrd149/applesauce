# applesauce-extra

## 7.5.1

### Patch Changes

- 2eb2278: Update the dependencies used by applesauce-extra and support group delivery with nostr-double-ratchet 0.0.190.
- 73a2f3b: Reduce temporary byte-buffer allocations when hashing nspam features.
- 295915e: Speed up NDR conversation summaries by reading messages and reactions from per-refresh scoped history records.
- Updated dependencies
  - applesauce-core@7.2.0

## 7.5.0

### Minor Changes

- 0504e9f: Require Kehto services 0.36, shell 0.36, runtime 0.31.1, and nip 0.8.1 as optional peer dependencies
- e2fe039: Add a `maxServerHints` option to the Kehto resource service that limits napplet Blossom server hints to 10 by default
- 69362cc: Plan relays for Kehto COMMON lookups and social actions so `createKehtoCommonService` works with shell permissions
- 3ae974c: Plan Kehto COUNT relays with `planCount` so `createKehtoCountService` counts only approved relays under shell permissions
- 4ab4036: Support Kehto shell `permissions` in `createKehtoHost` by admitting each napplet's granted domains and supplying default approval timers
- c162487: Plan Kehto LISTS mutations so `createKehtoListsService` works with shell permissions
- 8120155: Support Kehto planned OUTBOX execution in `createOutboxRouter` so napplets can read and publish with approved relay hints when the host enables `allowRelayHints` and shell permissions
- 7d69fef: Authorize each Blossom and HTTPS origin through Kehto's `authorizeNetwork` in `createResourceOptions` so resource fetches are approved under shell permissions
- 8399883: Plan Kehto uploads to the user's primary Blossom server so `createKehtoUploadService` works with shell permissions, without mirroring planned uploads

### Patch Changes

- 0504e9f: Apply the `createKehtoCvmService` `timeoutMs` option to napplet ContextVM requests and registry calls that set no timeout of their own
- 322e98a: Fix `createKehtoCvmService` silently dropping napplet `cvm.registry.*` messages
- bccc996: Fix `createKehtoCvmService` bypassing runtime permission checks and revocations for napplet ContextVM requests
- 322e98a: Throw a `RangeError` from `createKehtoCvmService` and `createCvmTransport` when `timeoutMs` is not an integer from 1 to 300000
- 44ea25a: Fix `createCvmTransport` ignoring napplet ContextVM cancellations and aborted request signals
- f0c59b4: Advertise the `receive` capability in the Kehto DM service status, matching Kehto's own DM adapters
- 3a9fcf6: Hide the host page URL from napplets by setting `referrerpolicy="no-referrer"` on iframes mounted by `createKehtoHost`
- 3a9fcf6: Call the `createKehtoHost` `onNappletRevoked` shell hook with reason `"host"` when an instance is destroyed by the application, a readiness timeout, or host destruction
- 2da4884: Fix `createKehtoHost` instances failing to send messages without services and breaking class-based service handlers
- 38d67b0: Fix Kehto identity service replies being dropped once the service is attached to a runtime
- 3f63248: Make `createOutboxRouter` direct queries, subscriptions and publishes add allowed relay hints to the planned relays instead of replacing them
- 40e1755: Stop sending Kehto outbox publishes to fallback relays for recipients without a relay list
- 8120155: Honor the napplet `timeoutMs` option in Kehto `outbox.query` requests
- 201266a: Route `createKehtoRelayPool` request events through the event store so they are verified and deduplicated like subscriptions

## 7.4.1

### Patch Changes

- 9ec5465: Keep the inbox `#p` and mailbox `authors` selectors on gift wrap and legacy message history downloads so relays that protect direct messages serve them

## 7.4.0

### Minor Changes

- bf47cc0: Add a `verifyEvent` option to `createCordnCoordinator` for faster transport signature checks.
- 98cf324: Add a `verifyEvent` option to `createNdrTransport` for faster envelope signature checks.

### Patch Changes

- bf47cc0: Verify each Cordn transport event once instead of again when the event store re-emits it.
- 53a352a: Check gift-wrap envelope signatures only through the receiver's event store instead of a second hard-coded check.
- cee796e: Check restored legacy message publications with the event store's verifier instead of a hard-coded check.
- 98cf324: Verify each NDR transport event once instead of again when it is re-filtered or re-emitted by the event store.

## 7.3.0

### Minor Changes

- 3c63867: Require `decrypt: true` for Kehto napplet decryption and DM service creation.
- c2da58d: Ignore napplet-supplied outbox relay hints unless the host sets `allowRelayHints: true`.

### Patch Changes

- 5b7f745: Update Kehto dependencies to the latest versions.
- 2323bc0: Update `nostr-double-ratchet` to 0.0.185 to prevent recipient-device metadata leaks from encrypted message envelopes.

## 7.2.0

### Minor Changes

- 19507f1: Return script-capable attachments as `application/octet-stream` unless `allowActiveContent` is enabled
- fdda04b: Limit `loadAttachment` downloads to the declared size or configurable `maxSize` (100 MiB by default)

### Patch Changes

- 027bd81: Avoid per-event timeout scheduling during gift-wrap and legacy message cache hydration
- b64ddbe: Prevent invalid saved processing records from blocking the gift-wrap inbox
- e40eadc: Enforce overridable host filtering and HTTPS without redirects for Kehto resource requests
- e466d74: Require an explicit host approval callback for Kehto event signing and DM sends
- 027bd81: Skip restoration timeout scheduling when legacy messages need no cache read

## 7.1.1

### Patch Changes

- e5c3c54: Add additive transport relays with `readRelays$` and wrapped-client relay status reporting.
- e5c3c54: Add custom envelope selection filters to `GiftWrapReceiver`.
- e5c3c54: Preserve unchanged live gift-wrap subscriptions when the relay set changes.
- 3a97699: Send authorized Kehto intent deliveries through the registered MessagePort instead of the iframe window.
- 3a97699: Observe Kehto MessagePort readiness after dispatch instead of listening for window-level readiness messages.
- 3a97699: Destroy hosted napplet instances when Kehto revokes their transport binding.
- 19911bd: Support custom emojis as public tags when sending and replying to legacy encrypted messages.
- 19911bd: Preserve custom emojis in encrypted NDR direct and group messages and their stored history.
- 19911bd: Accept reactive client-level emoji defaults for legacy, wrapped, and NDR messages with per-message overrides.
- 49fa432: Support custom emojis inside encrypted wrapped-message client sends and replies.

## 7.1.0

### Minor Changes

- fd4acc5: Add persistent conversation drafts with staged file storage and revision-safe handoff to message publication
- 907a959: Add a signer-backed Cordn coordinator client with isolated account and ephemeral ContextVM identities over the shared relay pool.
- fbdf7fb: Add `applesauce-extra/kehto` service constructors and a shell adapter for hosting napplets over shared application resources
- 6f484b8: Add an account-scoped `GiftWrapReceiver` for cache-first inbox processing with shared reactive outcomes
- abfbc98: Add Kehto NIP-17 and NIP-04 messaging protocols with store-backed history and configurable client ownership
- 0253126: Add `createNdrMessageProtocol` for app-owned or protocol-owned NDR messaging clients in Kehto
- 7c888b6: Expose every module under `applesauce-extra/kehto/services/` as its own import path.
- a87e312: Add standalone legacy inbox and conversation receivers backed by a shared NIP-04 message decryptor
- fd4acc5: Add optional key/value persistence with restoration and discard of unpublished legacy conversation messages.
- a87e312: Add paginated legacy and wrapped conversation discovery with in-memory and IndexedDB conversation index stores
- a4f5040: Add account-scoped legacy and wrapped messaging clients with persistent decryption caching, relay authentication, and client-owned draft cleanup
- 374feac: Add `NdrMessagesClient` for double-ratchet direct chats, groups, and app-key device management at `applesauce-extra/messages/ndr`.
- 907a959: Add standalone NDR transport hooks with shared relay connections, verified event caching, and optional owner signing
- a4f5040: Add legacy conversations with explicit history loading, live watching, cached previews, and prepared message publication
- 73466cf: Add an optional Kehto browser host for running verified napplets
- 24ad6e9: Add composable Kehto ContextVM services with isolated per-window transports over a shared relay pool
- 056038e: Add wrapped conversations with caller-owned filtered queries over a shared rumor store and recipient-bound sending with explicit expiration

### Patch Changes

- 19a10c5: Allow ContextVM SDK 0.14.3 alongside the previously supported 0.13.10 release
- 600af2b: Deprecate the `Vertex` client and its related exports in favor of `OpenRanking` with the `https://ranking.vertexlab.io` provider.
- 19a10c5: Update runtime dependencies to their latest stable releases
- Updated dependencies
  - applesauce-core@7.1.0

## 7.0.0

### Minor Changes

- 48e431c: Add `applesauce-extra/nspam`, `/vertex`, `/primal`, `/open-ranking` and `/remote-monitor-relay-liveness` entry points so each module can be imported on its own
- 5dac2ce: Add a `staleAsOffline` option that treats reports active NIP-66 monitors stopped refreshing as offline.
- f816ca8: Add monitor-backed relay liveness with trusted publishers, expiring observations, and explicit negative consensus.
- 48e431c: Add `NspamClassifier` and the `filterSpam` operator for hiding reply spam with the on-device nspam model

### Patch Changes

- 0028a38: Avoid reparsing relay URLs for each monitor observation
- Updated dependencies
  - applesauce-core@7.0.0

## 6.2.0

### Minor Changes

- 054e7c4: Add `OpenRanking` client for searching profiles on an Open Ranking provider with optional Nostr Web Token authentication

### Patch Changes

- 9b5928e: Cache the `OpenRanking` Nostr Web Token so scoring many pubkeys only requests a single signature until the token expires
- Updated dependencies
  - applesauce-core@6.2.0

## 6.0.0

### Patch Changes

- Updated dependencies
  - applesauce-core@6.0.0

## 5.0.0

### Patch Changes

- Updated dependencies
  - applesauce-core@5.0.0

## 4.1.0

### Minor Changes

- 220b4b5: Add `Vertex` class
- 220b4b5: Add `PrimalCache` class

### Patch Changes

- ae2ec5c: Fix primal user search returning non events
- ae2ec5c: Fix vertex authenticating multiple times
- Updated dependencies
  - applesauce-core@4.1.0
  - applesauce-relay@4.1.0
  - applesauce-signers@4.1.0
