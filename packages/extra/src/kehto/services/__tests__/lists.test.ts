import { EventStore } from "applesauce-core";
import { finalizeEvent, kinds, unixNow } from "applesauce-core/helpers";
import { getPublicKey } from "applesauce-core/helpers/keys";
import type { RelayPool } from "applesauce-relay";
import { PrivateKeySigner } from "applesauce-signers";
import { Subject } from "rxjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createKehtoListsService, createKehtoShellAdapter } from "../../index.js";
import type { KehtoContext } from "../../types.js";
import { createListsOptions } from "../lists.js";

const aliceKey = new Uint8Array(32).fill(1);
const bobKey = new Uint8Array(32).fill(2);
const alice = getPublicKey(aliceKey);
const bob = getPublicKey(bobKey);
const signer = new PrivateKeySigner(aliceKey);

function fakePool() {
  return {
    req: vi.fn(() => new Subject()),
    request: vi.fn(),
    publish: vi.fn(async (relays: string[]) => relays.map((from) => ({ from, ok: true }))),
    count: vi.fn(),
  };
}

let store: EventStore;
let pool: ReturnType<typeof fakePool>;
let adapters: ReturnType<typeof createKehtoShellAdapter>[];
async function create(ctx: Partial<KehtoContext> = {}): Promise<KehtoContext> {
  return { pool: pool as unknown as RelayPool, eventStore: store, signer, timeout: 50, approve: () => true, ...ctx };
}
const event = (key: Uint8Array, kind: number, tags: string[][] = [], content = "") =>
  store.add(finalizeEvent({ kind, created_at: unixNow(), content, tags }, key))!;

beforeEach(() => {
  store = new EventStore({ verifyEvent: () => true });
  pool = fakePool();
  adapters = [];
  event(aliceKey, kinds.RelayList, [["r", "wss://alice.relay.com/"]]);
  event(bobKey, kinds.RelayList, [
    ["r", "wss://bob-in.relay.com/", "read"],
    ["r", "wss://bob-out.relay.com/", "write"],
  ]);
});
afterEach(() => {
  for (const adapter of adapters) adapter.stop();
});

describe("remaining write services", () => {
  it("exposes custom list definitions through the service constructor", async () => {
    const service = createKehtoListsService(await create(), {
      lists: [
        {
          kind: 30001,
          type: "custom",
          addressable: true,
          privateItems: false,
          supportedItemTypes: ["word"],
          tags: { word: "word" },
        },
      ],
    });
    const send = vi.fn();
    service.handleMessage("w", { type: "lists.supported", id: "supported" }, send);

    await vi.waitFor(() =>
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({
          lists: [expect.objectContaining({ kind: 30001, type: "custom" })],
        }),
      ),
    );
  });

  it("adds and removes list items while preserving unrelated tags", async () => {
    event(aliceKey, kinds.BookmarkList, [["title", "Saved"]]);
    const lists = createListsOptions(await create());
    const item = { itemType: "event" as const, value: "a".repeat(64) };
    const added = await lists.add!({ kind: kinds.BookmarkList }, [item], {}, { windowId: "w" });
    expect(added).toMatchObject({ ok: true, added: 1 });
    expect(added.event?.tags).toContainEqual(["title", "Saved"]);
    expect(await lists.remove!({ kind: kinds.BookmarkList }, [item], {}, { windowId: "w" })).toMatchObject({
      ok: true,
      removed: 1,
    });
  });
});

describe("list privacy and resource integrity", () => {
  it("keeps private bookmarks encrypted and counts duplicate items once", async () => {
    const lists = createListsOptions(await create());
    const item = { itemType: "event" as const, value: "b".repeat(64), visibility: "private" as const };
    const added = await lists.add!({ kind: kinds.BookmarkList }, [item, item], {}, { windowId: "w" });
    expect(added).toMatchObject({ ok: true, added: 1, skipped: 1 });
    expect(added.event?.content).not.toContain(item.value);
    expect(added.event?.tags).not.toContainEqual(["e", item.value]);
    expect(await lists.remove!({ kind: kinds.BookmarkList }, [item], {}, { windowId: "w" })).toMatchObject({
      ok: true,
      removed: 1,
    });
  });
});

describe("planned lists", () => {
  const bookmark = [{ itemType: "hashtag" as const, value: "nostr" }];

  async function planned() {
    const options = createListsOptions({ ...(await create()), pool: pool as unknown as RelayPool });
    // The planning snapshot resolves the signer's public key asynchronously
    await vi.waitFor(() => expect(options.planMutation!({ type: "bookmarks" }, bookmark)).toHaveProperty("relays"));
    return options;
  }

  it("plans the exact list and the user's outboxes", async () => {
    const options = await planned();

    expect(options.planMutation!({ type: "bookmarks" }, bookmark)).toEqual({
      relays: ["wss://alice.relay.com/"],
      resource: `${kinds.BookmarkList}:${alice}:`,
    });
    expect(options.planMutation!({ type: "follow-sets" }, [])).toMatchObject({
      ok: false,
      error: "missing-identifier",
    });
  });

  it("loads and publishes planned mutations only through the approved relays", async () => {
    const options = await planned();
    const result = await options.add!({ type: "bookmarks" }, bookmark, undefined, {
      windowId: "w",
      relays: ["wss://approved.relay.com/"],
    });

    expect(result).toMatchObject({ ok: true, added: 1 });
    expect(pool.req).toHaveBeenCalledWith(
      ["wss://approved.relay.com/"],
      [{ kinds: [kinds.BookmarkList], authors: [alice] }],
    );
    expect(pool.publish).toHaveBeenCalledWith(
      ["wss://approved.relay.com/"],
      expect.objectContaining({ kind: kinds.BookmarkList }),
    );
  });

  it("refuses a planned mutation whose approval ended during signing", async () => {
    const controller = new AbortController();
    const options = createListsOptions({
      ...(await create({
        approve: () => {
          controller.abort();
          return true;
        },
      })),
    });
    const result = await options.add!({ type: "bookmarks" }, bookmark, undefined, {
      windowId: "w",
      relays: ["wss://approved.relay.com/"],
      signal: controller.signal,
    });

    expect(result).toMatchObject({ ok: false, reason: "policy denied" });
    expect(pool.publish).not.toHaveBeenCalled();
  });
});
