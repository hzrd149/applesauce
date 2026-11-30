import { EventStore, type Debugger } from "applesauce-core";
import { NostrEvent } from "applesauce-core/helpers/event";
import { Filter } from "applesauce-core/helpers/filter";
import { getSeenRelays } from "applesauce-core/helpers/relays";
import { asyncScheduler, EMPTY, lastValueFrom, NEVER, Observable, of, scheduled, Subject, toArray } from "rxjs";
import { describe, expect, it, vi } from "vitest";
import { RelayAuthChallengeChangedError, RelayAuthChallengeTimeoutError } from "../../../../relay/src/relay.js";

import { FakeUser } from "../../__tests__/fake-user.js";
import {
  createSyncLoader,
  SyncAuthContext,
  SyncLoaderStatus,
  SyncMethodOptions,
  SyncRequestMethod,
} from "../sync-loader.js";

const user = new FakeUser();

function collect<T>(observable: Observable<T>): Promise<T[]> {
  return lastValueFrom(observable.pipe(toArray()));
}

/** A minimal SyncAuthContext for tests that need to invoke a wrapped onAuthRequired handler directly */
function authContext(overrides: Partial<SyncAuthContext> = {}): SyncAuthContext {
  return {
    relay: {} as SyncAuthContext["relay"],
    url: "wss://relay/",
    challenge: null,
    requirement: true,
    missingPubkeys: null,
    reason: "auth-required: please authenticate",
    ...overrides,
  };
}

// Emits the events asynchronously, mirroring a real relay REQ (a synchronous source would be re-run by the
// store operator's internal share() and inflate the request count)
function asyncOf(...events: NostrEvent[]): Observable<NostrEvent> {
  return scheduled(events, asyncScheduler);
}

// Drives the internal paginated REQ path by using a relay that does not support NIP-77
function requestLoader(
  request: SyncRequestMethod,
  limit?: number,
  filter: Filter = { kinds: [1], authors: [user.pubkey] },
  maxLimit?: number,
) {
  const eventStore = new EventStore();
  const getSupported = vi.fn().mockResolvedValue([1]);
  const getMaxLimit = vi.fn().mockResolvedValue(maxLimit);
  const loader = createSyncLoader({ eventStore, request, getSupported, getMaxLimit, sync: vi.fn() });
  return loader({ relays: ["wss://relay/"], filter, limit });
}

describe("paginated request", () => {
  it("pages backward through short pages until an empty page", async () => {
    const a = user.note("a", { created_at: 100 });
    const b = user.note("b", { created_at: 90 });
    const c = user.note("c", { created_at: 80 });

    // Retry inclusively, then check for older history even after a short boundary page.
    const request: SyncRequestMethod = vi
      .fn()
      .mockReturnValueOnce(asyncOf(a, b))
      .mockReturnValueOnce(asyncOf(b, c))
      .mockReturnValueOnce(asyncOf(c))
      .mockReturnValue(asyncOf());

    const events = await collect(requestLoader(request, 2).events$);

    expect(events.map((e) => e.content)).toEqual(["a", "b", "c"]);
    expect(request).toHaveBeenCalledTimes(4);
    // The second call includes the oldest second so other events at that boundary can be recovered.
    expect((request as any).mock.calls[1][1]).toEqual([{ kinds: [1], authors: [user.pubkey], until: 90, limit: 2 }]);
  });

  it("continues through short pages when the relay has an unknown cap", async () => {
    const notes = [100, 90, 80, 70, 60].map((created_at) => user.note(String(created_at), { created_at }));
    // A relay without a NIP-11 max_limit that returns at most 2 events per REQ
    const request: SyncRequestMethod = vi.fn((_relay, [block]) =>
      asyncOf(...notes.filter((e) => block.until === undefined || e.created_at <= block.until).slice(0, 2)),
    );

    const events = await collect(requestLoader(request, 3).events$);

    expect(events).toEqual(notes);
    expect(request).toHaveBeenCalledTimes(6);
  });

  it("clamps the page size to the relay's max_limit and continues after a short page", async () => {
    const a = user.note("a", { created_at: 100 });
    const b = user.note("b", { created_at: 90 });
    const c = user.note("c", { created_at: 80 });
    const request: SyncRequestMethod = vi
      .fn()
      .mockReturnValueOnce(asyncOf(a, b))
      .mockReturnValueOnce(asyncOf(c))
      .mockReturnValue(asyncOf());

    const events = await collect(requestLoader(request, 500, undefined, 2).events$);

    expect(events.map((e) => e.content)).toEqual(["a", "b", "c"]);
    expect(request).toHaveBeenCalledTimes(3);
    expect((request as any).mock.calls[0][1]).toEqual([{ kinds: [1], authors: [user.pubkey], limit: 2 }]);
  });

  it("stops without emitting duplicates if the relay makes no backward progress", async () => {
    const a = user.note("a", { created_at: 100 });
    // The relay ignores `until` and keeps returning the same event
    const request: SyncRequestMethod = vi.fn().mockReturnValue(asyncOf(a));

    const events = await collect(requestLoader(request, 1).events$);

    // Retry the inclusive boundary once, then drop the out-of-window event in the older block.
    expect(events.map((e) => e.content)).toEqual(["a"]);
    expect(request).toHaveBeenCalledTimes(3);
  });

  it("preserves since while paging backward from until", async () => {
    const a = user.note("a", { created_at: 100 });
    const b = user.note("b", { created_at: 90 });
    const c = user.note("c", { created_at: 80 });
    const filter: Filter = { kinds: [1], authors: [user.pubkey], since: 75, until: 105 };

    const request: SyncRequestMethod = vi
      .fn()
      .mockReturnValueOnce(asyncOf(a, b))
      .mockReturnValueOnce(asyncOf(c))
      .mockReturnValueOnce(asyncOf());

    const events = await collect(requestLoader(request, 2, filter).events$);

    expect(events.map((e) => e.content)).toEqual(["a", "b", "c"]);
    expect((request as any).mock.calls[0][1]).toEqual([{ ...filter, limit: 2 }]);
    expect((request as any).mock.calls[1][1]).toEqual([{ ...filter, until: 90, limit: 2 }]);
  });

  it("stops when the next page would move before since", async () => {
    const a = user.note("a", { created_at: 100 });
    const b = user.note("b", { created_at: 90 });
    const filter: Filter = { kinds: [1], authors: [user.pubkey], since: 90, until: 105 };

    const request: SyncRequestMethod = vi.fn().mockReturnValueOnce(asyncOf(a, b)).mockReturnValueOnce(asyncOf(b));

    const events = await collect(requestLoader(request, 2, filter).events$);

    expect(events.map((e) => e.content)).toEqual(["a", "b"]);
    expect(request).toHaveBeenCalledTimes(2);
    expect((request as any).mock.calls[1][1]).toEqual([{ ...filter, until: 90, limit: 2 }]);
  });

  it("drops events outside the requested window", async () => {
    const newer = user.note("newer", { created_at: 110 });
    const inRange = user.note("in range", { created_at: 95 });
    const older = user.note("older", { created_at: 80 });
    const filter: Filter = { kinds: [1], authors: [user.pubkey], since: 90, until: 100 };

    // The relay ignores since/until; advancing past the repeated boundary yields no in-window events.
    const request: SyncRequestMethod = vi.fn().mockReturnValue(asyncOf(newer, inRange, older));

    const events = await collect(requestLoader(request, 3, filter, 3).events$);

    expect(events.map((e) => e.content)).toEqual(["in range"]);
    expect(request).toHaveBeenCalledTimes(3);
  });

  it("counts repeated wire events toward the cap without inflating progress", async () => {
    const a = user.note("a", { created_at: 100 });
    const request = vi
      .fn()
      .mockReturnValueOnce(asyncOf(a, a))
      .mockReturnValueOnce(asyncOf(a, a))
      .mockReturnValueOnce(asyncOf());
    const result = requestLoader(request, 2, undefined, 2);
    const [events, statuses] = await Promise.all([collect(result.events$), collect(result.status$)]);

    expect(events).toEqual([a]);
    expect(statuses.at(-1)?.relays["wss://relay/"]).toMatchObject({ state: "incomplete", count: 1 });
  });

  it("remembers all boundary ids when a relay returns different subsets", async () => {
    const [a, b, c] = ["a", "b", "c"].map((content) => user.note(content, { created_at: 100 }));
    const older = user.note("older", { created_at: 90 });
    const request = vi
      .fn()
      .mockReturnValueOnce(asyncOf(a, b))
      .mockReturnValueOnce(asyncOf(b, c))
      .mockReturnValueOnce(asyncOf(c, a))
      .mockReturnValueOnce(asyncOf(older))
      .mockReturnValue(asyncOf());
    const result = requestLoader(request, 2, undefined, 2);
    const [events, statuses] = await Promise.all([collect(result.events$), collect(result.status$)]);

    expect(events).toEqual([a, b, c, older]);
    expect(request).toHaveBeenCalledTimes(5);
    expect(statuses.at(-1)?.relays["wss://relay/"]).toMatchObject({
      state: "incomplete",
      count: 4,
      incomplete: { reason: "boundary", timestamp: 100 },
    });
  });
});

describe.each([false, true])("request boundary coverage (negentropy fallback: %s)", (fallback) => {
  const relay = "wss://relay/";

  async function load(
    timestamps: number[],
    { cap = 3, knownCap = true, since }: { cap?: number; knownCap?: boolean; since?: number } = {},
  ) {
    const notes = timestamps.map((created_at, index) => user.note(String(index), { created_at }));
    const eventStore = new EventStore();
    const request = vi.fn((_relay: string, [block]: Filter[]) =>
      asyncOf(
        ...notes
          .filter((event) => block.until === undefined || event.created_at <= block.until)
          .filter((event) => block.since === undefined || event.created_at >= block.since)
          .slice(0, Math.min(block.limit!, cap)),
      ),
    );
    const fallbackReason = new Error("negentropy failed");
    const liveness = { recordSuccess: vi.fn(), recordFailure: vi.fn() };
    const loader = createSyncLoader({
      eventStore,
      request,
      getSupported: async () => (fallback ? [77] : []),
      getMaxLimit: async () => (knownCap ? cap : undefined),
      sync: () => throwError(fallbackReason),
      liveness,
    });
    const result = loader({ relays: [relay], filter: { kinds: [1], since }, limit: 3 });
    const [events, statuses] = await Promise.all([collect(result.events$), collect(result.status$)]);
    const final = statuses.at(-1)!;

    expect(final.done).toBe(true);
    expect(final.relays[relay].method).toBe("request");
    expect(final.relays[relay].count).toBe(events.length);
    for (const event of events) expect(eventStore.hasEvent(event.id)).toBe(true);
    expect(liveness.recordFailure).not.toHaveBeenCalled();
    if (fallback) expect(final.relays[relay].fallbackReason).toBe(fallbackReason);

    return { events, final: final.relays[relay], request, notes, liveness };
  }

  it("recovers a split boundary second and deduplicates overlap", async () => {
    const { events, final, notes, request } = await load([110, 110, 100, 100, 90]);

    expect(events).toEqual(notes);
    expect(final.state).toBe("complete");
    expect(final.incomplete).toBeUndefined();
    expect(request.mock.calls[1][1][0].until).toBe(100);
  });

  it.each([2, 3])("preserves events and reports saturation while continuing older history (cap: %s)", async (cap) => {
    const timestamps = [...Array<number>(cap + 1).fill(100), 90];
    const { events, final, notes, request, liveness } = await load(timestamps, { cap });

    expect(events).toEqual([...notes.slice(0, cap), notes.at(-1)]);
    expect(final.state).toBe("incomplete");
    expect(final.incomplete).toEqual({ reason: "boundary", timestamp: 100 });
    expect(request.mock.calls.length).toBeLessThan(6);
    // Saturation is not a connectivity failure: the relay still served its requests.
    expect(liveness.recordSuccess).toHaveBeenCalledWith(relay);
  });

  it("does not claim completeness for an exactly full boundary second", async () => {
    const { final } = await load([100, 100, 100]);

    expect(final.state).toBe("incomplete");
    expect(final.incomplete).toEqual({ reason: "boundary", timestamp: 100 });
  });

  it("completes normal multi-page history with exhaustible boundaries", async () => {
    const { events, final, notes } = await load([110, 100, 90, 80, 70, 60, 50]);

    expect(events).toEqual(notes);
    expect(final.state).toBe("complete");
  });

  it("continues older history past a silently capped timestamp boundary", async () => {
    const { events, final, notes } = await load([110, 100, 100, 100, 90], { cap: 2, knownCap: false });

    expect(events).toEqual([notes[0], notes[1], notes[2], notes[4]]);
    expect(final.state).toBe("complete");
    expect(final.incomplete).toBeUndefined();
  });

  it("completes multi-page reads without a reported cap", async () => {
    const { events, final, notes } = await load([110, 100, 90, 80, 70], { knownCap: false });

    expect(events).toEqual(notes);
    expect(final.state).toBe("complete");
    expect(final.incomplete).toBeUndefined();
  });

  it("completes a singleton-only acquisition without a reported cap", async () => {
    const { events, final, notes } = await load([100], { knownCap: false });

    expect(events).toEqual(notes);
    expect(final.state).toBe("complete");
    expect(final.incomplete).toBeUndefined();
  });

  it("scans older seconds even with a silent cap of one", async () => {
    const { events, final, notes } = await load([110, 100, 90], { cap: 1, knownCap: false });

    expect(events).toEqual(notes);
    expect(final.state).toBe("complete");
    expect(final.incomplete).toBeUndefined();
  });

  it("does not clear a blocked second when later pages are short", async () => {
    const { events, final, notes } = await load([110, 110, 110, 110, 100, 90], { knownCap: false });

    expect(events).toEqual([...notes.slice(0, 3), ...notes.slice(4)]);
    expect(final.state).toBe("incomplete");
    expect(final.incomplete).toEqual({ reason: "boundary", timestamp: 110 });
  });

  it("checks the inclusive since second before stopping", async () => {
    const { events, final, notes } = await load([110, 100, 100, 100], { since: 100 });

    expect(events).toEqual(notes);
    expect(final.state).toBe("incomplete");
    expect(final.incomplete).toEqual({ reason: "boundary", timestamp: 100 });
  });

  it("can exhaust a short boundary page at since", async () => {
    const { events, final, notes } = await load([110, 100, 100], { since: 100 });

    expect(events).toEqual(notes);
    expect(final.state).toBe("complete");
  });

  it("retains the first blocked boundary if multiple seconds are saturated", async () => {
    const { final } = await load([110, 110, 110, 100, 100, 100, 90]);

    expect(final.state).toBe("incomplete");
    expect(final.incomplete).toEqual({ reason: "boundary", timestamp: 110 });
  });

  it.each([true, false])("completes an empty range (known cap: %s)", async (knownCap) => {
    const { final, events } = await load([], { knownCap });

    expect(events).toEqual([]);
    expect(final.state).toBe("complete");
    expect(final.incomplete).toBeUndefined();
  });

  it("does not request negative timestamps after a saturated Unix epoch second", async () => {
    const { final, request } = await load([0, 0, 0, 0]);

    expect(final.state).toBe("incomplete");
    expect(final.incomplete).toEqual({ reason: "boundary", timestamp: 0 });
    expect(request).toHaveBeenCalledTimes(2);
  });
});

describe("createSyncLoader", () => {
  const filter: Filter = { kinds: [1], authors: [user.pubkey] };

  it("uses negentropy sync when the relay supports NIP-77", async () => {
    const eventStore = new EventStore();
    const a = user.note("a");

    const sync = vi.fn().mockReturnValue(of(a));
    const request = vi.fn();
    const getSupported = vi.fn().mockResolvedValue([1, 77]);

    const loader = createSyncLoader({ eventStore, request, getSupported, sync });
    const { events$ } = loader({ relays: ["wss://relay/"], filter });

    const events = await collect(events$);

    expect(events).toEqual([a]);
    expect(sync).toHaveBeenCalledTimes(1);
    const opts = (sync as any).mock.calls[0][2] as SyncMethodOptions;
    expect(opts.waitForAuth).toBeUndefined();
    // WR-03: the auth-phase wrapper is installed even when the caller supplied no onAuthRequired
    expect(typeof opts.onAuthRequired).toBe("function");
    expect(request).not.toHaveBeenCalled();
  });

  it("threads waitForAuth into the negentropy sync", async () => {
    const eventStore = new EventStore();
    const a = user.note("a");

    const sync = vi.fn().mockReturnValue(of(a));
    const request = vi.fn();
    const getSupported = vi.fn().mockResolvedValue([1, 77]);

    const loader = createSyncLoader({ eventStore, request, getSupported, sync });
    const { events$ } = loader({ relays: ["wss://relay/"], filter, waitForAuth: user.pubkey });

    await collect(events$);

    expect(sync).toHaveBeenCalledTimes(1);
    const opts = (sync as any).mock.calls[0][2] as SyncMethodOptions;
    expect(opts.waitForAuth).toBe(user.pubkey);
    // WR-03: the auth-phase wrapper is installed even when the caller supplied no onAuthRequired
    expect(typeof opts.onAuthRequired).toBe("function");
  });

  it("threads waitForAuth into the paginated request", async () => {
    const eventStore = new EventStore();
    const a = user.note("a");

    const sync = vi.fn();
    const request = vi.fn().mockReturnValue(of(a));
    const getSupported = vi.fn().mockResolvedValue([1]);

    const loader = createSyncLoader({ eventStore, request, getSupported, getMaxLimit: async () => 500, sync });
    const { events$ } = loader({ relays: ["wss://relay/"], filter, waitForAuth: user.pubkey });

    await collect(events$);

    expect(request).toHaveBeenCalledTimes(3);
    const opts = (request as any).mock.calls[0][2] as SyncMethodOptions;
    expect(opts.waitForAuth).toBe(user.pubkey);
    // WR-03: the auth-phase wrapper is installed even when the caller supplied no onAuthRequired
    expect(typeof opts.onAuthRequired).toBe("function");
    expect(sync).not.toHaveBeenCalled();
  });

  it("threads onAuthRequired, authTimeout and authRetries into the negentropy sync (RAUTH-08)", async () => {
    const eventStore = new EventStore();
    const a = user.note("a");

    const sync = vi.fn().mockReturnValue(of(a));
    const request = vi.fn();
    const getSupported = vi.fn().mockResolvedValue([1, 77]);
    const onAuthRequired = vi.fn().mockResolvedValue(undefined);

    const loader = createSyncLoader({ eventStore, request, getSupported, sync });
    const { events$ } = loader({
      relays: ["wss://relay/"],
      filter,
      waitForAuth: user.pubkey,
      onAuthRequired,
      authTimeout: 5_000,
      authRetries: 2,
    });

    await collect(events$);

    expect(sync).toHaveBeenCalledTimes(1);
    const opts = (sync as any).mock.calls[0][2] as SyncMethodOptions;
    expect(opts.waitForAuth).toBe(user.pubkey);
    expect(opts.authTimeout).toBe(5_000);
    expect(opts.authRetries).toBe(2);

    // onAuthRequired is wrapped (the loader owns its own suspension signal), so assert delegation
    // behavior rather than reference equality
    expect(typeof opts.onAuthRequired).toBe("function");
    expect(opts.onAuthRequired).not.toBe(onAuthRequired);
    const context = authContext();
    await opts.onAuthRequired!(context);
    expect(onAuthRequired).toHaveBeenCalledTimes(1);
    expect(onAuthRequired).toHaveBeenCalledWith(context);
  });

  it("threads onAuthRequired, authTimeout and authRetries into the paginated request (RAUTH-08)", async () => {
    const eventStore = new EventStore();
    const a = user.note("a");

    const sync = vi.fn();
    const request = vi.fn().mockReturnValue(of(a));
    const getSupported = vi.fn().mockResolvedValue([1]);
    const onAuthRequired = vi.fn().mockResolvedValue(undefined);

    const loader = createSyncLoader({ eventStore, request, getSupported, getMaxLimit: async () => 500, sync });
    const { events$ } = loader({
      relays: ["wss://relay/"],
      filter,
      waitForAuth: user.pubkey,
      onAuthRequired,
      authTimeout: 5_000,
      authRetries: 2,
    });

    await collect(events$);

    expect(request).toHaveBeenCalledTimes(3);
    const opts = (request as any).mock.calls[0][2] as SyncMethodOptions;
    expect(opts.waitForAuth).toBe(user.pubkey);
    expect(opts.authTimeout).toBe(5_000);
    expect(opts.authRetries).toBe(2);

    expect(typeof opts.onAuthRequired).toBe("function");
    const context = authContext();
    await opts.onAuthRequired!(context);
    expect(onAuthRequired).toHaveBeenCalledTimes(1);
    expect(onAuthRequired).toHaveBeenCalledWith(context);
  });

  it("passes the exact same auth options object to both the negentropy sync and its paginated fallback (RAUTH-08)", async () => {
    const eventStore = new EventStore();
    const a = user.note("a");

    // The negentropy sync fails for a non-auth reason, so the relay falls back to the paginated
    // request using the SAME per-relay options object (Task 1's single methodOptions construction)
    const sync = vi.fn().mockReturnValue(throwError());
    const request = vi.fn().mockReturnValueOnce(of(a)).mockReturnValueOnce(of());
    const getSupported = vi.fn().mockResolvedValue([1, 77]);
    const onAuthRequired = vi.fn().mockResolvedValue(undefined);

    const loader = createSyncLoader({ eventStore, request, getSupported, sync });
    const { events$ } = loader({
      relays: ["wss://relay/"],
      filter,
      waitForAuth: user.pubkey,
      onAuthRequired,
      authTimeout: 5_000,
      authRetries: 2,
    });

    await collect(events$);

    const syncOpts = (sync as any).mock.calls[0][2];
    const requestOpts = (request as any).mock.calls[0][2];
    // Both paths read the literal same object — "identically" is structural, not a coincidence
    expect(requestOpts).toBe(syncOpts);
  });

  it("passes receiveFilter to the negentropy sync", async () => {
    const eventStore = new EventStore();
    const sync = vi.fn().mockReturnValue(of());
    const request = vi.fn().mockReturnValue(of());
    const getSupported = vi.fn().mockResolvedValue([1, 77]);
    const receiveFilter = (f: typeof filter) => ({ authors: f.authors });

    const loader = createSyncLoader({ eventStore, request, getSupported, sync });
    await collect(loader({ relays: ["wss://relay/"], filter, receiveFilter }).events$);

    expect(sync.mock.calls[0][2]).toMatchObject({ receiveFilter });
  });

  it("uses a paginated request when the relay does not support NIP-77", async () => {
    const eventStore = new EventStore();
    const a = user.note("a");

    const sync = vi.fn();
    const request = vi.fn().mockReturnValueOnce(of(a)).mockReturnValueOnce(of());
    const getSupported = vi.fn().mockResolvedValue([1]);

    const loader = createSyncLoader({ eventStore, request, getSupported, sync });
    const { events$ } = loader({ relays: ["wss://relay/"], filter, limit: 10 });

    const events = await collect(events$);

    expect(events).toEqual([a]);
    expect(sync).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalled();
  });

  it("streams request events before the request completes", async () => {
    const eventStore = new EventStore();
    const a = user.note("a");
    const requestSubject = new Subject<NostrEvent>();

    const sync = vi.fn();
    const request = vi.fn().mockReturnValueOnce(requestSubject).mockReturnValueOnce(of());
    const getSupported = vi.fn().mockResolvedValue([1]);

    const loader = createSyncLoader({ eventStore, request, getSupported, sync });
    const { events$ } = loader({ relays: ["wss://relay/"], filter });

    const events: NostrEvent[] = [];
    const sub = events$.subscribe((event) => events.push(event));
    await new Promise((resolve) => setTimeout(resolve, 0));

    requestSubject.next(a);
    expect(events).toEqual([a]);

    requestSubject.complete();
    await new Promise((resolve) => setTimeout(resolve, 0));
    sub.unsubscribe();
  });

  it("streams negentropy sync events before the sync completes", async () => {
    const eventStore = new EventStore();
    const a = user.note("a");
    const syncSubject = new Subject<NostrEvent>();

    const sync = vi.fn().mockReturnValue(syncSubject);
    const request = vi.fn().mockReturnValue(of());
    const getSupported = vi.fn().mockResolvedValue([1, 77]);

    const loader = createSyncLoader({ eventStore, request, getSupported, sync });
    const { events$ } = loader({ relays: ["wss://relay/"], filter, timeout: false });

    const events: NostrEvent[] = [];
    const sub = events$.subscribe((event) => events.push(event));
    await new Promise((resolve) => setTimeout(resolve, 0));

    syncSubject.next(a);
    expect(events).toEqual([a]);

    syncSubject.complete();
    await new Promise((resolve) => setTimeout(resolve, 0));
    sub.unsubscribe();
  });

  it("does not drop events when status subscribes before events", async () => {
    const eventStore = new EventStore();
    const a = user.note("a");
    const requestSubject = new Subject<NostrEvent>();

    const sync = vi.fn();
    const request = vi.fn().mockReturnValueOnce(requestSubject).mockReturnValueOnce(of());
    const getSupported = vi.fn().mockResolvedValue([1]);

    const loader = createSyncLoader({ eventStore, request, getSupported, sync });
    const { status$, events$ } = loader({ relays: ["wss://relay/"], filter });

    const statusSub = status$.subscribe();
    await new Promise((resolve) => setTimeout(resolve, 0));

    requestSubject.next(a);

    const events: NostrEvent[] = [];
    const eventsSub = events$.subscribe((event) => events.push(event));
    expect(events).toEqual([a]);

    requestSubject.complete();
    await new Promise((resolve) => setTimeout(resolve, 0));
    eventsSub.unsubscribe();
    statusSub.unsubscribe();
  });

  it("deduplicates events streamed from multiple relays", async () => {
    const eventStore = new EventStore();
    const a = user.note("a");

    const sync = vi.fn().mockReturnValue(of(a));
    const request = vi.fn().mockReturnValue(of());
    // Both relays support NIP-77 and return the same event
    const getSupported = vi.fn().mockResolvedValue([1, 77]);

    const loader = createSyncLoader({ eventStore, request, getSupported, sync });
    const { events$ } = loader({ relays: ["wss://one", "wss://two"], filter });

    const events = await collect(events$);

    expect(events).toEqual([a]);
  });

  it.each([false, true])("publishes throttled progress during loading (negentropy=%s)", async (negentropy) => {
    vi.useFakeTimers();
    try {
      const sources = [new Subject<NostrEvent>(), new Subject<NostrEvent>()];
      const upstream = vi.fn((url: string) => sources[url.includes("one") ? 0 : 1]);
      const loader = createSyncLoader({
        eventStore: new EventStore(),
        request: upstream,
        sync: upstream,
        getSupported: async () => (negentropy ? [77] : [1]),
      });
      const { status$, events$ } = loader({ relays: ["wss://one/", "wss://two/"], filter, timeout: false });
      const statuses: SyncLoaderStatus[] = [];
      const statusSub = status$.subscribe((status) => statuses.push(status));
      await vi.advanceTimersByTimeAsync(0);
      const initial = statuses.at(-1)!;
      const before = statuses.length;
      const a = user.note("progress a");
      const b = user.note("progress b");
      sources[0].next(a);
      sources[1].next(a);
      sources[0].next(b);
      expect(statuses).toHaveLength(before);
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(250);
      expect(statuses).toHaveLength(before + 1);
      expect(statuses.at(-1)).toMatchObject({
        loaded: 2,
        done: false,
        relays: {
          "wss://one/": { state: "loading", count: 2 },
          "wss://two/": { state: "loading", count: 1 },
        },
      });
      expect(initial.loaded).toBe(0);
      expect(initial.relays["wss://one/"].count).toBe(0);

      const events: NostrEvent[] = [];
      const eventSub = events$.subscribe((event) => events.push(event));
      const c = user.note("progress c");
      sources[0].next(c);
      expect(events).toContain(c);
      expect(statuses.at(-1)!.loaded).toBe(2);
      const replay: SyncLoaderStatus[] = [];
      const lateSub = status$.subscribe((status) => replay.push(status));
      expect(replay).toEqual([statuses.at(-1)]);
      statusSub.unsubscribe();
      eventSub.unsubscribe();
      lateSub.unsubscribe();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("publishes final counters immediately and cancels pending progress", async () => {
    vi.useFakeTimers();
    try {
      const source = new Subject<NostrEvent>();
      const loader = createSyncLoader({
        eventStore: new EventStore(),
        request: vi.fn(),
        sync: () => source,
        getSupported: async () => [77],
      });
      const statuses: SyncLoaderStatus[] = [];
      let completed = false;
      loader({ relays: ["wss://relay/"], filter, timeout: false }).status$.subscribe({
        next: (status) => statuses.push(status),
        complete: () => {
          completed = true;
        },
      });
      await vi.advanceTimersByTimeAsync(0);
      source.next(user.note("final progress"));
      source.complete();
      expect(completed).toBe(true);
      expect(statuses.at(-1)).toMatchObject({ loaded: 1, done: true });
      expect(vi.getTimerCount()).toBe(0);
      const count = statuses.length;
      await vi.advanceTimersByTimeAsync(250);
      expect(statuses).toHaveLength(count);
    } finally {
      vi.useRealTimers();
    }
  });

  it("emits a final status snapshot with done=true and the unique count", async () => {
    const eventStore = new EventStore();
    const a = user.note("a");

    const sync = vi.fn().mockReturnValue(of(a));
    const request = vi.fn().mockReturnValue(of());
    const getSupported = vi.fn().mockResolvedValue([1, 77]);

    const loader = createSyncLoader({ eventStore, request, getSupported, sync });
    const { status$, events$ } = loader({ relays: ["wss://relay/"], filter });

    // Subscribe to both so the shared run drives the status stream
    const statusPromise = collect(status$);
    events$.subscribe();

    const statuses = await statusPromise;
    const last = statuses.at(-1) as SyncLoaderStatus;

    expect(last.done).toBe(true);
    expect(last.loaded).toBe(1);
    expect(last.relays["wss://relay/"].state).toBe("complete");
    expect(last.relays["wss://relay/"].method).toBe("negentropy");
    expect(last.relays["wss://relay/"].count).toBe(1);
  });

  it("falls back to a request when negentropy sync fails", async () => {
    const eventStore = new EventStore();
    const a = user.note("a");

    const sync = vi.fn().mockReturnValue(throwError());
    const request = vi.fn().mockReturnValueOnce(of(a)).mockReturnValueOnce(of());
    const getSupported = vi.fn().mockResolvedValue([1, 77]);

    const loader = createSyncLoader({ eventStore, request, getSupported, sync });
    const { events$ } = loader({ relays: ["wss://relay/"], filter });

    const events = await collect(events$);

    expect(events).toEqual([a]);
    expect(request).toHaveBeenCalled();
  });

  it("marks synced events as seen on the relay they came from", async () => {
    const eventStore = new EventStore();
    const a = user.note("a");

    // The negentropy sync emits the event without marking it as seen on the relay
    const sync = vi.fn().mockReturnValue(of(a));
    const request = vi.fn().mockReturnValue(of());
    const getSupported = vi.fn().mockResolvedValue([1, 77]);

    const loader = createSyncLoader({ eventStore, request, getSupported, sync });
    const { events$ } = loader({ relays: ["wss://relay/"], filter });

    const [event] = await collect(events$);

    expect(getSeenRelays(event)?.has("wss://relay/")).toBe(true);
  });

  it("maps a relay pool to the internal methods", async () => {
    const eventStore = new EventStore();
    const a = user.note("a");

    const relay = {
      request: vi.fn().mockReturnValue(of()),
      getSupported: vi.fn().mockResolvedValue([1, 77]),
      sync: vi.fn().mockReturnValue(of(a)),
    };
    const pool = { relay: vi.fn().mockReturnValue(relay) };

    const loader = createSyncLoader({ eventStore, pool });
    const { events$ } = loader({ relays: ["wss://relay/"], filter });

    const events = await collect(events$);

    expect(events).toEqual([a]);
    expect(pool.relay).toHaveBeenCalledWith("wss://relay/");
    expect(relay.sync).toHaveBeenCalledTimes(1);
    const opts = (relay.sync as any).mock.calls[0][3] as SyncMethodOptions;
    expect(opts.waitForAuth).toBeUndefined();
    // WR-03: the auth-phase wrapper is installed even when the caller supplied no onAuthRequired
    expect(typeof opts.onAuthRequired).toBe("function");
  });

  it("maps a relay pool to the internal methods, threading the three auth options (RAUTH-08)", async () => {
    const eventStore = new EventStore();
    const a = user.note("a");

    const relay = {
      request: vi.fn().mockReturnValue(of()),
      getSupported: vi.fn().mockResolvedValue([1, 77]),
      sync: vi.fn().mockReturnValue(of(a)),
    };
    const pool = { relay: vi.fn().mockReturnValue(relay) };
    const onAuthRequired = vi.fn().mockResolvedValue(undefined);

    const loader = createSyncLoader({ eventStore, pool });
    const { events$ } = loader({
      relays: ["wss://relay/"],
      filter,
      onAuthRequired,
      authTimeout: 5_000,
      authRetries: 2,
    });

    const events = await collect(events$);

    expect(events).toEqual([a]);
    expect(relay.sync).toHaveBeenCalledTimes(1);
    const opts = (relay.sync as any).mock.calls[0][3] as SyncMethodOptions;
    expect(opts.authTimeout).toBe(5_000);
    expect(opts.authRetries).toBe(2);
    expect(typeof opts.onAuthRequired).toBe("function");
  });

  it("surfaces a relay error as an error status without failing the loader", async () => {
    const eventStore = new EventStore();

    const sync = vi.fn();
    const request = vi.fn().mockReturnValue(throwError());
    const getSupported = vi.fn().mockResolvedValue([1]);

    const loader = createSyncLoader({ eventStore, request, getSupported, sync });
    const { status$, events$ } = loader({ relays: ["wss://relay/"], filter });

    const statusPromise = collect(status$);
    events$.subscribe();

    const statuses = await statusPromise;
    const last = statuses.at(-1) as SyncLoaderStatus;

    expect(last.done).toBe(true);
    expect(last.relays["wss://relay/"].state).toBe("error");
    expect(last.relays["wss://relay/"].error).toBeInstanceOf(Error);
  });

  it("times out an unresponsive negentropy sync and falls back to a request", async () => {
    const eventStore = new EventStore();
    const a = user.note("a");

    // The sync never emits or completes
    const sync = vi.fn().mockReturnValue(NEVER);
    const request = vi.fn().mockReturnValueOnce(of(a)).mockReturnValueOnce(of());
    const getSupported = vi.fn().mockResolvedValue([1, 77]);

    const loader = createSyncLoader({ eventStore, request, getSupported, sync });
    const { events$ } = loader({ relays: ["wss://relay/"], filter, timeout: 20 });

    const events = await collect(events$);

    expect(events).toEqual([a]);
    expect(request).toHaveBeenCalled();
  });

  it("errors a relay that never responds and still completes the loader", async () => {
    const eventStore = new EventStore();

    // Neither the support check resolves nor the request responds
    const sync = vi.fn();
    const request = vi.fn().mockReturnValue(NEVER);
    const getSupported = vi.fn().mockResolvedValue([1]);

    const loader = createSyncLoader({ eventStore, request, getSupported, sync });
    const { status$, events$ } = loader({ relays: ["wss://relay/"], filter, timeout: 20 });

    const statusPromise = collect(status$);
    events$.subscribe();

    // The loader completes (does not hang) and marks the relay as errored
    const statuses = await statusPromise;
    const last = statuses.at(-1) as SyncLoaderStatus;

    expect(last.done).toBe(true);
    expect(last.relays["wss://relay/"].state).toBe("error");
  });

  it("limits how many relays load concurrently", async () => {
    const eventStore = new EventStore();

    // Hold the first relay's support check open so the second cannot start under concurrency 1
    const gate = new Subject<number[]>();
    const getSupported = vi
      .fn()
      .mockReturnValueOnce(gate)
      .mockReturnValueOnce(of([1]));
    const request = vi.fn().mockReturnValue(of());
    const sync = vi.fn();

    const loader = createSyncLoader({ eventStore, request, getSupported, sync });
    const { events$ } = loader({ relays: ["wss://one/", "wss://two/"], filter, concurrency: 1 });

    const sub = events$.subscribe();
    await new Promise((resolve) => setTimeout(resolve, 0));

    // Only the first relay has started
    expect(getSupported).toHaveBeenCalledTimes(1);

    // Let the first relay finish, then the second should start
    gate.next([1]);
    gate.complete();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(getSupported).toHaveBeenCalledTimes(2);
    sub.unsubscribe();
  });

  it("loads relays from an observable as they are discovered without restarting running relays", async () => {
    const eventStore = new EventStore();
    const a = user.note("a");
    const b = user.note("b");

    const relays$ = new Subject<string[]>();
    const getSupported = vi.fn().mockResolvedValue([1]);
    const request = vi.fn().mockReturnValueOnce(asyncOf(a)).mockReturnValueOnce(asyncOf(b));

    const loader = createSyncLoader({ eventStore, request, getSupported, getMaxLimit: async () => 500, sync: vi.fn() });
    const { status$, events$ } = loader({ relays: relays$, filter });

    const statuses: SyncLoaderStatus[] = [];
    status$.subscribe((status) => statuses.push(status));
    const events = collect(events$);
    await new Promise((resolve) => setTimeout(resolve, 0));

    // Not done before the first relay list arrives
    expect(statuses.at(-1)?.done).toBe(false);

    relays$.next(["wss://one/"]);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(statuses.at(-1)?.done).toBe(true);

    // A repeated relay is ignored and only the new relay starts loading
    relays$.next(["wss://one/", "wss://two/"]);
    relays$.complete();

    expect((await events).map((e) => e.content)).toEqual(["a", "b"]);
    expect(getSupported).toHaveBeenCalledTimes(2);
    expect(Object.keys(statuses.at(-1)!.relays)).toEqual(["wss://one/", "wss://two/"]);
    expect(statuses.at(-1)?.done).toBe(true);
  });

  it("applies the concurrency cap to relays from an observable", async () => {
    const eventStore = new EventStore();

    const gate = new Subject<number[]>();
    const getSupported = vi
      .fn()
      .mockReturnValueOnce(gate)
      .mockReturnValueOnce(of([1]));
    const request = vi.fn().mockReturnValue(of());

    const relays$ = new Subject<string[]>();
    const loader = createSyncLoader({ eventStore, request, getSupported, sync: vi.fn() });
    const sub = loader({ relays: relays$, filter, concurrency: 1 }).events$.subscribe();
    await new Promise((resolve) => setTimeout(resolve, 0));

    // Each emission is the full relay list
    relays$.next(["wss://one/"]);
    relays$.next(["wss://one/", "wss://two/"]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(getSupported).toHaveBeenCalledTimes(1);

    gate.next([1]);
    gate.complete();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(getSupported).toHaveBeenCalledTimes(2);
    sub.unsubscribe();
  });

  it("stops a relay that is removed from an observable relay list", async () => {
    const eventStore = new EventStore();
    const teardown = vi.fn();
    const getSupported = vi.fn().mockResolvedValue([1]);
    // The first relay never finishes, the second completes immediately
    const request = vi
      .fn()
      .mockReturnValueOnce(new Observable(() => teardown))
      .mockReturnValue(of());

    const relays$ = new Subject<string[]>();
    const loader = createSyncLoader({ eventStore, request, getSupported, sync: vi.fn() });
    const { status$, events$ } = loader({ relays: relays$, filter });

    const statuses: SyncLoaderStatus[] = [];
    status$.subscribe((status) => statuses.push(status));
    const sub = events$.subscribe();
    await new Promise((resolve) => setTimeout(resolve, 0));

    relays$.next(["wss://one/", "wss://two/"]);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(statuses.at(-1)?.done).toBe(false);

    relays$.next(["wss://two/"]);
    expect(teardown).toHaveBeenCalledTimes(1);
    expect(Object.keys(statuses.at(-1)!.relays)).toEqual(["wss://two/"]);
    expect(statuses.at(-1)?.done).toBe(true);
    sub.unsubscribe();
  });

  it("skips a queued relay that is removed before it starts", async () => {
    const eventStore = new EventStore();
    const gate = new Subject<number[]>();
    const getSupported = vi
      .fn()
      .mockReturnValueOnce(gate)
      .mockReturnValue(of([1]));
    const request = vi.fn().mockReturnValue(of());

    const relays$ = new Subject<string[]>();
    const loader = createSyncLoader({ eventStore, request, getSupported, sync: vi.fn() });
    const sub = loader({ relays: relays$, filter, concurrency: 1 }).events$.subscribe();
    await new Promise((resolve) => setTimeout(resolve, 0));

    relays$.next(["wss://one/", "wss://two/"]);
    relays$.next(["wss://one/"]);
    gate.next([1]);
    gate.complete();
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(getSupported.mock.calls.map((call) => call[0])).toEqual(["wss://one/"]);
    sub.unsubscribe();
  });

  it("starts a fresh load for a relay that is removed and added again", async () => {
    const eventStore = new EventStore();
    const getSupported = vi.fn().mockResolvedValue([1]);
    const request = vi.fn().mockReturnValueOnce(NEVER).mockReturnValue(of());

    const relays$ = new Subject<string[]>();
    const loader = createSyncLoader({ eventStore, request, getSupported, sync: vi.fn() });
    const { status$ } = loader({ relays: relays$, filter });

    const statuses: SyncLoaderStatus[] = [];
    const sub = status$.subscribe((status) => statuses.push(status));
    await new Promise((resolve) => setTimeout(resolve, 0));

    relays$.next(["wss://one/"]);
    await new Promise((resolve) => setTimeout(resolve, 10));
    relays$.next([]);
    relays$.next(["wss://one/"]);
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(getSupported).toHaveBeenCalledTimes(2);
    expect(statuses.at(-1)?.relays["wss://one/"].state).toBe("complete");
    sub.unsubscribe();
  });

  it("completes when an observable relay list completes without relays", async () => {
    const eventStore = new EventStore();
    const loader = createSyncLoader({ eventStore, request: vi.fn(), getSupported: vi.fn(), sync: vi.fn() });
    const { status$ } = loader({ relays: of([]), filter });

    const statuses = await collect(status$);
    expect(statuses.at(-1)?.done).toBe(true);
  });

  it("marks an observable relay list that completes without emitting as done", async () => {
    const eventStore = new EventStore();
    const loader = createSyncLoader({ eventStore, request: vi.fn(), getSupported: vi.fn(), sync: vi.fn() });
    const { status$ } = loader({ relays: EMPTY, filter });

    const statuses = await collect(status$);
    expect(statuses.map((status) => status.done)).toEqual([false, true]);
  });

  it("replays the latest status to a status$ subscriber that joins after the run started", async () => {
    const eventStore = new EventStore();
    const a = user.note("a");

    // Keep the sync open so the run stays mid-flight while status$ subscribes late
    const syncSubject = new Subject<NostrEvent>();
    const sync = vi.fn().mockReturnValue(syncSubject);
    const request = vi.fn().mockReturnValue(of());
    const getSupported = vi.fn().mockResolvedValue([1, 77]);

    const loader = createSyncLoader({ eventStore, request, getSupported, sync });
    const { status$, events$ } = loader({ relays: ["wss://relay/"], filter, timeout: false });

    // Subscribe to events$ first; the run starts before status$ joins
    const events: NostrEvent[] = [];
    const eventsSub = events$.subscribe((event) => events.push(event));
    await new Promise((resolve) => setTimeout(resolve, 0));

    // status$ joins late and should immediately receive the current (loading) status
    const statuses: SyncLoaderStatus[] = [];
    const statusSub = status$.subscribe((status) => statuses.push(status));
    expect(statuses.length).toBeGreaterThan(0);
    expect(statuses.at(-1)!.relays["wss://relay/"].state).toBe("loading");

    // Completing the sync finishes both observables
    syncSubject.next(a);
    syncSubject.complete();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(statuses.at(-1)!.done).toBe(true);
    expect(events).toEqual([a]);

    eventsSub.unsubscribe();
    statusSub.unsubscribe();
  });

  it("does not count events the store rejects in loaded", async () => {
    const eventStore = new EventStore();
    const valid = user.note("valid");
    // An already-expired event is rejected by the store
    const expired = user.event({ content: "expired", tags: [["expiration", "1"]] });

    const sync = vi.fn().mockReturnValue(of(valid, expired));
    const request = vi.fn().mockReturnValue(of());
    const getSupported = vi.fn().mockResolvedValue([1, 77]);

    const loader = createSyncLoader({ eventStore, request, getSupported, sync });
    const { status$, events$ } = loader({ relays: ["wss://relay/"], filter });

    const statusPromise = collect(status$);
    const events = await collect(events$);
    const last = (await statusPromise).at(-1) as SyncLoaderStatus;

    // Only the accepted event is emitted and counted
    expect(events).toEqual([valid]);
    expect(last.loaded).toBe(1);
  });

  it.each([new Error("filter rejected"), "filter rejected"])(
    "retains the fallback reason in loading and completed statuses (%s)",
    async (reason) => {
      const eventStore = new EventStore();
      const sync = vi.fn().mockReturnValue(throwError(reason));
      const request = vi.fn().mockReturnValue(of());
      const getSupported = vi.fn().mockResolvedValue([1, 77]);
      const loader = createSyncLoader({ eventStore, request, getSupported, sync });
      const statuses = await collect(loader({ relays: ["wss://relay/"], filter }).status$);
      const fallback = statuses.find(
        (s) => s.relays["wss://relay/"].state === "loading" && s.relays["wss://relay/"].method === "request",
      );
      expect(fallback?.relays["wss://relay/"].fallbackReason?.message).toBe("filter rejected");
      const final = statuses.at(-1)!.relays["wss://relay/"];
      expect(final.state).toBe("complete");
      expect(final.fallbackReason).toBe(fallback?.relays["wss://relay/"].fallbackReason);
      if (reason instanceof Error) expect(final.fallbackReason).toBe(reason);
      expect(final.error).toBeUndefined();
      expect(statuses[0].relays["wss://relay/"].fallbackReason).toBeUndefined();
    },
  );

  it("retains the stall timeout as the fallback reason", async () => {
    const loader = createSyncLoader({
      eventStore: new EventStore(),
      sync: () => NEVER,
      request: () => of(),
      getSupported: async () => [77],
    });
    const statuses = await collect(loader({ relays: ["wss://relay/"], filter, timeout: 20 }).status$);
    const final = statuses.at(-1)!.relays["wss://relay/"];
    expect(final.state).toBe("complete");
    expect(final.fallbackReason?.message).toContain("timed out waiting for progress");
    expect(final.error).toBeUndefined();
  });

  it("leaves the fallback reason unset for a direct request", async () => {
    const loader = createSyncLoader({
      eventStore: new EventStore(),
      sync: () => NEVER,
      request: () => of(),
      getSupported: async () => [1],
    });
    const statuses = await collect(loader({ relays: ["wss://relay/"], filter }).status$);
    expect(statuses.at(-1)!.relays["wss://relay/"].fallbackReason).toBeUndefined();
  });

  it("retains both failures when the fallback request fails", async () => {
    const reason = new Error("negentropy rejected");
    const error = new Error("request rejected");
    const loader = createSyncLoader({
      eventStore: new EventStore(),
      sync: () => throwError(reason),
      request: () => throwError(error),
      getSupported: async () => [77],
    });
    const statuses = await collect(loader({ relays: ["wss://relay/"], filter }).status$);
    expect(statuses.at(-1)!.relays["wss://relay/"]).toMatchObject({
      state: "error",
      method: "request",
      fallbackReason: reason,
      error,
    });
  });

  it("suspends the stall guard while a slow onAuthRequired handler is running (D-16)", async () => {
    const eventStore = new EventStore();
    const a = user.note("a");
    const request = vi.fn();
    const getSupported = vi.fn().mockResolvedValue([1, 77]);

    // The handler takes 40ms to resolve, longer than the loader's 20ms stall-guard budget
    const onAuthRequired = vi.fn().mockImplementation(() => new Promise((resolve) => setTimeout(resolve, 40)));

    // Mirrors what a real relay's authRetryOperator does: invoke the (wrapped) handler, then emit once
    // it settles
    const sync = vi.fn().mockImplementation((_url: unknown, _filter: unknown, opts: SyncMethodOptions) => {
      return new Observable<NostrEvent>((observer) => {
        Promise.resolve(opts.onAuthRequired?.(authContext())).then(() => {
          observer.next(a);
          observer.complete();
        });
      });
    });

    const loader = createSyncLoader({ eventStore, request, getSupported, sync });
    const { status$, events$ } = loader({
      relays: ["wss://relay/"],
      filter,
      timeout: 20,
      onAuthRequired,
      authTimeout: false,
    });

    const statusPromise = collect(status$);
    const events = await collect(events$);
    const last = (await statusPromise).at(-1) as SyncLoaderStatus;

    expect(events).toEqual([a]);
    expect(last.relays["wss://relay/"].state).toBe("complete");
    expect(request).not.toHaveBeenCalled();
  });

  // HELD-OUT: reserved for RESEARCH Assumption A2. Suspending only for the duration of the handler call
  // (not the post-handler wait) makes this fail — verified empirically before landing this test (see the
  // plan summary's RED observation).
  it("suspends the stall guard through the post-handler auth wait, not just the handler call (D-16)", async () => {
    const eventStore = new EventStore();
    const a = user.note("a");
    const request = vi.fn();
    const getSupported = vi.fn().mockResolvedValue([1, 77]);

    // The handler resolves almost immediately...
    const onAuthRequired = vi.fn().mockResolvedValue(undefined);

    const sync = vi.fn().mockImplementation((_url: unknown, _filter: unknown, opts: SyncMethodOptions) => {
      return new Observable<NostrEvent>((observer) => {
        Promise.resolve(opts.onAuthRequired?.(authContext())).then(() => {
          // ...but the underlying stream (mirroring a slow post-handler authSatisfied$ wait) emits
          // nothing for longer than the loader's own 20ms stall-guard budget before finally emitting
          setTimeout(() => {
            observer.next(a);
            observer.complete();
          }, 40);
        });
      });
    });

    const loader = createSyncLoader({ eventStore, request, getSupported, sync });
    const { status$, events$ } = loader({
      relays: ["wss://relay/"],
      filter,
      timeout: 20,
      onAuthRequired,
      authTimeout: 100,
    });

    const statusPromise = collect(status$);
    const events = await collect(events$);
    const last = (await statusPromise).at(-1) as SyncLoaderStatus;

    expect(events).toEqual([a]);
    expect(last.relays["wss://relay/"].state).toBe("complete");
    expect(request).not.toHaveBeenCalled();
  });

  it("errors the relay without falling back when negentropy sync fails with an auth error name (D-16)", async () => {
    const eventStore = new EventStore();
    const authError = Object.assign(new Error("auth-required: please authenticate"), { name: "AuthTimeoutError" });

    const sync = vi.fn().mockReturnValue(throwError(authError));
    const request = vi.fn().mockReturnValue(of());
    const getSupported = vi.fn().mockResolvedValue([1, 77]);

    const loader = createSyncLoader({ eventStore, request, getSupported, sync });
    const { status$, events$ } = loader({ relays: ["wss://relay/"], filter });

    const statusPromise = collect(status$);
    events$.subscribe();
    const last = (await statusPromise).at(-1) as SyncLoaderStatus;

    expect(last.relays["wss://relay/"].state).toBe("error");
    expect(last.relays["wss://relay/"].error?.name).toBe("AuthTimeoutError");
    expect(last.relays["wss://relay/"].fallbackReason).toBeUndefined();
    expect(request).not.toHaveBeenCalled();
  });

  it("still falls back to a request when negentropy sync fails with a non-auth error (D-16)", async () => {
    const eventStore = new EventStore();
    const a = user.note("a");

    const sync = vi.fn().mockReturnValue(throwError());
    const request = vi.fn().mockReturnValueOnce(of(a)).mockReturnValueOnce(of());
    const getSupported = vi.fn().mockResolvedValue([1, 77]);

    const loader = createSyncLoader({ eventStore, request, getSupported, getMaxLimit: async () => 500, sync });
    const { events$ } = loader({ relays: ["wss://relay/"], filter });

    const events = await collect(events$);

    expect(events).toEqual([a]);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("maps only received sync results to loader events", async () => {
    const eventStore = new EventStore();
    const a = user.note("received");
    const sync = vi
      .fn()
      .mockReturnValue(
        of(
          { type: "sent", from: "wss://relay/", event: a, response: { ok: true, from: "wss://relay/" } },
          { type: "send-failed", from: "wss://relay/", event: a, error: new Error("rejected") },
          { type: "relay-failed", from: "wss://other/", error: new Error("offline") },
          { type: "received", from: "wss://relay/", event: a },
        ),
      );
    const request = vi.fn().mockReturnValue(of());
    const loader = createSyncLoader({
      eventStore,
      request,
      getSupported: vi.fn().mockResolvedValue([77]),
      sync: sync as any,
    });

    const events = await collect(loader({ relays: ["wss://relay/"], filter }).events$);

    expect(events).toEqual([a]);
    expect(request).not.toHaveBeenCalled();
  });
});

/** Returns an observable that errors immediately with `error`, defaulting to a generic sync failure */
function throwError(error: Error = new Error("sync failed")): Observable<never> {
  return new Observable((observer) => observer.error(error));
}

describe("sync progress watchdog", () => {
  it.each([NaN, Infinity, -Infinity, 2_147_483_648])("rejects unsupported timeout %s before scheduling", (timeout) => {
    const loader = createSyncLoader({
      eventStore: new EventStore(),
      request: () => NEVER,
      sync: () => EMPTY,
      getSupported: () => [],
    });
    expect(() => loader({ relays: ["wss://relay/"], filter: {}, timeout })).toThrow(RangeError);
  });
  it.each([false, true])(
    "preserves overlapping auth budgets (progress closes auth: %s)",
    async (progressClosesAuth) => {
      vi.useFakeTimers();
      try {
        const source = new Subject<NostrEvent>();
        let methodOptions!: SyncMethodOptions;
        const loader = createSyncLoader({
          eventStore: new EventStore(),
          getSupported: () => [],
          request: (_url, _filter, options) => {
            methodOptions = options!;
            return source;
          },
          sync: () => EMPTY,
        });
        const statuses: SyncLoaderStatus[] = [];
        loader({ relays: ["wss://relay/"], filter: {}, timeout: 100, authTimeout: 50 }).status$.subscribe((status) => {
          statuses.push(status);
        });

        await vi.advanceTimersByTimeAsync(30);
        methodOptions.onAuthRequired?.(authContext());
        await vi.advanceTimersByTimeAsync(10);
        methodOptions.onAuthRequired?.(authContext());
        await vi.advanceTimersByTimeAsync(30);
        if (progressClosesAuth) source.next(user.note("authenticated"));

        // Without progress the last phase closes at 90ms, leaving the original 70ms budget.
        // Progress at 70ms closes both phases and grants a full 100ms instead.
        await vi.advanceTimersByTimeAsync(progressClosesAuth ? 99 : 89);
        expect(statuses.at(-1)?.relays["wss://relay/"].state).toBe("loading");
        await vi.advanceTimersByTimeAsync(1);
        expect(statuses.at(-1)?.relays["wss://relay/"].state).toBe("error");
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each(["complete", "error", "unsubscribe", "disabled"] as const)("cleans up the watchdog on %s", async (ending) => {
    vi.useFakeTimers();
    const scheduleTimeout = vi.spyOn(globalThis, "setTimeout");
    const scheduleInterval = vi.spyOn(globalThis, "setInterval");
    try {
      const source = new Subject<NostrEvent>();
      const loader = createSyncLoader({
        eventStore: new EventStore(),
        getSupported: () => [],
        request: () => source,
        sync: () => EMPTY,
      });
      const subscription = loader({
        relays: ["wss://relay/"],
        filter: {},
        timeout: ending === "disabled" ? false : 100,
      }).status$.subscribe();
      await vi.advanceTimersByTimeAsync(0);

      if (ending === "disabled") {
        expect(scheduleTimeout).not.toHaveBeenCalled();
        expect(scheduleInterval).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1_000);
      } else {
        expect(vi.getTimerCount()).toBeGreaterThan(0);
      }

      if (ending === "complete") source.complete();
      else if (ending === "error") source.error(new Error("request failed"));
      else subscription.unsubscribe();

      expect(vi.getTimerCount()).toBe(0);
    } finally {
      scheduleTimeout.mockRestore();
      scheduleInterval.mockRestore();
      vi.useRealTimers();
    }
  });

  it.each([false, true])("bounds timer allocations for duplicate event bursts (negentropy: %s)", async (negentropy) => {
    vi.useFakeTimers();
    const scheduleTimeout = vi.spyOn(globalThis, "setTimeout");
    const scheduleInterval = vi.spyOn(globalThis, "setInterval");
    const timerAllocations = () => scheduleTimeout.mock.calls.length + scheduleInterval.mock.calls.length;
    try {
      const events = Array.from({ length: 10_000 }, (_, index): NostrEvent => ({
        id: index.toString(16).padStart(64, "0"),
        pubkey: user.pubkey,
        sig: "b".repeat(128),
        kind: 1,
        created_at: 100_000 - index,
        content: "",
        tags: [],
      }));
      const source = new Subject<NostrEvent>();
      const loader = createSyncLoader({
        eventStore: new EventStore({ verifyEvent: () => true }),
        getSupported: () => [negentropy ? 77 : 1],
        getMaxLimit: () => 20_000,
        request: () => source,
        sync: () => source,
      });
      const statuses = collect(
        loader({ relays: ["wss://one.test", "wss://two.test"], filter: { kinds: [1] } }).status$,
      );
      await vi.advanceTimersByTimeAsync(0);
      const allocationsBeforeBurst = timerAllocations();

      for (const event of events) source.next(event);
      source.complete();

      expect((await statuses).at(-1)?.loaded).toBe(10_000);
      // Includes the shared status timer, but must not grow with the 20,000 deliveries.
      expect(timerAllocations() - allocationsBeforeBurst).toBeLessThanOrEqual(3);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      scheduleTimeout.mockRestore();
      scheduleInterval.mockRestore();
      vi.useRealTimers();
    }
  });

  it("extends the deadline for progress-only sync messages without allocating timers", async () => {
    vi.useFakeTimers();
    const scheduleTimeout = vi.spyOn(globalThis, "setTimeout");
    const scheduleInterval = vi.spyOn(globalThis, "setInterval");
    const timerAllocations = () => scheduleTimeout.mock.calls.length + scheduleInterval.mock.calls.length;
    try {
      const source = new Subject<{ type: "relay-failed"; from: string; error: Error }>();
      const request = vi.fn().mockReturnValue(NEVER);
      const loader = createSyncLoader({
        eventStore: new EventStore(),
        getSupported: () => [77],
        request,
        sync: () => source,
      });
      const subscription = loader({ relays: ["wss://relay/"], filter: {}, timeout: 100 }).status$.subscribe();
      await vi.advanceTimersByTimeAsync(80);
      const allocationsBeforeBurst = timerAllocations();

      const progress = { type: "relay-failed" as const, from: "wss://other/", error: new Error("offline") };
      for (let index = 0; index < 10_000; index++) source.next(progress);
      expect(timerAllocations()).toBe(allocationsBeforeBurst);

      await vi.advanceTimersByTimeAsync(99);
      expect(request).not.toHaveBeenCalled();
      expect(timerAllocations()).toBe(allocationsBeforeBurst + 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(request).toHaveBeenCalledOnce();

      subscription.unsubscribe();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      scheduleTimeout.mockRestore();
      scheduleInterval.mockRestore();
      vi.useRealTimers();
    }
  });
});

// 13-13: WR-03/WR-04 gap closure. Kept as its own describe block (not folded into "createSyncLoader"
// above) so later additions can append alongside it without disturbing this file's existing structure.
describe("13-13: handler-less auth-phase suspension and auth-phase timer lifetime (WR-03/WR-04)", () => {
  const filter: Filter = { kinds: [1], authors: [user.pubkey] };

  it("re-arms fallback timeout after a non-auth failure with an open auth phase", async () => {
    vi.useFakeTimers();
    try {
      const eventStore = new EventStore();
      const request = vi.fn().mockReturnValue(NEVER);
      const sync = vi.fn().mockImplementation(
        (_url: unknown, _filter: unknown, opts: SyncMethodOptions) =>
          new Observable((observer) => {
            void opts.onAuthRequired?.(authContext());
            observer.error(new Error("transport failed"));
          }),
      );
      const loader = createSyncLoader({ eventStore, request, getSupported: vi.fn().mockResolvedValue([77]), sync });
      const statuses: SyncLoaderStatus[] = [];
      const { status$, events$ } = loader({ relays: ["wss://relay/"], filter, timeout: 20, authTimeout: false });
      status$.subscribe((status) => statuses.push(status));
      events$.subscribe();

      await vi.advanceTimersByTimeAsync(0);
      expect(request).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(25);

      expect(statuses.at(-1)?.relays["wss://relay/"].state).toBe("error");
    } finally {
      vi.useRealTimers();
    }
  });

  it("suspends the stall guard for a handler-less caller when the relay requires auth (WR-03)", async () => {
    const eventStore = new EventStore();
    const a = user.note("a");
    // The fallback path must never actually be reached once the fix holds; configured to fail loudly
    // (rather than complete emptily) so a pre-fix fallback trip surfaces as the relay's final ERROR
    // state, not a misleadingly "complete" empty result
    const request = vi.fn().mockReturnValue(throwError());
    const getSupported = vi.fn().mockResolvedValue([1, 77]);

    // No onAuthRequired anywhere in the loader options. Mirrors what a real relay's authRetryOperator
    // does: invoke the (always-installed, WR-03) wrapper, then wait noticeably longer than the loader's
    // small stall-guard budget before emitting — the shape of a relay-side wait for out-of-band auth
    // under D-14
    const sync = vi.fn().mockImplementation((_url: unknown, _filter: unknown, opts: SyncMethodOptions) => {
      return new Observable<NostrEvent>((observer) => {
        Promise.resolve(opts.onAuthRequired?.(authContext())).then(() => {
          setTimeout(() => {
            observer.next(a);
            observer.complete();
          }, 40);
        });
      });
    });

    const loader = createSyncLoader({ eventStore, request, getSupported, sync });
    const { status$, events$ } = loader({
      relays: ["wss://relay/"],
      filter,
      timeout: 20,
      authTimeout: 100,
    });

    const statusPromise = collect(status$);
    const events = await collect(events$);
    const last = (await statusPromise).at(-1) as SyncLoaderStatus;

    // RED (pre-fix): last.relays["wss://relay/"].state read "error" (the handler-less call was a no-op,
    // the 20ms stall clock ran through the 40ms wait, timed out, fell back to a throwing request, and
    // the relay errored) and events read [] instead of [a]. See the SUMMARY for the recorded values.
    expect(events).toEqual([a]);
    expect(last.relays["wss://relay/"].state).toBe("complete");
    expect(request).not.toHaveBeenCalled();
  });

  // Control, not a RED observation of its own: proves the WR-03 fix does not become a permanent disarm.
  // Must pass both before and after the fix — a handler-less caller's suspension is bounded by
  // authTimeout, not turned off.
  it("still errors a handler-less caller once authTimeout elapses with no relay response (WR-03 control)", async () => {
    const eventStore = new EventStore();
    const request = vi.fn().mockReturnValue(throwError());
    const getSupported = vi.fn().mockResolvedValue([1, 77]);

    // Opens the auth phase (invokes the wrapper) and then never emits or completes at all
    const sync = vi.fn().mockImplementation((_url: unknown, _filter: unknown, opts: SyncMethodOptions) => {
      return new Observable<NostrEvent>((observer) => {
        void opts.onAuthRequired?.(authContext());
      });
    });

    const loader = createSyncLoader({ eventStore, request, getSupported, sync });
    const { status$, events$ } = loader({
      relays: ["wss://relay/"],
      filter,
      timeout: 20,
      authTimeout: 30,
    });

    const statusPromise = collect(status$);
    events$.subscribe();
    const last = (await statusPromise).at(-1) as SyncLoaderStatus;

    expect(last.relays["wss://relay/"].state).toBe("error");
  });

  it("clears the auth-phase timer when the run is torn down before the phase closes (WR-04)", async () => {
    vi.useFakeTimers();
    try {
      const eventStore = new EventStore();
      const request = vi.fn();
      const getSupported = vi.fn().mockResolvedValue([1, 77]);

      // Opens the auth phase and then never emits or completes — the phase's own timer is still
      // pending when the run below is torn down
      const sync = vi.fn().mockImplementation((_url: unknown, _filter: unknown, opts: SyncMethodOptions) => {
        return new Observable<NostrEvent>((observer) => {
          void opts.onAuthRequired?.(authContext());
        });
      });

      const loader = createSyncLoader({ eventStore, request, getSupported, sync });
      const { events$ } = loader({
        relays: ["wss://relay/"],
        filter,
        timeout: false,
        authTimeout: 10_000,
      });

      // Baseline before subscribing — no timer of this test's own is armed anywhere else, so the
      // assertions below can be an exact zero rather than a relative delta
      const baseline = vi.getTimerCount();
      const sub = events$.subscribe();

      // Drive the run far enough (past the asapScheduler microtask hop, getSupported's promise, and
      // sync()'s synchronous handler invocation) for the auth phase's own close-timer to be armed.
      // advanceTimersByTimeAsync is required over the synchronous form: the run starts on asapScheduler,
      // which is microtask-based, so a synchronous advance would never get it moving.
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBeGreaterThan(baseline);

      // Tear the run down by unsubscribing — nothing else will ever close this phase now
      sub.unsubscribe();

      // RED (pre-fix): this read baseline + 1 — no finalize hook existed to force-close the still-open
      // phase on unsubscribe, so its 10s close-timer survived teardown. See the SUMMARY for the actual
      // recorded pre-fix count.
      expect(vi.getTimerCount()).toBe(baseline);

      // Advancing well past authTimeout afterwards must produce no further emission and run no leaked
      // callback
      await vi.advanceTimersByTimeAsync(20_000);
      expect(vi.getTimerCount()).toBe(baseline);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not arm a fresh timer when a handler settles after its phase was already force-closed (WR-04)", async () => {
    vi.useFakeTimers();
    try {
      const eventStore = new EventStore();
      const a = user.note("a");
      const request = vi.fn();
      const getSupported = vi.fn().mockResolvedValue([1, 77]);

      let resolveHandler!: () => void;
      const onAuthRequired = vi.fn().mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            resolveHandler = resolve;
          }),
      );

      // Invokes the wrapper, then emits on the next microtask — forceCloseAuthPhases runs on every
      // stream emission (D-16), force-closing the phase while the handler above is still pending. The
      // emission must not be synchronous: mapEventsToStore's internal share()/mergeWith combination
      // re-subscribes (and re-runs) a fully synchronous source, which would double-invoke the wrapper —
      // the exact gotcha this file's own asyncOf() helper exists to avoid
      const sync = vi.fn().mockImplementation((_url: unknown, _filter: unknown, opts: SyncMethodOptions) => {
        return new Observable<NostrEvent>((observer) => {
          void opts.onAuthRequired?.(authContext());
          Promise.resolve().then(() => {
            observer.next(a);
            observer.complete();
          });
        });
      });

      const loader = createSyncLoader({ eventStore, request, getSupported, sync });
      const { events$ } = loader({
        relays: ["wss://relay/"],
        filter,
        timeout: false,
        onAuthRequired,
        authTimeout: 10_000,
      });

      const baseline = vi.getTimerCount();
      const sub = events$.subscribe();

      // Drive the run to completion: the handler is still pending when its phase force-closes
      await vi.advanceTimersByTimeAsync(0);
      expect(onAuthRequired).toHaveBeenCalledTimes(1);

      // Resolve the handler's promise well after the force-close, and flush — this is the leak path:
      // scheduleClose() runs against an already-closed phase
      resolveHandler();
      await vi.advanceTimersByTimeAsync(0);

      // RED (pre-fix): this read baseline + 1 — scheduleClose() armed a fresh authTimeout-long timer
      // against an already-closed phase, and nothing would ever clear it. See the SUMMARY for the
      // actual recorded pre-fix count.
      expect(vi.getTimerCount()).toBe(baseline);

      sub.unsubscribe();
    } finally {
      vi.useRealTimers();
    }
  });
});

// 13-12: RAUTH-08 gap closure. These are CONTRACT tests against the loader's injected request/sync
// functions (D-06: applesauce-loaders depends only on applesauce-core, nanoid and rxjs — it does not
// import applesauce-relay, even as a devDependency). The two error `.name` strings used below
// ("AuthRequiredError" / "AuthHandlerError", alongside the pre-existing "AuthTimeoutError" coverage
// above) are load-bearing wire between packages: they must stay in lockstep with the pinned values
// RELAY_AUTH_ERROR_NAMES duck-types against (sync-loader.ts) and that AuthRequiredError/AuthHandlerError/
// AuthTimeoutError construct (packages/relay/src/relay.ts) — a rename in either place silently breaks
// the D-16 no-fallback guard with no compiler error to catch it.
describe("13-12: D-16 all-name coverage and the paginated path's own bound", () => {
  const filter: Filter = { kinds: [1], authors: [user.pubkey] };

  it.each([new RelayAuthChallengeTimeoutError("wss://relay/"), new RelayAuthChallengeChangedError("wss://relay/")])(
    "rethrows the actual terminal %s instance without request fallback",
    async (authError) => {
      const eventStore = new EventStore();
      const sync = vi.fn().mockReturnValue(throwError(authError));
      const request = vi.fn().mockReturnValue(of());
      const loader = createSyncLoader({ eventStore, request, getSupported: vi.fn().mockResolvedValue([77]), sync });
      const { status$, events$ } = loader({ relays: ["wss://relay/"], filter });

      const statusPromise = collect(status$);
      events$.subscribe();
      const last = (await statusPromise).at(-1) as SyncLoaderStatus;
      expect(last.relays["wss://relay/"].error).toBe(authError);
      expect(request).not.toHaveBeenCalled();
    },
  );

  it.each(["AuthRequiredError", "AuthHandlerError"])(
    "errors the relay without falling back when negentropy sync fails with a %s name (D-16)",
    async (name) => {
      const eventStore = new EventStore();
      const authError = Object.assign(new Error("auth-required: please authenticate"), { name });

      const sync = vi.fn().mockReturnValue(throwError(authError));
      const request = vi.fn().mockReturnValue(of());
      const getSupported = vi.fn().mockResolvedValue([1, 77]);

      const loader = createSyncLoader({ eventStore, request, getSupported, sync });
      const { status$, events$ } = loader({ relays: ["wss://relay/"], filter });

      const statusPromise = collect(status$);
      events$.subscribe();
      const last = (await statusPromise).at(-1) as SyncLoaderStatus;

      // Paired negative control for this whole set lives above at "still falls back to a request when
      // negentropy sync fails with a non-auth error (D-16)" — an unrecognised error name DOES fall back
      // and DOES call request(), proving this guard actually discriminates rather than always refusing
      // to fall back.
      expect(last.relays["wss://relay/"].state).toBe("error");
      expect(last.relays["wss://relay/"].error?.name).toBe(name);
      expect(request).not.toHaveBeenCalled();
    },
  );

  it("does not add its own retry layer on top of the paginated path's own terminal auth failure", async () => {
    const eventStore = new EventStore();
    // The terminal outcome a real relay.request() now produces once its own authRetries budget is
    // spent (packages/relay/src/relay.ts's AuthRequiredError, constructed at authRetryOperator's
    // exhausted outcome) — the bound itself is proven at the wire level by plan 13-09. This test pins
    // that the loader does not layer its own unbounded retry on top of that already-terminal failure:
    // exactly one request() call, not a ceiling.
    const exhaustedAuth = Object.assign(new Error("auth-required: please authenticate"), {
      name: "AuthRequiredError",
    });
    const request = vi.fn().mockReturnValue(throwError(exhaustedAuth));
    // No NIP-77 support, so the loader pages through a REQ directly — the branch just above the D-16
    // guard
    const getSupported = vi.fn().mockResolvedValue([1]);
    const sync = vi.fn();

    const loader = createSyncLoader({ eventStore, request, getSupported, sync });
    const { status$, events$ } = loader({ relays: ["wss://relay/"], filter });

    const statusPromise = collect(status$);
    events$.subscribe();
    const last = (await statusPromise).at(-1) as SyncLoaderStatus;

    expect(request).toHaveBeenCalledTimes(1);
    expect(last.relays["wss://relay/"].state).toBe("error");
    expect(last.relays["wss://relay/"].error?.name).toBe("AuthRequiredError");
    expect(sync).not.toHaveBeenCalled();
  });
});

// 14-02: D-18 regression guard. Pins the derive-once-per-relay property of the request logger
// hoisted out of buildRelayStream's switchMap projector, rather than any log line's rendered text,
// per the standing Verification Standard (assert against a value derived from the design, not from
// an observed run).
describe("14-02: sync-loader's request logger is derived once per relay (D-18)", () => {
  const filter: Filter = { kinds: [1], authors: [user.pubkey] };

  /** A minimal spy standing in for an injected `Debugger`: `.extend(ns)` records the
   *  namespace and returns a fresh chainable stub (mirroring the real `Debugger`'s callable +
   *  `.extend()` shape); calling the returned function is a no-op. Cast to `Debugger` since
   *  it satisfies only the call/`.extend()` shape this file's log sites actually use. */
  function spyExtendLogger(): { logger: Debugger; extendCalls: string[] } {
    const extendCalls: string[] = [];
    const node = (): Debugger => {
      const fn = ((..._args: unknown[]) => {}) as unknown as Debugger;
      (fn as unknown as { extend: (ns: string) => Debugger }).extend = (ns: string) => {
        extendCalls.push(ns);
        return node();
      };
      return fn;
    };
    return { logger: node(), extendCalls };
  }

  it("derives the per-url request logger exactly once, even when negentropy sync never needs it", async () => {
    const eventStore = new EventStore();
    const a = user.note("a");

    // Negentropy sync succeeds immediately — the paginated request path (and its logger) is never
    // exercised on this run, so this scenario is what distinguishes a derive-once-per-relay design
    // (always derives, unconditionally, once per buildRelayStream(url) call) from the pre-fix
    // per-call derivation buried inside request$() (only evaluated when request$() is actually
    // invoked, i.e. zero times here)
    const sync = vi.fn().mockReturnValue(of(a));
    const request = vi.fn();
    const getSupported = vi.fn().mockResolvedValue([1, 77]);
    const { logger, extendCalls } = spyExtendLogger();

    const loader = createSyncLoader({ eventStore, request, getSupported, sync, logger });
    const { events$ } = loader({ relays: ["wss://relay/"], filter });

    await collect(events$);

    expect(sync).toHaveBeenCalledTimes(1);
    expect(request).not.toHaveBeenCalled();
    // Design: one relay -> one request-logger derivation (D-18), regardless of which loading path
    // (negentropy vs paginated request) actually ends up being used for this load
    expect(extendCalls.filter((ns) => ns === "request")).toHaveLength(1);
    // WR-07: also assert the TOTAL extend() count for this run, not just one filtered namespace — a
    // guard that inspects only "request" cannot observe a violation introduced anywhere else in this
    // scope, which is exactly how paginatedRequest's own "backward" + nanoid(8) derivations survived
    // this describe block's original (14-02) guard. Every extend() call below is expected to happen
    // exactly once, unconditionally, per relay, regardless of which loading path actually ends up
    // being used: "sync-loader" (module logger), the per-load-call nanoid(4), the per-relay url,
    // "request", and WR-07's own "backward" + its per-relay nanoid(8) correlation suffix.
    expect(extendCalls).toHaveLength(6);
    // The two non-fixed entries (indices 1 and 5) are per-relay/per-run nanoid correlation suffixes —
    // assert every OTHER position by value so the total-length check can't be satisfied by six calls
    // that happen to land on the wrong namespaces.
    expect([extendCalls[0], extendCalls[2], extendCalls[3], extendCalls[4]]).toEqual([
      "sync-loader",
      "wss://relay/",
      "request",
      "backward",
    ]);
  });
});

describe("liveness", () => {
  const filter: Filter = { kinds: [1] };

  it("reports relays removed by filterRelays as skipped without loading them", async () => {
    const request = vi.fn(() => asyncOf());
    const loader = createSyncLoader({
      eventStore: new EventStore(),
      request,
      getSupported: async () => [1],
      sync: vi.fn(),
      filterRelays: (relays) => relays.filter((r) => r !== "wss://dead/"),
    });

    const statuses = await collect(loader({ relays: ["wss://live/", "wss://dead/"], filter }).status$);
    const final = statuses.at(-1)!;

    expect(final.done).toBe(true);
    expect(final.relays["wss://dead/"]).toMatchObject({ state: "skipped", count: 0 });
    expect(final.relays["wss://live/"].state).toBe("complete");
    expect(request.mock.calls.every(([relay]) => relay === "wss://live/")).toBe(true);
  });

  it("filters relays through the pool", async () => {
    const relay = { request: () => asyncOf(), getSupported: async () => [1], sync: vi.fn() };
    const pool = { relay: vi.fn(() => relay), filterRelays: (relays: string[]) => relays.slice(0, 1) };
    const loader = createSyncLoader({ eventStore: new EventStore(), pool });

    const statuses = await collect(loader({ relays: ["wss://a/", "wss://b/"], filter }).status$);

    expect(statuses.at(-1)!.relays["wss://b/"].state).toBe("skipped");
    expect(pool.relay).not.toHaveBeenCalledWith("wss://b/");
  });

  it("records failures for relays that never progress and successes for completed relays", async () => {
    const liveness = { recordFailure: vi.fn(), recordSuccess: vi.fn() };
    const loader = createSyncLoader({
      eventStore: new EventStore(),
      liveness,
      request: (relay) => (relay === "wss://dead/" ? NEVER : asyncOf()),
      getSupported: async () => [1],
      sync: vi.fn(),
    });

    await collect(loader({ relays: ["wss://live/", "wss://dead/"], filter, timeout: 20 }).status$);

    expect(liveness.recordSuccess).toHaveBeenCalledWith("wss://live/");
    expect(liveness.recordFailure).toHaveBeenCalledWith("wss://dead/");
    expect(liveness.recordFailure).not.toHaveBeenCalledWith("wss://live/");
  });

  it("counts the NIP-77 check against the relay's first progress deadline", async () => {
    const loader = createSyncLoader({
      eventStore: new EventStore(),
      request: () => NEVER,
      // The check hangs until it times out, the request then only gets what is left of the deadline
      getSupported: () => NEVER,
      sync: vi.fn(),
    });

    const start = Date.now();
    const statuses = await collect(loader({ relays: ["wss://dead/"], filter, timeout: 100 }).status$);

    expect(statuses.at(-1)!.relays["wss://dead/"].state).toBe("error");
    expect(Date.now() - start).toBeLessThan(180);
  });
});
