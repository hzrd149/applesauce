# applesauce-wallet-connect

[NIP-47](https://github.com/nostr-protocol/nips/blob/master/47.md) Nostr Wallet Connect for both sides of the connection. `WalletConnect` lets an app pay through a user's wallet, and `WalletService` lets a wallet answer NWC requests.

## Installation

```bash
npm install applesauce-wallet-connect
pnpm add applesauce-wallet-connect
bun add applesauce-wallet-connect
deno add npm:applesauce-wallet-connect
```

## Example

```ts
import { WalletConnect } from "applesauce-wallet-connect";

// Use a RelayPool from applesauce-relay for all connections
WalletConnect.pool = pool;

const wallet = WalletConnect.fromConnectURI("nostr+walletconnect://...");

const { balance } = await wallet.getBalance();
const { preimage } = await wallet.payInvoice("lnbc1...");
```

## Key exports

- `WalletConnect` - client for calling NIP-47 methods on a wallet service
- `WalletService` - service that handles NIP-47 requests with your own method handlers
- `applesauce-wallet-connect/helpers` - connection URI parsing and NIP-47 request and response helpers

## Documentation

- [Wallet Connect guide](https://applesauce.build/money/wallet-connect/wallet-connect)
- [Wallet Service guide](https://applesauce.build/money/wallet-connect/wallet-service)
- [API reference](https://applesauce.build/typedoc/modules/applesauce-wallet-connect.html)
