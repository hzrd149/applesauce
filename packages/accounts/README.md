# applesauce-accounts

An account manager that stores multiple nostr accounts, tracks the active one, and serializes them for restore. Each account wraps a signer from [`applesauce-signers`](../signers/README.md).

## Installation

```bash
npm install applesauce-accounts
pnpm add applesauce-accounts
bun add applesauce-accounts
deno add npm:applesauce-accounts
```

## Example

```ts
import { AccountManager } from "applesauce-accounts";
import { ExtensionAccount, registerCommonAccountTypes } from "applesauce-accounts/accounts";

const manager = new AccountManager();
registerCommonAccountTypes(manager);

// Add and activate an account
const account = await ExtensionAccount.fromExtension();
manager.addAccount(account);
manager.setActive(account);

// manager.signer always signs with the active account
const signed = await manager.signer.signEvent(draft);

// Persist and restore
const saved = manager.toJSON();
manager.fromJSON(saved);
```

## Key exports

- `AccountManager` - holds accounts, the active account, and a proxy `signer`
- `applesauce-accounts/accounts` - account types for each signer, plus `registerCommonAccountTypes`

`SeedWordsAccount` is optional: register it with `manager.registerType(SeedWordsAccount)` before restoring.

## Documentation

- [Accounts guide](https://applesauce.build/apps/accounts/manager)
- [API reference](https://applesauce.build/typedoc/modules/applesauce-accounts.html)
