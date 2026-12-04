# applesauce-loaders

Loaders that fetch events from relays and caches into the `EventStore`. They batch and deduplicate requests, follow relay hints, and fall back to lookup relays.

## Installation

```bash
npm install applesauce-loaders
pnpm add applesauce-loaders
bun add applesauce-loaders
deno add npm:applesauce-loaders
```

## Example

```ts
import { createEventLoaderForStore } from "applesauce-loaders/loaders";

// Let the store load events it doesn't have yet
createEventLoaderForStore(eventStore, pool, {
  lookupRelays: ["wss://purplepag.es", "wss://index.hzrd149.com"],
});

// Missing profiles and events are now requested automatically
eventStore.profile(pubkey).subscribe((profile) => console.log(profile?.name));
eventStore.event({ id: eventId, relays: ["wss://relay.damus.io"] }).subscribe(console.log);
```

## Key exports

- `createEventLoaderForStore` / `createUnifiedEventLoader` - load events by id or address
- `createTimelineLoader` / `createOutboxTimelineLoader` - load time windows of events for feeds
- `createSyncLoader` - sync event sets with NIP-77, falling back to pagination
- `createTagValueLoader`, `createReactionsLoader`, `createZapsLoader` - load events that reference other events
- `createCountService` - shared NIP-45 counts for many views
- `createSocialGraphLoader` - load contact lists outward from a user

## Documentation

- [Loaders guide](https://applesauce.build/loading/loaders/package)
- [API reference](https://applesauce.build/typedoc/modules/applesauce-loaders.html)
