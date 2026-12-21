import { subscribeSpyTo } from "@hirez_io/observer-spy";
import { Filter } from "applesauce-core/helpers";
import { BehaviorSubject, lastValueFrom, toArray } from "rxjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WS } from "vitest-websocket-mock";

import { RelayGroup } from "../group.js";
import { RelayPool } from "../pool.js";
import { Relay } from "../relay.js";

let server1: WS;
let server2: WS;
let relay1: Relay;
let relay2: Relay;

const sentOfType = (server: WS, type: string) => server.messages.filter((message: any) => message[0] === type);

beforeEach(() => {
  vi.spyOn(Relay, "fetchInformationDocument").mockResolvedValue(null);

  server1 = new WS("wss://relay1.test", { jsonProtocol: true });
  server2 = new WS("wss://relay2.test", { jsonProtocol: true });

  relay1 = new Relay("wss://relay1.test");
  relay2 = new Relay("wss://relay2.test");
});

afterEach(async () => {
  await WS.clean();
  vi.clearAllMocks();
});

describe("Relay", () => {
  it("drops a never-matching filter from the wire REQ", async () => {
    subscribeSpyTo(relay1.req([{ kinds: [1] }, { authors: [] }, { "#t": [] }], { id: "sub1" }));

    await expect(server1).toReceiveMessage(["REQ", "sub1", { kinds: [1] }]);
  });

  it("completes request() with no events and sends no REQ when every filter is never-matching", async () => {
    const events = await lastValueFrom(relay1.request([{ ids: [] }, { kinds: [1], "&t": [] }]).pipe(toArray()));

    expect(events).toEqual([]);
    expect(sentOfType(server1, "REQ")).toHaveLength(0);
  });

  it("emits EOSE from subscription() and stays open when every filter is never-matching", async () => {
    const spy = subscribeSpyTo(relay1.subscription({ kinds: [] }), { expectErrors: true });

    await vi.waitFor(() => expect(spy.getValues()).toEqual(["EOSE"]));

    expect(spy.receivedComplete()).toBe(false);
    expect(spy.receivedError()).toBe(false);
    expect(sentOfType(server1, "REQ")).toHaveLength(0);
    spy.unsubscribe();
  });

  it("emits OPEN before the synthetic EOSE", async () => {
    const spy = subscribeSpyTo(relay1.req({ "#p": [] }, { id: "sub1" }));

    expect(spy.getValues().map((message) => message.type)).toEqual(["OPEN"]);
    await vi.waitFor(() => expect(spy.getValues().map((message) => message.type)).toEqual(["OPEN", "EOSE"]));
    spy.unsubscribe();
  });

  it("sends a REQ once changing filters become matchable and closes it when they stop", async () => {
    const filters = new BehaviorSubject<Filter[]>([{ kinds: [] }]);
    const spy = subscribeSpyTo(relay1.req(filters, { id: "sub1" }), { expectErrors: true });

    await vi.waitFor(() => expect(spy.getValues().some((message) => message.type === "EOSE")).toBe(true));
    expect(sentOfType(server1, "REQ")).toHaveLength(0);

    filters.next([{ kinds: [1] }]);
    await expect(server1).toReceiveMessage(["REQ", "sub1", { kinds: [1] }]);

    filters.next([{ kinds: [1], authors: [] }]);
    await expect(server1).toReceiveMessage(["CLOSE", "sub1"]);

    expect(spy.receivedError()).toBe(false);
    spy.unsubscribe();
  });

  it("counts zero without sending COUNT when every filter is never-matching", async () => {
    const response = await lastValueFrom(relay1.count([{ kinds: [] }]));

    expect(response).toEqual({ count: 0 });
    expect(sentOfType(server1, "COUNT")).toHaveLength(0);
  });

  it("drops a never-matching filter from the wire COUNT", async () => {
    subscribeSpyTo(relay1.count([{ kinds: [1] }, { ids: [] }], "count1"), { expectErrors: true });

    await expect(server1).toReceiveMessage(["COUNT", "count1", { kinds: [1] }]);
  });

  it("completes sync() without negotiating when the filter is never-matching", async () => {
    const messages = await lastValueFrom(relay1.sync([], { authors: [] }).pipe(toArray()));

    expect(messages).toEqual([]);
    expect(sentOfType(server1, "NEG-OPEN")).toHaveLength(0);
  });
});

describe("RelayGroup", () => {
  it("completes request() over several relays when every filter is never-matching", async () => {
    const group = new RelayGroup([relay1, relay2]);
    const events = await lastValueFrom(group.request([{ "#e": [] }]).pipe(toArray()));

    expect(events).toEqual([]);
    expect(sentOfType(server1, "REQ")).toHaveLength(0);
    expect(sentOfType(server2, "REQ")).toHaveLength(0);
  });

  it("counts zero on every relay when every filter is never-matching", async () => {
    const group = new RelayGroup([relay1, relay2]);
    const outcomes = await lastValueFrom(group.count({ ids: [] }));

    expect(outcomes).toEqual({
      "wss://relay1.test/": { ok: true, value: { count: 0 } },
      "wss://relay2.test/": { ok: true, value: { count: 0 } },
    });
  });
});

describe("RelayPool", () => {
  it("completes request() over several relays when every filter is never-matching", async () => {
    const pool = new RelayPool();
    const events = await lastValueFrom(
      pool.request(["wss://relay1.test", "wss://relay2.test"], [{ kinds: [] }]).pipe(toArray()),
    );

    expect(events).toEqual([]);
    expect(sentOfType(server1, "REQ")).toHaveLength(0);
    expect(sentOfType(server2, "REQ")).toHaveLength(0);
  });
});
