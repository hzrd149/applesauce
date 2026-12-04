# applesauce-common

NIP-specific helpers, models, casts, operations, and typed event factories built on [`applesauce-core`](../core/README.md). Use it for application-level features such as threads, comments, reactions, zaps, lists, articles, and streams.

## Installation

```bash
npm install applesauce-common
pnpm add applesauce-common
bun add applesauce-common
deno add npm:applesauce-common
```

## Example

```ts
import { NoteFactory } from "applesauce-common/factories";
import { ThreadModel } from "applesauce-common/models";

// Create and sign a kind 1 note
const note = await NoteFactory.create("Hello Nostr!").sign(signer);

// Subscribe to a reactive NIP-10 thread from the event store
eventStore.model(ThreadModel, rootId).subscribe((thread) => console.log(thread));
```

## Key exports

- `applesauce-common/helpers` - parsers and type guards for individual NIPs
- `applesauce-common/models` - reactive models such as `ThreadModel`, `CommentsModel`, and `ReactionsModel`
- `applesauce-common/casts` - typed classes that wrap events and expose related data as observables
- `applesauce-common/factories` - typed factories such as `NoteFactory`, `CommentFactory`, and `ContactsFactory`
- `applesauce-common/operations` - NIP-specific event operations used by the factories

## Documentation

- [Event factories](https://applesauce.build/creating/factory/common-factories)
- [Casting](https://applesauce.build/core/casting)
- [API reference](https://applesauce.build/typedoc/modules/applesauce-common.html)
