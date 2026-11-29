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

`createSyncLoader` uses NIP-77 when available and otherwise paginates requests backward, including the oldest second again to recover events split across pages.

`status.done` means all relays have finished working, not that every relay returned exhaustive history. Check each relay's `state` before advancing a durable history cursor:

- `"complete"`: the range was exhausted under the relay's reported or demonstrated capacity, or negentropy finished successfully.
- `"incomplete"`: a repeated timestamp boundary could not be exhausted; `incomplete.reason` is `"boundary"` and `incomplete.timestamp` identifies the first uncertain Unix second.
- `"error"` or `"skipped"`: the relay failed or was excluded.

Handle `"incomplete"` in exhaustive state maps and switches alongside the other terminal states.

Incomplete runs preserve received events and continue fetching older history, but later short or empty pages do not clear the uncertainty.

Without a reported cap, the largest distinct, in-range page demonstrates a lower bound on capacity for this relay and acquisition. A later page below that bound can exhaust the range; duplicate frames cannot raise the bound, but still count against a page's result budget. This assumes a stable effective cap and consistent, exhaustive responses to the same filter family: a relay reducing its cap or withholding events can defeat the inference, just as it can misreport its limits. Capacity is never shared between relays or acquisitions, and never exceeds the requested page size.

A singleton-only acquisition with no reported cap remains incomplete: it cannot distinguish one matching event from a relay capped at one that hides further events in that second. The same ambiguity holds when every event returned shares one second, even below the requested page size. Demonstrated capacity improves multi-second reads without resolving those cases.

```ts
const { status$, events$ } = createSyncLoader({ eventStore, pool })({ relays, filter });
status$.subscribe(({ done, relays }) => {
  if (done && Object.values(relays).every((relay) => relay.state === "complete")) {
    // Retrieved events can now be considered exhaustive for these relay responses.
  }
});
```

An exactly full second is also potentially truncated: timestamp-only filters cannot distinguish a full bucket from one containing additional hidden events. Use NIP-77 where available; do not treat overlaps or repeated identical pages as proof of exhaustive history.
