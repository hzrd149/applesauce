# applesauce-wallet

A [NIP-60](https://github.com/nostr-protocol/nips/blob/master/60.md) Cashu wallet and [NIP-61](https://github.com/nostr-protocol/nips/blob/master/61.md) nutzaps. `NutWallet` handles balance, token transfers, and Lightning deposits and withdrawals over your app's signer, `EventStore`, and `RelayPool`.

## Installation

```bash
npm install applesauce-wallet
pnpm add applesauce-wallet
bun add applesauce-wallet
deno add npm:applesauce-wallet
```

## Example

```ts
import { NutWallet } from "applesauce-wallet/wallet";
import { IndexedDBCouch } from "applesauce-wallet/helpers";

const wallet = new NutWallet({ pubkey, signer, pool, eventStore, couch: new IndexedDBCouch(), autoUnlock: true });
await wallet.start();

wallet.totalBalance$.subscribe((sats) => console.log(`${sats} sats`));
await wallet.receiveToken("cashuB...");
```

## Key exports

- `applesauce-wallet/wallet` - `NutWallet`, the high-level wallet class
- `applesauce-wallet/actions` - lower-level wallet and nutzap actions for `ActionRunner`
- `applesauce-wallet/casts`, `applesauce-wallet/models` - reactive views of wallet, token, and history events
- `applesauce-wallet/helpers` - token parsing, `MintRecovery`, and `Couch` storage for in-flight tokens

## Documentation

- [NutWallet guide](https://applesauce.build/money/wallet/nut-wallet)
- [Wallet package guide](https://applesauce.build/money/wallet/package)
- [API reference](https://applesauce.build/typedoc/modules/applesauce-wallet.html)
