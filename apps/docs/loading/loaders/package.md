---
description: Event loaders package for fetching Nostr data from relays with automatic caching and relay discovery
---

# Loaders

The `applesauce-loaders` package provides a set of pre-built loaders for common methods of loading events from a relay pool.

## Features

- Easy to setup and use
- Built-in request batching
- Built-in event deduplication (using an event store)
- Flexible enough to work with any relay connection pool

## Installation

:::code-group

```sh [npm]
npm install applesauce-loaders
```

```sh [yarn]
yarn install applesauce-loaders
```

```sh [pnpm]
pnpm install applesauce-loaders
```

:::

## Sync loader completeness

`createSyncLoader` prefers NIP-77 set reconciliation and falls back to best-effort NIP-01 pagination when it is unavailable or fails. Pagination includes the oldest second again after full pages to recover events split across pages.

Pass `receiveFilter` to add `authors` or `#p` to the REQs a NIP-77 sync uses to download missing events, for relays that protect events by those fields. See [Protected events](../relays/negentropy#protected-events).

`status.done` means all relays have finished working, not that every relay returned exhaustive history. Check each relay's `state` and `method` to distinguish successful reconciliation from best-effort pagination:

- `"complete"`: the selected strategy finished successfully; pagination reached an empty page or the requested lower time bound, or negentropy finished successfully.
- `"incomplete"`: a repeated timestamp boundary could not be exhausted; `incomplete.reason` is `"boundary"` and `incomplete.timestamp` identifies the first uncertain Unix second.
- `"error"` or `"skipped"`: the relay failed or was excluded.

Handle `"incomplete"` in exhaustive state maps and switches alongside the other terminal states.

Incomplete runs preserve received events and continue fetching older history, but later short or empty pages do not clear the uncertainty.

Pagination continues after every nonempty in-range page, including short pages, and retries the oldest timestamp inclusively. When that boundary yields no new events, it searches the preceding second; it stops on an empty in-range page or after checking the requested lower time bound. Reported relay limits clamp request sizes but do not determine when pagination stops.

Repeated boundaries that fill the requested page size are reported as incomplete; duplicate frames and inclusive overlap count toward that size but are not emitted again. Unknown or inaccurate caps no longer prevent searching older history, but can still hide events within a single timestamp without a detectable full page. Consumers requiring set reconciliation should inspect `method === "negentropy"` rather than interpreting request completion as proof of exhaustive retrieval.

```ts
const { status$, events$ } = createSyncLoader({ eventStore, pool })({ relays, filter });
status$.subscribe(({ done, relays }) => {
  if (done && Object.values(relays).every((relay) => relay.state === "complete")) {
    // All strategies finished successfully; request results remain best-effort.
  }
});
```

An exactly full second is also potentially truncated: timestamp-only filters cannot distinguish a full bucket from one containing additional hidden events. Use NIP-77 where available; do not treat overlaps or repeated identical pages as proof of exhaustive history.
