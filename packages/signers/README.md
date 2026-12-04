# applesauce-signers

Signer classes with a common NIP-07 style interface for signing events and encrypting with NIP-04 and NIP-44. Pass any of them to event factories, accounts, or the action runner.

## Installation

```bash
npm install applesauce-signers
pnpm add applesauce-signers
bun add applesauce-signers
deno add npm:applesauce-signers
```

## Example

```ts
import { ExtensionSigner, NostrConnectSigner, PrivateKeySigner } from "applesauce-signers";

// Browser extension (window.nostr)
const extension = new ExtensionSigner();

// Local key held in memory
const local = new PrivateKeySigner();

// NIP-46 remote signer over a relay pool
NostrConnectSigner.pool = pool;
const remote = await NostrConnectSigner.fromBunkerURI("bunker://...");

const signed = await remote.signEvent(draft);
```

## Key exports

- `ExtensionSigner` - NIP-07 browser extensions
- `PrivateKeySigner` - a secret key held in memory
- `PasswordSigner` - a NIP-49 password-encrypted key
- `SeedWordsSigner` - a NIP-06 key derived from BIP-39 seed words
- `NostrConnectSigner` / `NostrConnectProvider` - both sides of NIP-46 remote signing
- `ReadonlySigner`, `AmberClipboardSigner`, `AndroidNativeSigner`, `SerialPortSigner` - read-only and device signers

## Documentation

- [Signers guide](https://applesauce.build/creating/signers/signers)
- [Nostr Connect guide](https://applesauce.build/creating/signers/nostr-connect)
- [API reference](https://applesauce.build/typedoc/modules/applesauce-signers.html)
