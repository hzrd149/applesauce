import { EventStore } from "applesauce-core";
import { NostrEvent } from "applesauce-core/helpers/event";
import { Filter } from "applesauce-core/helpers/filter";
import { asyncScheduler, lastValueFrom, scheduled, toArray } from "rxjs";
import { describe, expect, it, vi } from "vitest";
import { FakeUser } from "../../__tests__/fake-user.js";
import { createSyncLoader } from "../sync-loader.js";

const user = new FakeUser();
const relay = "wss://capacity.test/";
const collect = <T>(source: import("rxjs").Observable<T>) => lastValueFrom(source.pipe(toArray()));
const events = (...notes: NostrEvent[]) => scheduled(notes, asyncScheduler);

function fromPages(pages: NostrEvent[][], limit = 3, filter: Filter = { kinds: [1] }) {
  const request = vi.fn();
  for (const page of pages) request.mockReturnValueOnce(events(...page));
  request.mockImplementation(() => events());
  const loader = createSyncLoader({
    eventStore: new EventStore(),
    request,
    getSupported: async () => [],
    sync: vi.fn(),
  });
  return { result: loader({ relays: [relay], filter, limit }), request };
}

describe("demonstrated request capacity", () => {
  it("keeps an entire single-second dataset incomplete even below the requested limit", async () => {
    const notes = ["a", "b", "c"].map((content) => user.note(content, { created_at: 100 }));
    const { result } = fromPages([notes, notes, []], 10);
    const statuses = await collect(result.status$);

    expect(statuses.at(-1)?.relays[relay]).toMatchObject({
      state: "incomplete",
      count: 3,
      incomplete: { reason: "boundary", timestamp: 100 },
    });
  });

  it("does not infer capacity from duplicate frames on a previous page", async () => {
    const note = user.note("only visible note", { created_at: 100 });
    const { result } = fromPages([[note, note, note], [note], []]);
    const statuses = await collect(result.status$);

    expect(statuses.at(-1)?.relays[relay]).toMatchObject({
      state: "incomplete",
      count: 1,
      incomplete: { reason: "boundary", timestamp: 100 },
    });
  });

  it("counts current duplicates against capacity rather than mistaking distinct count for a short page", async () => {
    const notes = [110, 105, 100].map((created_at) => user.note(String(created_at), { created_at }));
    const { result } = fromPages([notes, [notes[2], notes[2], notes[2]], []]);
    const statuses = await collect(result.status$);

    expect(statuses.at(-1)?.relays[relay].state).toBe("incomplete");
  });

  it("does not combine overlapping pages into a larger capacity estimate", async () => {
    const [a, b, c] = ["a", "b", "c"].map((content) => user.note(content, { created_at: 100 }));
    const { result } = fromPages([[a, b], [b, c], [a, c], []], 4);
    const statuses = await collect(result.status$);

    expect(statuses.at(-1)?.relays[relay]).toMatchObject({ state: "incomplete", count: 3 });
  });

  it("ignores out-of-window IDs when demonstrating capacity", async () => {
    const note = user.note("in range", { created_at: 100 });
    const newer = user.note("too new", { created_at: 200 });
    const older = user.note("too old", { created_at: 50 });
    const { result } = fromPages([[newer, note, older], [note]], 3, { kinds: [1], since: 90, until: 110 });
    const statuses = await collect(result.status$);

    expect(statuses.at(-1)?.relays[relay]).toMatchObject({ state: "incomplete", count: 1 });
  });

  it("does not raise effective capacity above the requested limit when a relay over-returns", async () => {
    const notes = [100, 100, 100, 100].map((created_at, index) => user.note(String(index), { created_at }));
    const { result } = fromPages([notes, notes.slice(0, 3), []], 3);
    const statuses = await collect(result.status$);

    expect(statuses.at(-1)?.relays[relay].state).toBe("incomplete");
  });

  it("cannot detect a relay reducing its cap after demonstrating a larger capacity", async () => {
    const notes = [110, 105, 100, 100].map((created_at, index) => user.note(String(index), { created_at }));
    // A stable cap of at least three would include the hidden fourth note on the inclusive request.
    const { result } = fromPages([notes.slice(0, 3), [notes[2]]]);
    const [received, statuses] = await Promise.all([collect(result.events$), collect(result.status$)]);

    expect(received).toEqual(notes.slice(0, 3));
    expect(statuses.at(-1)?.relays[relay].state).toBe("complete");
  });

  it("scopes demonstrated capacity to each relay", async () => {
    const notes = [110, 100, 90].map((created_at) => user.note(String(created_at), { created_at }));
    const singleton = user.note("singleton", { created_at: 100 });
    const other = "wss://singleton.test/";
    const loader = createSyncLoader({
      eventStore: new EventStore(),
      request: (url, [filter]) =>
        events(
          ...(url === other ? [singleton] : notes).filter(
            (note) => filter.until === undefined || note.created_at <= filter.until,
          ),
        ),
      getSupported: async () => [],
      sync: vi.fn(),
    });
    const statuses = await collect(loader({ relays: [relay, other], filter: { kinds: [1] }, limit: 3 }).status$);
    const final = statuses.at(-1)!;

    expect(final.relays[relay].state).toBe("complete");
    expect(final.relays[other].state).toBe("incomplete");
  });

  it("does not share capacity with a later subscription to the same load", async () => {
    let notes = [110, 100, 90].map((created_at) => user.note(String(created_at), { created_at }));
    const loader = createSyncLoader({
      eventStore: new EventStore(),
      request: (_url, [filter]) =>
        events(...notes.filter((note) => filter.until === undefined || note.created_at <= filter.until)),
      getSupported: async () => [],
      sync: vi.fn(),
    });
    const result = loader({ relays: [relay], filter: { kinds: [1] }, limit: 3 });
    const first = await collect(result.status$);
    expect(first.at(-1)?.relays[relay].state).toBe("complete");

    notes = [user.note("new singleton", { created_at: 100 })];
    const second = await collect(result.status$);
    expect(second.at(-1)?.relays[relay].state).toBe("incomplete");
  });
});
