# Applesauce

Applesauce is a set of TypeScript packages for building reactive Nostr clients. Everything centers on a single in-memory `EventStore`: relays and loaders put events in, and RxJS models, casts, and UI hooks read them back out and update when data changes. It powers [noStrudel](https://github.com/hzrd149/nostrudel).

- [Documentation](https://applesauce.build)
- [Examples](https://applesauce.build/examples)
- [API reference](https://applesauce.build/typedoc/)

## How the pieces fit

- **Data**: `applesauce-core` provides the `EventStore`, helpers, models, and base `EventFactory`. `applesauce-common` adds NIP-specific helpers, models, casts, and typed factories. `applesauce-content` parses note content.
- **Network**: `applesauce-relay` connects to relays. `applesauce-loaders` fetches missing events and timelines into the store.
- **Identity**: `applesauce-signers` signs and encrypts. `applesauce-accounts` manages multiple accounts and the active signer.
- **Writing**: `applesauce-actions` runs common writes such as follow, mute, and bookmark.
- **UI**: `applesauce-react` subscribes components to observables.
- **Storage**: `applesauce-sqlite` persists the store to SQLite.
- **Payments**: `applesauce-wallet` (NIP-60 Cashu) and `applesauce-wallet-connect` (NIP-47).
- **Optional**: `applesauce-extra` provides DMs, gift wraps, third-party services, spam filtering, and napplet hosting.

Every package except `applesauce-core` is optional. Use only the layers you need, and use any relay library to feed the store.

## Packages

| Package                                              | Description                                                          |
| ---------------------------------------------------- | -------------------------------------------------------------------- |
| [applesauce-core](packages/core)                     | `EventStore`, protocol helpers, base models, and `EventFactory`      |
| [applesauce-common](packages/common)                 | NIP-specific helpers, models, casts, operations, and typed factories |
| [applesauce-content](packages/content)               | Note content parsing into a NAST tree, plus markdown plugins         |
| [applesauce-relay](packages/relay)                   | RxJS relay client, `RelayPool`, NIP-42 auth, NIP-45 counts, NIP-77   |
| [applesauce-loaders](packages/loaders)               | Batched event, address, timeline, sync, and count loaders            |
| [applesauce-signers](packages/signers)               | Extension, private key, NIP-46, NIP-49, and hardware signers         |
| [applesauce-accounts](packages/accounts)             | Multi-account manager with a proxy signer for the active account     |
| [applesauce-actions](packages/actions)               | `ActionRunner` and pre-built actions for common writes               |
| [applesauce-react](packages/react)                   | `use$` and content rendering hooks for React                         |
| [applesauce-sqlite](packages/sqlite)                 | SQLite event databases for Node, Deno, Bun, libSQL, and Turso        |
| [applesauce-wallet](packages/wallet)                 | NIP-60 Cashu wallet and NIP-61 nutzaps                               |
| [applesauce-wallet-connect](packages/wallet-connect) | NIP-47 Nostr Wallet Connect client and service                       |
| [applesauce-extra](packages/extra)                   | Messaging, third-party services, spam filtering, and napplet hosting |

## Quick start

```bash
npm install applesauce-core applesauce-relay applesauce-loaders
pnpm add applesauce-core applesauce-relay applesauce-loaders
bun add applesauce-core applesauce-relay applesauce-loaders
deno add npm:applesauce-core npm:applesauce-relay npm:applesauce-loaders
```

```ts
import { EventStore } from "applesauce-core";
import { RelayPool, onlyEvents } from "applesauce-relay";
import { createEventLoaderForStore } from "applesauce-loaders/loaders";

const eventStore = new EventStore();
const pool = new RelayPool();

// Load events the store is missing, such as profiles
createEventLoaderForStore(eventStore, pool, { lookupRelays: ["wss://purplepag.es"] });

// Stream notes from relays into the store
pool
  .subscription(["wss://relay.damus.io"], { kinds: [1] })
  .pipe(onlyEvents())
  .subscribe((event) => eventStore.add(event));

// Read reactive data back out
eventStore.timeline({ kinds: [1] }).subscribe((notes) => console.log(notes.length));
eventStore.profile(pubkey).subscribe((profile) => console.log(profile?.name));
```

Continue with [Getting Started](https://applesauce.build/introduction/getting-started).

## For AI agents

- **Agent skill**: install with `npx skills add https://applesauce.build`.
- **MCP server**: connect to `https://mcp.applesauce.build/mcp` for semantic search over the docs and examples.

See [Agents](https://applesauce.build/introduction/agents) for setup.

## Development

This is a pnpm and Turborepo monorepo. The packages live in `packages/`, and the docs site and examples live in `apps/`.

```bash
pnpm install    # install dependencies
pnpm build      # build all packages
pnpm test       # build packages and run vitest
pnpm docs       # run the docs site
pnpm dev        # run the examples app
pnpm format     # format with prettier
```

Add a changeset with `pnpm changeset` for any change that affects a published package.

## Contributing

Fork the repository, create a branch, and open a pull request. Run `pnpm test` and `pnpm format` before submitting.

## License

MIT
