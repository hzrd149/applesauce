# applesauce-wallet-connect

## 7.2.1

### Patch Changes

- ab68b16: Restore the wallet-connect types subpath with connection method type exports.
- Updated dependencies
  - applesauce-core@7.3.0

## 7.2.0

### Minor Changes

- b8ce341: Add the NWC-08 `state` parameter to `nostr+walletauth` URIs and echo it in the `WalletService` info event.
- 65154c4: Add a `verifyEvent` option and static default to `WalletConnect` and `WalletService` for faster signature checks.

### Patch Changes

- b8ce341: Only adopt a wallet service in `waitForService()` from a signed info event that echoes the auth URI `state`.
- b8ce341: Fix `WalletService` info events missing the `encryption`, `notifications`, and client `p` tags.

## 7.1.0

### Patch Changes

- 19a10c5: Update runtime dependencies to their latest stable releases
- Updated dependencies
  - applesauce-common@7.1.0
  - applesauce-core@7.1.0

## 7.0.0

### Patch Changes

- df9fe3a: Bound wallet requests through encryption negotiation and release pending negotiation subscriptions when the request times out ([#94](https://github.com/hzrd149/applesauce/pull/94), thanks [@sh1ftred](https://github.com/sh1ftred)).
- 593e668: Fix `waitForPaid()` timer handling so invoices without an expiry do not reject immediately and far-future expiry delays stay within Node's 32-bit limit.
- f5c7be3: Speed up NIP-44 request encryption in `WalletConnect` by caching conversation keys
- df9fe3a: Reject waiting for an unknown wallet service when the supplied abort signal is already aborted ([#94](https://github.com/hzrd149/applesauce/pull/94), thanks [@sh1ftred](https://github.com/sh1ftred)).
- 06904f4: `getWalletNotification` now returns undefined when the notification content is not valid JSON instead of throwing.
- Updated dependencies
  - applesauce-common@7.0.0
  - applesauce-core@7.0.0

## 6.2.0

### Minor Changes

- 96c0609: Add `WalletConnect.waitForPaid` method to make it easier to wait for an invoice to be paid
- 96c0609: Add `waitForPaid` to wait for generated invoices to settle or expire

### Patch Changes

- e2c7799: Upgrade Noble and Scure crypto dependencies to their latest major versions.
- Updated dependencies
  - applesauce-common@6.2.0
  - applesauce-core@6.2.0

## 6.0.0

### Minor Changes

- 0d02fcb: Add `WalletConnect.connectURI` property to easily access existing connect URI

### Patch Changes

- Updated dependencies
  - applesauce-core@6.0.0
  - applesauce-common@6.0.0

## 5.0.1

### Patch Changes

- 360e4cd: Fix incorrectly defaulting to nip-44 encryption when missing "encryption" tag
- 360e4cd: Fix request parsing error causing connection to close

## 5.0.0

### Minor Changes

- 6596b3d: Remove direct `nostr-tools` dependency

### Patch Changes

- Updated dependencies
  - applesauce-common@5.0.0
  - applesauce-core@5.0.0

## 4.1.0

### Minor Changes

- 1e5e1eb: Support custom methods in `WalletConnect` and `WalletService` classes
- 5769b74: Add `acceptRelayHint` to `WalletConnect` and enable by default
- 5769b74: Add `overrideRelay` option to `WalletService.fromAuthURI`

### Patch Changes

- Updated dependencies
  - applesauce-core@4.1.0

## 4.0.0

### Major Changes

- 49e6c44: Rename all `isLocked` methods to `isUnlocked` for type casting

### Minor Changes

- f8fd5ec: Bump `nostr-tools` to `2.17`

### Patch Changes

- Updated dependencies
  - applesauce-core@4.0.0
  - applesauce-factory@4.0.0

## 3.1.0

### Minor Changes

- 3ede999: Bump `nostr-tools` to `2.15`

### Patch Changes

- e6d5613: Fix wallet classes not reconnecting to relays
- Updated dependencies
  - applesauce-core@3.1.0
  - applesauce-factory@3.1.0

## 3.0.0

### Minor Changes

- f2706a0: Add `WalletService` class
- b7575d4: Add support for `nostr+walletauth://` URIs
- f2706a0: Add `WalletConnect` class

### Patch Changes

- Updated dependencies
  - applesauce-core@3.0.0
  - applesauce-factory@3.0.0
