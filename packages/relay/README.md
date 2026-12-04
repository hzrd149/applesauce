# applesauce-relay

An RxJS relay client for connecting to nostr relays, managing pools, and publishing events. It handles reconnection, resubscription, NIP-42 auth, NIP-45 counts, and NIP-77 negentropy sync.

## Installation

```bash
npm install applesauce-relay
pnpm add applesauce-relay
bun add applesauce-relay
deno add npm:applesauce-relay
```

## Example

```ts
import { RelayPool, onlyEvents } from "applesauce-relay";

const pool = new RelayPool();
const relays = ["wss://relay.damus.io", "wss://nos.lol"];

// Stream events into the event store
pool
  .subscription(relays, { kinds: [1], limit: 20 })
  .pipe(onlyEvents())
  .subscribe((event) => eventStore.add(event));

// Publish a signed event
const responses = await pool.publish(relays, signed);
```

## Key exports

- `RelayPool` - shared connections and multi-relay requests, subscriptions, and publishing
- `Relay` - a single relay connection
- `RelayGroup` - a fixed set of relays that deduplicates results
- `applesauce-relay/operators` - operators such as `onlyEvents` and `completeOnEose`
- `applesauce-relay/negentropy` - NIP-77 sync helpers

## Documentation

- [Relays guide](https://applesauce.build/loading/relays/package)
- [API reference](https://applesauce.build/typedoc/modules/applesauce-relay.html)
