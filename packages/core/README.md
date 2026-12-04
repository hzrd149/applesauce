# applesauce-core

The foundation of the applesauce stack: a reactive in-memory `EventStore`, protocol-level helpers, base models, and the low-level `EventFactory`. Every other applesauce package builds on it.

## Installation

```bash
npm install applesauce-core
pnpm add applesauce-core
bun add applesauce-core
deno add npm:applesauce-core
```

## Example

```ts
import { EventStore } from "applesauce-core";

const eventStore = new EventStore();

// Add events from any source (relays, caches, tests)
eventStore.add(event);

// Reactive queries update whenever matching events are added or removed
eventStore.timeline({ kinds: [1] }).subscribe((notes) => console.log(notes.length));
eventStore.profile(pubkey).subscribe((profile) => console.log(profile?.name));
```

## Key exports

- `EventStore` - in-memory event database with reactive queries and signature verification
- `applesauce-core/helpers` - event, tag, filter, pointer, and profile helpers
- `applesauce-core/models` - base models such as `ProfileModel`, `ContactsModel`, and `MailboxesModel`
- `applesauce-core/factories` - the base `EventFactory` builder
- `applesauce-core/operations` - composable event and tag operations
- `applesauce-core/observable` - RxJS operators used across the stack

NIP-specific helpers, models, and typed factories live in [`applesauce-common`](../common/README.md).

## Documentation

- [Event store guide](https://applesauce.build/core/event-store)
- [API reference](https://applesauce.build/typedoc/modules/applesauce-core.html)
