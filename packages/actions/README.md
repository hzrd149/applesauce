# applesauce-actions

Pre-built actions for common writes such as following users, bookmarking, muting, and updating lists. Actions read current state from the `EventStore`, build events with factories, sign them, and publish the results.

## Installation

```bash
npm install applesauce-actions
pnpm add applesauce-actions
bun add applesauce-actions
deno add npm:applesauce-actions
```

## Example

```ts
import { ActionRunner } from "applesauce-actions";
import { FollowUser } from "applesauce-actions/actions";

const publish = (event, relays) => pool.publish(relays ?? outboxRelays, event);
const actions = new ActionRunner(eventStore, signer, publish);

// Builds the new contact list, signs it, and publishes it
await actions.run(FollowUser, pubkey);
```

## Key exports

- `ActionRunner` - runs actions with an event store, signer, and publish method
- `applesauce-actions/actions` - built-in actions for contacts, bookmarks, mutes, pins, relay lists, and more

## Documentation

- [Action runner guide](https://applesauce.build/apps/actions/action-runner)
- [Actions list](https://applesauce.build/apps/actions/actions)
- [API reference](https://applesauce.build/typedoc/modules/applesauce-actions.html)
