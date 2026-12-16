import type { Filter } from "applesauce-core/helpers/filter";
import { subscribeSpyTo } from "@hirez_io/observer-spy";
import type { NostrEvent } from "applesauce-core/helpers";
import { EventStore } from "applesauce-core";
import { getSeenRelays } from "applesauce-core/helpers/relays";
import { defer, of, Subject, throwError } from "rxjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WS } from "vitest-websocket-mock";

import { Relay, SyncDirection } from "../relay.js";

const event = (n: number): NostrEvent => ({
  id: n.toString(16).padStart(64, "0"),
  pubkey: "1".repeat(64),
  created_at: n,
  kind: 1,
  tags: [],
  content: String(n),
  sig: "2".repeat(128),
});

describe("sync scheduler", () => {
  let server: WS;
  let relay: Relay;

  beforeEach(() => {
    vi.spyOn(Relay, "fetchInformationDocument").mockResolvedValue(null);
    server = new WS("wss://sync-test", { jsonProtocol: true });
    relay = new Relay("wss://sync-test");
    relay.keepAlive = 0;
  });

  afterEach(async () => {
    await WS.clean();
    vi.restoreAllMocks();
  });

  it("enforces global concurrency four and emits settlement order", async () => {
    const events = Array.from({ length: 6 }, (_, n) => event(n + 1));
    const pending = new Map<string, Subject<any>>();
    let active = 0;
    let maximum = 0;
    vi.spyOn(relay, "negentropy").mockReturnValue(of({ have: events.map(({ id }) => id), need: [] }));
    vi.spyOn(relay, "event").mockImplementation((value) => {
      const result = new Subject<any>();
      pending.set(value.id, result);
      return defer(() => {
        active += 1;
        maximum = Math.max(maximum, active);
        return result;
      });
    });

    const spy = subscribeSpyTo(relay.sync(events, {}, SyncDirection.SEND));
    await vi.waitFor(() => expect(pending.size).toBe(4));
    pending.get(events[2].id)!.next({ ok: true, from: relay.url });
    pending.get(events[2].id)!.complete();
    active -= 1;
    await vi.waitFor(() => expect(pending.size).toBe(5));
    for (const value of events.filter((value) => value.id !== events[2].id)) {
      await vi.waitFor(() => expect(pending.has(value.id)).toBe(true));
      pending.get(value.id)!.next({ ok: true, from: relay.url });
      pending.get(value.id)!.complete();
      active -= 1;
    }
    await spy.onComplete();

    expect(maximum).toBe(4);
    expect(spy.getValues()[0]).toMatchObject({ type: "sent", event: events[2] });
  });

  it("schedules RECEIVE fairly while SEND remains blocked and drains before completion", async () => {
    const events = Array.from({ length: 5 }, (_, n) => event(n + 10));
    const sends = events.map(() => new Subject<any>());
    const req = vi.spyOn(relay, "req").mockReturnValue(of({ type: "EOSE", from: relay.url, id: "receive" }));
    vi.spyOn(relay, "negentropy").mockReturnValue(of({ have: events.map(({ id }) => id), need: [event(99).id] }));
    vi.spyOn(relay, "event").mockImplementation((value) => sends[events.findIndex(({ id }) => id === value.id)]);

    const spy = subscribeSpyTo(relay.sync(events, {}, SyncDirection.BOTH));
    await vi.waitFor(() => expect(req).toHaveBeenCalledOnce());
    expect(spy.receivedComplete()).toBe(false);

    for (let index = 0; index < sends.length; index += 1) {
      sends[index].next({ ok: true, from: relay.url });
      sends[index].complete();
    }
    await spy.onComplete();
    expect(spy.getValues()).toHaveLength(events.length);
  });

  it("keeps protocol speed through round two while a first-round transfer is blocked", async () => {
    const first = event(101);
    const second = event(102);
    const rounds = new Subject<{ have: string[]; need: string[] }>();
    const blocked = new Subject<any>();
    const secondResult = new Subject<any>();
    const send = vi
      .spyOn(relay, "event")
      .mockImplementation((value) => (value.id === first.id ? blocked : secondResult));
    vi.spyOn(relay, "negentropy").mockReturnValue(rounds);

    const spy = subscribeSpyTo(relay.sync([first, second], {}, SyncDirection.SEND, { concurrency: 2 }));
    rounds.next({ have: [first.id], need: [] });
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith(first));
    rounds.next({ have: [second.id], need: [] });
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith(second));

    blocked.next({ ok: true, from: relay.url });
    blocked.complete();
    secondResult.next({ ok: true, from: relay.url });
    secondResult.complete();
    rounds.complete();
    await spy.onComplete();
  });

  it("discards queued and in-flight work before reconnecting", async () => {
    const first = event(111);
    const queued = event(112);
    const attempts = [
      new Subject<{ have: string[]; need: string[] }>(),
      new Subject<{ have: string[]; need: string[] }>(),
    ];
    const staleSend = new Subject<any>();
    const negotiate = vi.spyOn(relay, "negentropy").mockReturnValueOnce(attempts[0]).mockReturnValueOnce(attempts[1]);
    const send = vi.spyOn(relay, "event").mockReturnValue(staleSend);
    const spy = subscribeSpyTo(
      relay.sync([first, queued], {}, SyncDirection.SEND, { concurrency: 1, reconnect: { count: 1, delay: 0 } }),
      { expectErrors: true },
    );

    attempts[0].next({ have: [first.id, queued.id], need: [] });
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    attempts[0].error({ wasClean: false, code: 1006 });
    await vi.waitFor(() => expect(negotiate).toHaveBeenCalledTimes(2));

    staleSend.next({ ok: false, from: relay.url, message: "stale" });
    staleSend.complete();
    attempts[1].next({ have: [], need: [] });
    attempts[1].complete();
    await spy.onComplete();

    expect(send).toHaveBeenCalledTimes(1);
    expect(spy.getValues()).toEqual([]);
  });

  it("emits only the replacement attempt outcome for repeated work", async () => {
    const value = event(121);
    const attempts = [
      new Subject<{ have: string[]; need: string[] }>(),
      new Subject<{ have: string[]; need: string[] }>(),
    ];
    const staleSend = new Subject<any>();
    const currentSend = new Subject<any>();
    const negotiate = vi.spyOn(relay, "negentropy").mockReturnValueOnce(attempts[0]).mockReturnValueOnce(attempts[1]);
    const send = vi.spyOn(relay, "event").mockReturnValueOnce(staleSend).mockReturnValueOnce(currentSend);
    const spy = subscribeSpyTo(relay.sync([value], {}, SyncDirection.SEND, { reconnect: { count: 1, delay: 0 } }), {
      expectErrors: true,
    });

    attempts[0].next({ have: [value.id], need: [] });
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    attempts[0].error({ wasClean: false, code: 1006 });
    await vi.waitFor(() => expect(negotiate).toHaveBeenCalledTimes(2));
    attempts[1].next({ have: [value.id], need: [] });
    attempts[1].complete();
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));

    staleSend.next({ ok: false, from: relay.url, message: "stale" });
    staleSend.complete();
    currentSend.next({ ok: true, from: relay.url });
    currentSend.complete();
    await spy.onComplete();

    expect(spy.getValues()).toEqual([expect.objectContaining({ type: "sent", event: value })]);
  });

  it("rejects invalid concurrency before starting protocol work", async () => {
    const negotiate = vi.spyOn(relay, "negentropy");
    const spy = subscribeSpyTo(relay.sync([], {}, SyncDirection.BOTH, { concurrency: 0 }), { expectErrors: true });
    await spy.onError();
    expect(spy.getError()).toBeInstanceOf(RangeError);
    expect(negotiate).not.toHaveBeenCalled();
  });

  it("emits exact sent and send-failed outcomes with normalized attribution", async () => {
    const first = event(201);
    const second = event(202);
    const negative = { ok: false, from: relay.url, message: "blocked", error: new Error("blocked") };
    const thrown = new Error("socket failed");
    vi.spyOn(relay, "negentropy").mockReturnValue(of({ have: [first.id, second.id], need: [] }));
    vi.spyOn(relay, "event")
      .mockReturnValueOnce(of(negative))
      .mockReturnValueOnce(
        defer(() => {
          throw thrown;
        }),
      );

    const spy = subscribeSpyTo(relay.sync([first, second], {}, SyncDirection.SEND));
    await spy.onComplete();

    expect(spy.getValues()).toEqual([
      { type: "send-failed", from: "wss://sync-test/", event: first, error: negative.error, response: negative },
      { type: "send-failed", from: "wss://sync-test/", event: second, error: thrown },
    ]);
  });

  it("treats zero-event EOSE as a successful empty RECEIVE", async () => {
    const missing = event(301);
    vi.spyOn(relay, "negentropy").mockReturnValue(of({ have: [], need: [missing.id] }));
    vi.spyOn(relay, "req").mockReturnValue(of({ type: "EOSE", from: relay.url, id: "empty" }));

    const spy = subscribeSpyTo(relay.sync([], {}, SyncDirection.RECEIVE), { expectErrors: true });
    await spy.onComplete();

    expect(spy.getValues()).toEqual([]);
    expect(spy.receivedError()).toBe(false);
  });

  it("batches missing ids into REQs of batchSize", async () => {
    const ids = Array.from({ length: 5 }, (_, n) => event(400 + n).id);
    vi.spyOn(relay, "negentropy").mockReturnValue(of({ have: [], need: ids }));
    const req = vi.spyOn(relay, "req").mockReturnValue(of({ type: "EOSE", from: relay.url, id: "batch" }));

    const spy = subscribeSpyTo(relay.sync([], {}, SyncDirection.RECEIVE, { batchSize: 2 }));
    await spy.onComplete();

    expect(req.mock.calls.map(([filters]) => filters)).toEqual([
      { ids: ids.slice(0, 2) },
      { ids: ids.slice(2, 4) },
      { ids: ids.slice(4) },
    ]);
  });

  it.each([
    ["copies the sync filter", true, { kinds: [1059], "#p": ["alice"], ids: [] as string[] }],
    ["adds fixed fields", { authors: ["bob"] }, { authors: ["bob"], ids: [] as string[] }],
    [
      "derives fields from the sync filter",
      (f: Filter) => ({ "#p": f["#p"] }),
      { "#p": ["alice"], ids: [] as string[] },
    ],
  ])("receiveFilter %s without a limit or foreign ids", async (_label, receiveFilter, expected) => {
    const ids = [event(700).id, event(701).id];
    vi.spyOn(relay, "negentropy").mockReturnValue(of({ have: [], need: ids }));
    const req = vi.spyOn(relay, "req").mockReturnValue(of({ type: "EOSE", from: relay.url, id: "selectors" }));
    const syncFilter: Filter = { kinds: [1059], "#p": ["alice"], limit: 10, ids: ["foreign"] };

    const spy = subscribeSpyTo(relay.sync([], syncFilter, SyncDirection.RECEIVE, { receiveFilter }));
    await spy.onComplete();

    const { ids: _syncIds, ...expectedFields } = expected;
    expect(req.mock.calls.map(([filters]) => filters)).toEqual([{ ...expectedFields, ids }]);
  });

  it("requests missing ids in batches of 500 by default", async () => {
    const ids = Array.from({ length: 501 }, (_, n) => event(1000 + n).id);
    vi.spyOn(relay, "negentropy").mockReturnValue(of({ have: [], need: ids }));
    const req = vi.spyOn(relay, "req").mockReturnValue(of({ type: "EOSE", from: relay.url, id: "batch" }));

    const spy = subscribeSpyTo(relay.sync([], {}, SyncDirection.RECEIVE));
    await spy.onComplete();

    expect(req.mock.calls.map(([filters]) => (filters as { ids: string[] }).ids.length)).toEqual([500, 1]);
  });

  it("emits every event a batched REQ returns", async () => {
    const events = Array.from({ length: 3 }, (_, n) => event(600 + n));
    vi.spyOn(relay, "negentropy").mockReturnValue(of({ have: [], need: events.map(({ id }) => id) }));
    const messages = events.map((value) => ({ type: "EVENT" as const, from: relay.url, id: "batch", event: value }));
    vi.spyOn(relay, "req").mockReturnValue(of(...messages, { type: "EOSE" as const, from: relay.url, id: "batch" }));

    const spy = subscribeSpyTo(relay.sync([], {}, SyncDirection.RECEIVE));
    await spy.onComplete();

    expect(spy.getValues()).toEqual(
      events.map((value) => ({ type: "received", from: "wss://sync-test/", event: value })),
    );
  });

  it.each(["sync", "object", "callback"])("applies the %s AND selector after recording arrivals", async (source) => {
    const both = {
      ...event(800),
      tags: [
        ["t", "meme"],
        ["t", "cat"],
      ],
    };
    const one = { ...event(801), tags: [["t", "meme"]] };
    // A relay without NIP-91 reconciles against the OR tags and reports both events as missing
    vi.spyOn(relay, "negentropy").mockReturnValue(of({ have: [], need: [both.id, one.id] }));
    const messages = [both, one].map((value) => ({ type: "EVENT" as const, from: relay.url, id: "and", event: value }));
    const req = vi
      .spyOn(relay, "req")
      .mockReturnValue(of(...messages, { type: "EOSE" as const, from: relay.url, id: "and" }));

    const selector = { "&t": ["meme", "cat"] };
    const receiveFilter = source === "callback" ? () => selector : selector;
    const spy = subscribeSpyTo(
      source === "sync"
        ? relay.sync([], selector, SyncDirection.RECEIVE)
        : relay.sync([], {}, SyncDirection.RECEIVE, { receiveFilter }),
    );
    await spy.onComplete();

    expect(spy.getValues()).toEqual([{ type: "received", from: "wss://sync-test/", event: both }]);
    // Dropped events still count as received, so the batch is not requested again
    expect(req).toHaveBeenCalledTimes(1);
  });

  it("re-requests ids a capped relay dropped until a round makes no progress", async () => {
    const events = Array.from({ length: 5 }, (_, n) => event(700 + n));
    const lost = events[4];
    vi.spyOn(relay, "negentropy").mockReturnValue(of({ have: [], need: events.map(({ id }) => id) }));
    // A relay that caps every REQ at 2 events and never returns the lost event
    const req = vi.spyOn(relay, "req").mockImplementation((filters) => {
      const { ids } = filters as { ids: string[] };
      const found = events.filter((value) => value !== lost && ids.includes(value.id)).slice(0, 2);
      const messages = found.map((value) => ({ type: "EVENT" as const, from: relay.url, id: "capped", event: value }));
      return of(...messages, { type: "EOSE" as const, from: relay.url, id: "capped" });
    });

    const spy = subscribeSpyTo(relay.sync([], {}, SyncDirection.RECEIVE));
    await spy.onComplete();

    expect(spy.getValues().map((message) => (message as { event: NostrEvent }).event)).toEqual(events.slice(0, 4));
    expect(req.mock.calls.map(([filters]) => (filters as { ids: string[] }).ids.length)).toEqual([5, 3, 1]);
  });

  it("rejects invalid batchSize before starting protocol work", async () => {
    const negotiate = vi.spyOn(relay, "negentropy");
    const spy = subscribeSpyTo(relay.sync([], {}, SyncDirection.RECEIVE, { batchSize: 0 }), { expectErrors: true });
    await spy.onError();
    expect(spy.getError()).toBeInstanceOf(RangeError);
    expect(negotiate).not.toHaveBeenCalled();
  });

  it("marks the relay as seen on local events it already has", async () => {
    const shared = event(800);
    const localOnly = event(801);
    vi.spyOn(relay, "negentropy").mockReturnValue(of({ have: [localOnly.id], need: [] }));

    const spy = subscribeSpyTo(relay.sync([shared, localOnly], {}, SyncDirection.RECEIVE));
    await spy.onComplete();

    expect(spy.getValues()).toEqual([]);
    expect(getSeenRelays(shared)).toEqual(new Set([relay.url]));
    expect(getSeenRelays(localOnly)).toBeUndefined();
  });

  it("marks shared events in an event store", async () => {
    const store = new EventStore({ verifyEvent: () => true });
    const shared = store.add(event(810))!;
    const localOnly = store.add(event(811))!;
    const negotiate = vi.spyOn(relay, "negentropy").mockReturnValue(of({ have: [localOnly.id], need: [] }));

    const spy = subscribeSpyTo(relay.sync(store, { kinds: [1] }, SyncDirection.RECEIVE));
    await spy.onComplete();

    // The negotiation runs on a snapshot of the store's inventory
    expect(negotiate.mock.calls[0][0]).toHaveLength(2);
    expect(getSeenRelays(shared)).toEqual(new Set([relay.url]));
    expect(getSeenRelays(localOnly)).toBeUndefined();
  });

  it("marks nothing when the negotiation fails", async () => {
    const shared = event(820);
    vi.spyOn(relay, "negentropy").mockReturnValue(throwError(() => new Error("negotiation failed")));

    const spy = subscribeSpyTo(relay.sync([shared], {}, SyncDirection.RECEIVE), { expectErrors: true });
    await spy.onError();

    expect(getSeenRelays(shared)).toBeUndefined();
  });
});
