# applesauce-signer

## 7.4.0

### Minor Changes

- 2ec648c: Make `ExtensionSigner` bind to the first pubkey it gets and reject events signed after the user switches accounts in the extension
- 2ec648c: Add `ExtensionSigner.SUPPORTED` getter to check if a NIP-07 extension is injected
- 2ec648c: Add `PasskeySigner` that derives a nostr key from a passkey using the WebAuthn PRF extension

### Patch Changes

- 2ec648c: Fix `NostrConnectSigner.logout` not sending the logout request for sessions restored from storage
- Updated dependencies
  - applesauce-core@7.2.0

## 7.3.0

### Minor Changes

- ebdefcf: Add a `verifyEvent` constructor option and static default to `ExtensionSigner`, `AndroidNativeSigner`, `SerialPortSigner`, and `AmberClipboardSigner`.

## 7.2.0

### Minor Changes

- e7ab168: Add configurable event verification to NostrConnectSigner and NostrConnectProvider through constructor options, static defaults, and writable instance hooks.

## 7.1.0

### Patch Changes

- 940195d: Redact secrets and sensitive content from NIP-46 debug logs.
- b4ab677: Redact key material from `SerialPortSigner` debug logs
- 19a10c5: Update runtime dependencies to their latest stable releases
- Updated dependencies
  - applesauce-core@7.1.0

## 7.0.1

### Patch Changes

- 3f551df: Replace the optional native signer dependency with `capacitor-plugin-nostr-signer` and support its public key response.

## 7.0.0

### Minor Changes

- 3f0d362: Add an `autoSwitchRelays` option to `NostrConnectSigner` that sends `switch_relays` after connecting.
- 3f0d362: Add a `metadata` option to `NostrConnectSigner` that sends client metadata with `connect` requests.
- 3f0d362: Add a `timeout` option to `NostrConnectSigner.logout` that limits how long it waits for the remote signer to acknowledge.
- 3f0d362: Add a `timeout` option to `NostrConnectSigner` that rejects requests the remote signer never answers.
- b432e68: Add SeedWordsSigner for deriving NIP-06 signing keys from validated BIP-39 seed words.

### Patch Changes

- 4441639: Seed `AndroidNativeSigner` with the persisted pubkey so relaunching an app does not re-prompt the signer app for `getPublicKey`.
- 981e632: Fix `NostrConnectSigner.switchRelays` ignoring JSON-stringified relay lists and hanging on `null` results.
- db105f3: Stop `NostrConnectProvider` from remembering every request id for the life of the provider
- 3f0d362: Cache the user pubkey returned by `get_public_key` in `NostrConnectSigner`.
- 3f0d362: Stop `NostrConnectSigner.fromNbunksec` from sending a new `connect` request for a stored session.
- 3f0d362: Reject `NostrConnectSigner` requests when publishing fails or the signer is closed instead of hanging forever.
- 3f0d362: Require the `nostrconnect://` secret in the remote signer's connect response and stop accepting `"ack"`.
- 3f0d362: Fix `NostrConnectSigner` re-sending `connect` with a used secret when resuming an established session.
- ab42e42: Reject error responses during client-initiated NIP-46 pairing ([#97](https://github.com/hzrd149/applesauce/pull/97), thanks [@sh1ftred](https://github.com/sh1ftred)).
- f5c7be3: Speed up repeated NIP-44 encryption and decryption in `PrivateKeySigner` and `PasswordSigner` by caching conversation keys
- 9c6b6e4: Skip signature verification for Nostr Connect events from authors other than the configured remote signer
- Updated dependencies
  - applesauce-core@7.0.0

## 6.2.3

### Patch Changes

- fcbd4f9: Fix `NostrConnectSigner.switchRelays` ignoring JSON-stringified relay lists and hanging on `null` results.

## 6.2.2

### Patch Changes

- d654349: Replace the `@sandwichfarm/encoded-entities` dependency with a built-in nbunksec helper

## 6.2.0

### Minor Changes

- b08ce94: Add nbunksec import and export helpers for NIP-46 remote signer sessions.
- 9adfe05: Add support for the NIP-46 `logout` request to `NostrConnectProvider` to end a client session with an optional `onLogout` callback
- cd13ce5: Rename the NIP-46 `secret` fields to `connectSecret` for the `nostrconnect://` flow and `bunkerSecret` for the `bunker://` flow, keeping `secret` as a deprecated alias.
- 9adfe05: Add `logout` method to `NostrConnectSigner` to notify the remote signer that the session is ending before closing the connection

### Patch Changes

- e2c7799: Upgrade Noble and Scure crypto dependencies to their latest major versions.
- Updated dependencies
  - applesauce-core@6.2.0

## 6.0.1

### Patch Changes

- 9531f51: Fix typo in Permission enum: get_pubic_key -> get_public_key

## 6.0.0

### Patch Changes

- Updated dependencies
  - applesauce-core@6.0.0

## 5.2.0

### Minor Changes

- 5f152fc: Add `AndroidNativeSigner` that depends on `nostr-signer-capacitor-plugin`

### Patch Changes

- Updated dependencies
  - applesauce-core@5.2.0

## 5.1.0

### Minor Changes

- 0cdd0ed: Add support for `switch_relays` and `ping` methods on nostr connect remote signer

### Patch Changes

- Updated dependencies
  - applesauce-core@5.1.0

## 5.0.0

### Minor Changes

- d788f94: Remove `@noble/hashes` and `@scure/base` dependency
- 6596b3d: Remove direct `nostr-tools` dependency

### Patch Changes

- Updated dependencies
  - applesauce-core@5.0.0

## 4.2.0

### Patch Changes

- 872115f: Verify `ExtensionSigner` and `NostrConnectSigner` return hex pubkey for `getPublicKey`
- Updated dependencies
  - applesauce-core@4.2.0

## 4.1.0

### Minor Changes

- 686176d: Rename `SimpleSigner` to `PrivateKeySigner` and keep old exports

### Patch Changes

- Updated dependencies
  - applesauce-core@4.1.0

## 4.0.0

### Minor Changes

- f8fd5ec: Bump `nostr-tools` to `2.17`

### Patch Changes

- 2d31507: fix `applesauce-signers` not exposing helpers
- Updated dependencies
  - applesauce-core@4.0.0

## 3.1.0

### Minor Changes

- 3ede999: Bump `nostr-tools` to `2.15`

### Patch Changes

- e6d5613: Fix nostr connect signers not reconnecting to relays
- 5285ee8: Fix `NostrConnectProvider` requiring secret on reconnect
- Updated dependencies
  - applesauce-core@3.1.0

## 3.0.0

### Major Changes

- 7b469b5: Remove `getRelays` method since its not longer listed in NIP-07
- 7b469b5: Remove syncronus API on some signers and accounts. every method now returns a Promise

### Minor Changes

- 4728e12: Add `NostrConnectProvider` class for the "remote signer" part of NIP-46
- 4728e12: Add `pool` option for nostr connect signer and provider to make it easier to use with `applesauce-relay`

### Patch Changes

- Updated dependencies
  - applesauce-core@3.0.0

## 2.0.0

### Minor Changes

- 82c7703: add `SimpleSigner.fromPrivateKey` static method
- c1f8f28: Allow `NostrConnectSigner.subscriptionMethod` to return `Observable<NostrEvent|string>` for better compatabilitiy with `applesauce-relay`
- 82c7703: Add `PasswordSigner.fromNcryptsec` static method
- c1f8f28: Allow `NostrConnectSigner.publishMethod` to return an `Observable<any>` for better compatabilitiy with `applesauce-relay`
- 82c7703: Add `PasswordSigner.fromPrivateKey` static method
- 324b960: Bump `nostr-tools` to 2.13
- c290264: Allow an `AbortSignal` to be passed into `NostrConnectSigner.waitForSigner`
- 82c7703: Add `ReadonlySigner.fromPubkey` method

### Patch Changes

- 29d5350: Make `NostrConnectSigner.close` cancel `.waitForSigner()` promise
- Updated dependencies
  - applesauce-core@2.0.0

## 1.2.0

### Patch Changes

- ed6ad27: Fix nostr-connect signer `publishMethod` expecting `Promise<void>` instead of `Promise<any>`
- Updated dependencies
  - applesauce-core@1.2.0

## 1.0.0

### Major Changes

- 40debfd: Update nostr connect signer to use observable like interface

### Patch Changes

- Updated dependencies
  - applesauce-core@1.0.0

## 0.12.0

### Minor Changes

- 0867a50: Cache the pubkey on `ExtensionSigner`

### Patch Changes

- fbaa2ab: Fix nostr connect signer not rejecting with Error
- Updated dependencies
  - applesauce-core@0.12.0

## 0.11.0

### Minor Changes

- e21a7b1: Switch Nostr Connect signer to use NIP-44 encryption by default
- 7ff73b8: Add `restore` method to `SerialPortSigner`
- e21a7b1: Remove dependency on `applesauce-net`

### Patch Changes

- 1c35f41: Add `require` support in node v22
- Updated dependencies
  - applesauce-core@0.11.0

## 0.10.0

### Minor Changes

- 81a6174: Add `ExtensionSigner` signer
- 82d68bb: Add `ReadonlySigner` signer

### Patch Changes

- 26264fc: Bump nostr-tools package
- Updated dependencies
  - applesauce-core@0.10.0
  - applesauce-net@0.10.0

## 0.9.0

### Minor Changes

- 493aee0: Bump `nostr-tools` to `2.10`
- 9e08fa3: Add `NostrConnectSigner.fromBunkerURI` method

### Patch Changes

- Updated dependencies
  - applesauce-core@0.9.0
  - applesauce-net@0.9.0

## 0.8.0

### Minor Changes

- 0dae7f5: Add nostr-connect signer

### Patch Changes

- Updated dependencies
  - applesauce-core@0.8.0
  - applesauce-net@0.8.0

## 0.7.0

### Patch Changes

- Updated dependencies
  - applesauce-core@0.7.0

## 0.6.0

### Patch Changes

- Updated dependencies
  - applesauce-core@0.6.0

## 0.5.0

### Patch Changes

- Updated dependencies
  - applesauce-core@0.5.0
