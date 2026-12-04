# applesauce-react

React bindings for applesauce. The `use$` hook subscribes a component to any observable from the event store, models, accounts, or wallets, and other hooks render parsed note content.

## Installation

```bash
npm install applesauce-react
pnpm add applesauce-react
bun add applesauce-react
deno add npm:applesauce-react
```

## Example

```tsx
import { use$ } from "applesauce-react/hooks";

function ProfileName({ pubkey }: { pubkey: string }) {
  // Re-renders when the profile changes; resubscribes when pubkey changes
  const profile = use$(() => eventStore.profile(pubkey), [pubkey]);

  return <span>{profile?.name ?? "Loading..."}</span>;
}
```

## Key exports

- `use$` - subscribe to an observable or an observable factory with dependencies
- `useRenderedContent` - render a NAST tree from [`applesauce-content`](../content/README.md) with your own components
- `applesauce-react/providers` - optional context providers for the event store, accounts, and action runner

## Documentation

- [React guide](https://applesauce.build/apps/frameworks/react)
- [Rendering content](https://applesauce.build/apps/content/react)
- [API reference](https://applesauce.build/typedoc/modules/applesauce-react.html)
