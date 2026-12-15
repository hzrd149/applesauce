# applesauce-accounts

## 7.2.0

### Minor Changes

- 2ec648c: Add `PasskeyAccount` that saves only the passkey id and restores locked
- 2ec648c: Add `AccountManager.persistPlaintextKeys` option to keep private key and seed word accounts out of saved state

### Patch Changes

- Updated dependencies
  - applesauce-signers@7.4.0
  - applesauce-core@7.2.0

## 7.1.0

### Minor Changes

- 18ce1a5: Avoid public-key discovery during factory stamping and action context creation when an account supplies its known identity through `getKnownPublicKey()`.

### Patch Changes

- 19a10c5: Update runtime dependencies to their latest stable releases
- Updated dependencies
  - applesauce-core@7.1.0
  - applesauce-signers@7.1.0

## 7.0.2

### Patch Changes

- ed67030: Remove the direct Capacitor signer plugin dependency from `AndroidNativeAccount` and use `AndroidNativeSigner` instead.

## 7.0.0

### Minor Changes

- b432e68: Add SeedWordsAccount with seed-word creation and derived-key persistence.

### Patch Changes

- b590655: Prevent aborted queued operations from reaching the signer after the queue resets
- 6e4479e: Release account queue abort listeners when operations settle
- 4441639: Restore the persisted `id` and metadata of `AndroidNativeAccount` when rehydrating from JSON.
- 4441639: Seed `AndroidNativeSigner` with the persisted pubkey so relaunching an app does not re-prompt the signer app for `getPublicKey`.
- Updated dependencies
  - applesauce-signers@7.0.0
  - applesauce-core@7.0.0

## 6.2.0

### Patch Changes

- b08ce94: Persist the NIP-46 `bunkerSecret` for remote signer sessions in serialized accounts.
- Updated dependencies
  - applesauce-signers@6.2.0
  - applesauce-core@6.2.0

## 6.0.0

### Patch Changes

- Updated dependencies
  - applesauce-core@6.0.0
  - applesauce-signers@6.0.0

## 5.2.0

### Minor Changes

- 5f152fc: Add `AndroidNativeAccount` that depends on `nostr-signer-capacitor-plugin`

### Patch Changes

- Updated dependencies
  - applesauce-signers@5.2.0
  - applesauce-core@5.2.0

## 5.1.0

### Patch Changes

- 12c906a: Fix required typescript generic types on accounts
- Updated dependencies
  - applesauce-core@5.1.0
  - applesauce-signers@5.1.0

## 5.0.0

### Minor Changes

- 4f749e1: Remove `@noble/hashes` dependency
- 6596b3d: Remove direct `nostr-tools` dependency

### Patch Changes

- Updated dependencies
  - applesauce-signers@5.0.0
  - applesauce-core@5.0.0

## 4.1.0

### Minor Changes

- 686176d: Add `AccountManager.deserialize` for creating accounts without `AccountManager` instance
- 686176d: Rename `SimpleAccount` to `PrivateKeyAccount` and keep old exports

### Patch Changes

- Updated dependencies
  - applesauce-core@4.1.0
  - applesauce-signers@4.1.0

## 4.0.0

### Minor Changes

- f8fd5ec: Bump `nostr-tools` to `2.17`

### Patch Changes

- Updated dependencies
  - applesauce-core@4.0.0
  - applesauce-signers@4.0.0

## 3.1.0

### Minor Changes

- 3ede999: Bump `nostr-tools` to `2.15`

### Patch Changes

- Updated dependencies
  - applesauce-signers@3.1.0
  - applesauce-core@3.1.0

## 3.0.0

### Major Changes

- 7b469b5: Remove `getRelays` method since its not longer listed in NIP-07
- 7b469b5: Remove syncronus API on some signers and accounts. every method now returns a Promise

### Minor Changes

- bf00100: Verify event id matches on all `signEvent` calls
- 0a34c73: Add `ExtensionAccount.fromExtension` static method

### Patch Changes

- 7b469b5: Fix `PasswordAccount` not requesting unlock password for signing and encryption/decryption
- Updated dependencies
  - applesauce-core@3.0.0
  - applesauce-signers@3.0.0

## 2.0.0

### Minor Changes

- 324b960: Bump `nostr-tools` to 2.13

### Patch Changes

- Updated dependencies
  - applesauce-signers@2.0.0

## 1.0.0

### Major Changes

- 40debfd: Update nostr connect signer to use observable like interface

### Minor Changes

- d8dc5c2: Export `ProxySigner` class

### Patch Changes

- c92982d: Fix removing active account not clearing active observable
- Updated dependencies
  - applesauce-signers@1.0.0

## 0.12.0

### Minor Changes

- 6bd2607: Fix extension account missing nip04/nip44 interfaces

### Patch Changes

- Updated dependencies
  - applesauce-signers@0.12.0

## 0.11.0

### Minor Changes

- 2f382d4: Add request queue to base account class

### Patch Changes

- 1c35f41: Add `require` support in node v22
- Updated dependencies
  - applesauce-signers@0.11.0

## 0.10.0

### Patch Changes

- Updated dependencies
  - applesauce-signers@0.10.0
