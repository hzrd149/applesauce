import { subscribeSpyTo } from "@hirez_io/observer-spy";
import Keyv from "keyv";
import { enableLoggerNamespaces, getLoggerNamespaces, getLoggerSink, setLoggerSink } from "applesauce-core";
import { Filter, getSeenRelays, NostrEvent } from "applesauce-core/helpers";
import { defer, finalize, firstValueFrom, mergeMap, NEVER, of, Subject, throwError, timer } from "rxjs";
import { filter, repeat } from "rxjs/operators";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WS } from "vitest-websocket-mock";
import { makeAuthEvent } from "nostr-tools/nip42";
import type { EventTemplate } from "applesauce-core/helpers";

import { Negentropy, NegentropyStorageVector } from "../lib/negentropy.js";
import { RelayPool } from "../pool.js";
import { RELAY_REQ_LIFECYCLE } from "../internal.js";
import {
  AuthHandlerError,
  DEFAULT_INFORMATION_CACHE_MS,
  AuthRequiredError,
  AuthTimeoutError,
  Relay,
  RelayClosedError,
  RelayConnectionClosedError,
  RelayConnectionError,
  RelayAuthChallengeChangedError,
  RelayAuthChallengeStaleError,
  RelayAuthChallengeTimeoutError,
  RelayCountTimeoutError,
  RelayEventTimeoutError,
  RelayEventVerdictError,
  SyncDirection,
} from "../relay.js";
import { RelayCountResponseError } from "../helpers/count.js";
import { RelayAuthContext, RelayInformation } from "../types";
import { withDebugCapture } from "./debug-capture.js";
import { FakeUser } from "./fake-user.js";

const defaultMockInfo: RelayInformation = {
  name: "Test Relay",
  description: "Test Relay Description",
  pubkey: "testpubkey",
  contact: "test@example.com",
  supported_nips: [1, 2, 3],
  software: "test-software",
  version: "1.0.0",
};
let server: WS;
let relay: Relay;

beforeEach(async () => {
  // Mock empty information document
  vi.spyOn(Relay, "fetchInformationDocument").mockResolvedValue(null);

  // Create mock relay
  server = new WS("wss://test", { jsonProtocol: true });

  // Create relay
  relay = new Relay("wss://test");
  relay.keepAlive = 0;
});

// Wait for server to close to prevent memory leaks
afterEach(async () => {
  await WS.clean();
  if (vi.isFakeTimers()) vi.clearAllTimers();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const mockEvent: NostrEvent = {
  kind: 1,
  id: "00007641c9c3e65a71843933a44a18060c7c267a4f9169efa3735ece45c8f621",
  pubkey: "3bf0c63fcb93463407af97a5e5ee64fa883d107ef9e558472c4eb9aaaefa459d",
  created_at: 1743712795,
  tags: [["nonce", "13835058055282167643", "16"]],
  content: "This is just stupid: https://codestr.fiatjaf.com/",
  sig: "5a57b5a12bba4b7cf0121077b1421cf4df402c5c221376c076204fc4f7519e28ce6508f26ddc132c406ccfe6e62cc6db857b96c788565cdca9674fe9a0710ac2",
};

describe("constructor", () => {
  it.each([-1, 0.5, NaN, Infinity, -Infinity])("rejects invalid noticeLimit %s", (noticeLimit) => {
    expect(() => new Relay("wss://test", { noticeLimit })).toThrow(RangeError);
  });

  it("should default request and subscription reconnect to 3 retries", () => {
    expect(relay.subscriptionReconnect.count).toBe(3);
    expect(relay.requestReconnect.count).toBe(3);
  });

  it("should support numeric request and subscription reconnect options", () => {
    const custom = new Relay("wss://test", { requestReconnect: 2, subscriptionReconnect: 5 });

    expect(custom.requestReconnect.count).toBe(2);
    expect(custom.requestReconnect.delay).toEqual(relay.requestReconnect.delay);
    expect(custom.requestReconnect.resetOnSuccess).toBe(true);
    expect(custom.subscriptionReconnect.count).toBe(5);
    expect(custom.subscriptionReconnect.delay).toEqual(relay.subscriptionReconnect.delay);
    expect(custom.subscriptionReconnect.resetOnSuccess).toBe(true);
  });
});

describe("req", () => {
  it("evaluates function filters per cold interaction", async () => {
    const factory = vi.fn(() => ({ kinds: [1] }));
    const request = relay.req(factory, { id: "sub1" });

    expect(factory).not.toHaveBeenCalled();
    const first = request.subscribe();
    await expect(server).toReceiveMessage(["REQ", "sub1", { kinds: [1] }]);
    first.unsubscribe();
    await expect(server).toReceiveMessage(["CLOSE", "sub1"]);

    const second = request.subscribe();
    await expect(server).toReceiveMessage(["REQ", "sub1", { kinds: [1] }]);
    expect(factory).toHaveBeenCalledTimes(2);
    second.unsubscribe();
  });

  it("surfaces synchronous filter-factory failures through the Observable", () => {
    const cause = new Error("filter factory failed");
    const request = relay.req(() => {
      throw cause;
    });

    const spy = subscribeSpyTo(request, { expectErrors: true });
    expect(spy.getError()).toBe(cause);
  });

  it("surfaces Observable filter failures without sending a REQ", async () => {
    const cause = new Error("filter stream failed");
    const spy = subscribeSpyTo(
      relay.req(() => throwError(() => cause), { id: "sub1" }),
      { expectErrors: true },
    );

    expect(spy.getError()).toBe(cause);
    expect(server.messages.filter((message: any) => message[0] === "REQ")).toHaveLength(0);
  });

  it("should trigger connection to relay", async () => {
    subscribeSpyTo(relay.req([{ kinds: [1] }], { id: "sub1" }));

    // Wait for connection
    await firstValueFrom(relay.connected$.pipe(filter(Boolean)));

    expect(relay.connected).toBe(true);
  });

  it("should send expected messages to relay", async () => {
    subscribeSpyTo(relay.req([{ kinds: [1] }], { id: "sub1" }));

    await expect(server).toReceiveMessage(["REQ", "sub1", { kinds: [1] }]);
  });

  it("should not close the REQ when EOSE is received", async () => {
    // Create subscription that completes after first EOSE
    const sub = subscribeSpyTo(relay.req([{ kinds: [1] }], { id: "sub1" }));

    // Verify REQ was sent
    await expect(server).toReceiveMessage(["REQ", "sub1", { kinds: [1] }]);

    // Send EOSE to complete subscription
    server.send(["EVENT", "sub1", mockEvent]);
    server.send(["EOSE", "sub1"]);

    // Verify the subscription did not complete
    expect(sub.receivedComplete()).toBe(false);

    expect(sub.getValues()).toEqual([
      expect.objectContaining({ type: "OPEN" }),
      expect.objectContaining({ type: "EVENT", event: expect.objectContaining(mockEvent) }),
      expect.objectContaining({ type: "EOSE" }),
    ]);
  });

  it("should send CLOSE when unsubscribed", async () => {
    // Create subscription that completes after first EOSE
    const sub = subscribeSpyTo(relay.req([{ kinds: [1] }], { id: "sub1" }));

    // Verify REQ was sent
    await expect(server).toReceiveMessage(["REQ", "sub1", { kinds: [1] }]);

    // Complete the subscription
    sub.unsubscribe();

    // Verify CLOSE was sent
    await expect(server).toReceiveMessage(["CLOSE", "sub1"]);
  });

  it("should close connection when unsubscribed", async () => {
    const sub = subscribeSpyTo(relay.req([{ kinds: [1] }], { id: "sub1" }));
    await server.connected;
    sub.unsubscribe();
    await server.closed;
    expect(relay.connected).toBe(false);
  });

  it("should emit nostr event and EOSE", async () => {
    const spy = subscribeSpyTo(relay.req([{ kinds: [1] }], { id: "sub1" }));
    await server.connected;

    server.send(["EVENT", "sub1", mockEvent]);
    server.send(["EOSE", "sub1"]);

    expect(spy.getValues()).toEqual([
      expect.objectContaining({ type: "OPEN" }),
      expect.objectContaining({ type: "EVENT", event: expect.objectContaining(mockEvent) }),
      expect.objectContaining({ type: "EOSE" }),
    ]);
  });

  it("should ignore EVENT and EOSE messages that do not match subscription id", async () => {
    const spy = subscribeSpyTo(relay.req([{ kinds: [1] }], { id: "sub1" }));
    await server.connected;

    // Send EVENT message with wrong subscription id
    server.send(["EVENT", "wrong_sub", mockEvent]);

    // Send EOSE message with wrong subscription id
    server.send(["EOSE", "wrong_sub"]);

    // Send EVENT message with correct subscription id
    server.send(["EVENT", "sub1", mockEvent]);

    // Send EOSE message with correct subscription id
    server.send(["EOSE", "sub1"]);

    expect(spy.getValues()).toEqual([
      expect.objectContaining({ type: "OPEN" }),
      expect.objectContaining({ type: "EVENT", event: expect.objectContaining(mockEvent) }),
      expect.objectContaining({ type: "EOSE" }),
    ]);
  });

  it("should mark events with their source relay", async () => {
    const spy = subscribeSpyTo(relay.req([{ kinds: [1] }], { id: "sub1" }));
    await server.connected;

    // Send EVENT message
    server.send(["EVENT", "sub1", mockEvent]);

    // Get the received EVENT message (index 1, after OPEN)
    const receivedMessage = spy.getValues().find((v) => v.type === "EVENT");

    // Verify the event was marked as seen from this relay
    expect(getSeenRelays(receivedMessage?.event)).toContain("wss://test");
  });

  it("should complete when CLOSED message is received", async () => {
    const spy = subscribeSpyTo(relay.req([{ kinds: [1] }], { id: "sub1" }));
    await server.connected;

    // Send CLOSED message for the subscription
    server.send(["CLOSED", "sub1", "reason"]);

    // Verify the subscription completed cleanly (not errored)
    await spy.onComplete();
    expect(spy.receivedComplete()).toBe(true);
    expect(spy.receivedError()).toBe(false);
  });

  it("should resubscribe when relay sends clean CLOSED and resubscribe is enabled", async () => {
    const spy = subscribeSpyTo(relay[RELAY_REQ_LIFECYCLE]([{ kinds: [1] }], { id: "sub1", resubscribe: true }));

    await expect(server).toReceiveMessage(["REQ", "sub1", { kinds: [1] }]);
    server.send(["CLOSED", "sub1", ""]);

    await expect(server).toReceiveMessage(["REQ", "sub1", { kinds: [1] }]);
    expect(spy.receivedComplete()).toBe(false);

    spy.unsubscribe();
  });

  it("should not resubscribe when the websocket closes cleanly", async () => {
    const spy = subscribeSpyTo(relay[RELAY_REQ_LIFECYCLE]([{ kinds: [1] }], { id: "sub1", resubscribe: true }));

    await expect(server).toReceiveMessage(["REQ", "sub1", { kinds: [1] }]);
    server.close();
    await server.closed;

    expect(spy.receivedComplete()).toBe(true);
  });

  it("should reconnect when the websocket errors and reconnect is enabled", async () => {
    relay.reconnectTimer = () => timer(0);
    const spy = subscribeSpyTo(
      relay[RELAY_REQ_LIFECYCLE]([{ kinds: [1] }], { id: "sub1", reconnect: { count: 1, delay: 0 } }),
      {
        expectErrors: true,
      },
    );

    await expect(server).toReceiveMessage(["REQ", "sub1", { kinds: [1] }]);
    server.close({ wasClean: false, code: 1006, reason: "relay crashed" });
    await server.closed;

    expect(spy.receivedError()).toBe(false);
    await expect(server.connected).resolves.toBeDefined();

    spy.unsubscribe();
    await server.closed;
  });

  it("should not send multiple REQ messages for multiple subscriptions", async () => {
    const sub = relay.req([{ kinds: [1] }], { id: "sub1" });
    sub.subscribe();
    sub.subscribe();
    sub.subscribe();
    sub.subscribe();

    // Wait for connection
    await server.connected;

    // Consume all messages
    while (server.messagesToConsume.pendingItems.length > 0) await server.nextMessage;

    // Wait for all messages to be sent
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(server.messages).toEqual([["REQ", "sub1", { kinds: [1] }]]);
  });

  it("should wait for authentication if relay responds with auth-required", async () => {
    const sub = subscribeSpyTo(relay[RELAY_REQ_LIFECYCLE]([{ kinds: [1] }], { id: "sub1" }));
    await expect(server).toReceiveMessage(["REQ", "sub1", { kinds: [1] }]);

    // Send CLOSED message with auth-required reason
    server.send(["CLOSED", "sub1", "auth-required: need to authenticate"]);

    // Should be waiting for auth, not completed
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(sub.receivedComplete()).toBe(false);
    expect(sub.receivedError()).toBe(false);

    // Simulate successful authentication
    relay.authenticationResponse$.next({ ok: true, from: "wss://test" });

    // REQ should be retried after auth
    await expect(server).toReceiveMessage(["REQ", "sub1", { kinds: [1] }]);

    // Send EVENT and EOSE to complete the subscription
    server.send(["EVENT", "sub1", mockEvent]);
    server.send(["EOSE", "sub1"]);

    expect(sub.getValues()).toEqual([
      expect.objectContaining({ type: "OPEN" }),
      expect.objectContaining({ type: "OPEN" }),
      expect.objectContaining({ type: "EVENT", event: expect.objectContaining(mockEvent) }),
      expect.objectContaining({ type: "EOSE" }),
    ]);
  });

  it("should still retry for auth-required when resubscribe=false", async () => {
    const spy = subscribeSpyTo(relay[RELAY_REQ_LIFECYCLE]([{ kinds: [1] }], { id: "sub1", resubscribe: false }));
    await expect(server).toReceiveMessage(["REQ", "sub1", { kinds: [1] }]);

    // Relay closes with auth-required
    server.send(["CLOSED", "sub1", "auth-required: need to authenticate"]);

    // Should wait for auth instead of completing
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(spy.receivedComplete()).toBe(false);

    // Simulate authentication completing
    relay.authenticationResponse$.next({ ok: true, from: "wss://test" });

    // Should retry REQ after auth even when resubscribe is false
    await expect(server).toReceiveMessage(["REQ", "sub1", { kinds: [1] }]);
  });

  it("should throw AuthRequiredError when waitForAuth=false and relay sends auth-required CLOSED", async () => {
    const spy = subscribeSpyTo(relay.req([{ kinds: [1] }], { id: "sub1" }), { expectErrors: true });
    await server.nextMessage;

    server.send(["CLOSED", "sub1", "auth-required: need to authenticate"]);

    await spy.onError();
    expect(spy.getError()).toBeInstanceOf(AuthRequiredError);
  });

  it("should throw error if relay closes connection with error", async () => {
    const spy = subscribeSpyTo(relay.req([{ kinds: [1] }], { id: "sub1" }), { expectErrors: true });
    await server.connected;

    // Send CLOSE message with error
    server.error({
      reason: "error message",
      code: 1000,
      wasClean: false,
    });

    // Verify the subscription completed with an error
    expect(spy.receivedError()).toBe(true);
  });

  it("should convert socket error events to a RelayConnectionError", async () => {
    const spy = subscribeSpyTo(relay.req([{ kinds: [1] }], { id: "sub1" }), { expectErrors: true });
    await server.connected;

    server.error({ reason: "error message", code: 1006, wasClean: false });

    const error = spy.getError();
    expect(error).toBeInstanceOf(RelayConnectionError);
    expect(error.message).toBe("Connection to wss://test failed");
    expect(error.cause).toMatchObject({ type: "error" });
  });

  it("should not return EOSE while waiting for the relay to be ready", async () => {
    vi.useFakeTimers();

    // @ts-expect-error
    relay._ready$.next(false);

    const spy = subscribeSpyTo(relay.req([{ kinds: [1] }], { id: "sub1" }), { expectErrors: true });

    // Fast-forward time by 20 seconds
    vi.advanceTimersByTime(20000);
    await Promise.resolve();

    expect(spy.receivedComplete()).toBe(false);
    expect(spy.receivedError()).toBe(false);
    expect(spy.receivedNext()).toBe(false);
  });

  it("should wait when relay isn't ready", async () => {
    // @ts-expect-error
    relay._ready$.next(false);

    subscribeSpyTo(relay.req([{ kinds: [1] }], { id: "sub1" }));

    // Wait 10ms to ensure the relay didn't receive anything
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(server.messages.length).toBe(0);

    // @ts-expect-error
    relay._ready$.next(true);

    await expect(server).toReceiveMessage(["REQ", "sub1", { kinds: [1] }]);
  });

  it("should wait for filters if filters are provided as an observable", async () => {
    const filters = new Subject<Filter | Filter[]>();
    subscribeSpyTo(relay.req(filters, { id: "sub1" }));

    // Wait 10sm and ensure no messages were sent yet
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(server.messagesToConsume.pendingItems.length).toBe(0);

    // Send REQ message with filters
    filters.next([{ kinds: [1] }]);

    // Wait for the REQ message to be sent
    await expect(server).toReceiveMessage(["REQ", "sub1", { kinds: [1] }]);
  });

  it("should update filters if filters are provided as an observable", async () => {
    const filters = new Subject<Filter | Filter[]>();
    subscribeSpyTo(relay.req(filters, { id: "sub1" }));

    // Send REQ message with filters
    filters.next([{ kinds: [1] }]);

    // Should send REQ message with new filters
    await expect(server).toReceiveMessage(["REQ", "sub1", { kinds: [1] }]);

    // Send REQ message with filters
    filters.next([{ kinds: [2] }]);

    // Should send new REQ message with new filters
    await expect(server).toReceiveMessage(["REQ", "sub1", { kinds: [2] }]);
    // It should not send CLOSE message
    await expect(server.messages).not.toContain(["CLOSE", "sub1"]);
  });

  it("should complete if filters are provided as an observable that completes", async () => {
    const filters = new Subject<Filter | Filter[]>();
    const sub = subscribeSpyTo(relay.req(filters, { id: "sub1" }));

    // Send REQ message with filters
    filters.next([{ kinds: [1] }]);

    // Complete the observable
    filters.complete();

    await sub.onComplete();

    expect(sub.receivedComplete()).toBe(true);
  });

  it("should complete observable when websocket closes cleanly", async () => {
    const sub = subscribeSpyTo(relay.req([{ kinds: [1] }], { id: "sub1" }));
    await server.connected;

    server.close();

    expect(sub.receivedComplete()).toBe(true);
  });

  it("should error observable when relay closes connection with error", async () => {
    const sub = subscribeSpyTo(relay.req([{ kinds: [1] }], { id: "sub1" }), { expectErrors: true });
    await server.connected;

    // Send an error
    server.error({
      reason: "error message",
      code: 1000,
      wasClean: false,
    });

    expect(sub.receivedError()).toBe(true);
  });

  it("should pass reconnect option to retry operator", () => {
    const retry = vi.spyOn(relay as any, "customConnectionRetryOperator");

    relay[RELAY_REQ_LIFECYCLE]([{ kinds: [1] }], { id: "sub1", reconnect: false });

    expect(retry).toHaveBeenCalledWith(false);
  });

  it("should reconnect when repeat operator is used", async () => {
    const sub = subscribeSpyTo(relay.req([{ kinds: [1] }], { id: "sub1" }).pipe(repeat()));

    await expect(server).toReceiveMessage(["REQ", "sub1", { kinds: [1] }]);
    server.send(["CLOSED", "sub1", ""]);

    // Should not complete
    expect(sub.receivedComplete()).toBe(false);

    await expect(server).toReceiveMessage(["REQ", "sub1", { kinds: [1] }]);

    // Cleanup to prevent retries breaking other tests
    sub.unsubscribe();
  });
});

describe("event", () => {
  it("performs one raw EVENT attempt and throws AuthRequiredError without resending", async () => {
    const spy = subscribeSpyTo(relay.event(mockEvent), { expectErrors: true });
    await expect(server).toReceiveMessage(["EVENT", mockEvent]);
    server.send(["OK", mockEvent.id, false, "auth-required: need to authenticate"]);
    await spy.onError();
    expect(spy.getError()).toBeInstanceOf(AuthRequiredError);
    expect(server.messages.filter((m: any) => m[0] === "EVENT")).toHaveLength(1);
  });

  it("keeps an ordinary relay rejection as a typed verdict value", async () => {
    const spy = subscribeSpyTo(relay.event(mockEvent));
    await expect(server).toReceiveMessage(["EVENT", mockEvent]);
    server.send(["OK", mockEvent.id, false, "blocked"]);
    await spy.onComplete();
    expect(spy.getLastValue()).toMatchObject({ ok: false, message: "blocked", from: "wss://test" });
    expect(spy.getLastValue()?.error).toBeInstanceOf(RelayEventVerdictError);
  });

  it("should trigger connection to relay", async () => {
    subscribeSpyTo(relay.event(mockEvent));

    // Wait for connection
    await firstValueFrom(relay.connected$.pipe(filter(Boolean)));

    expect(relay.connected).toBe(true);
  });

  it("observable should complete when matching OK response received", async () => {
    const spy = subscribeSpyTo(relay.event(mockEvent));

    // Verify EVENT message was sent
    expect(await server.nextMessage).toEqual(["EVENT", mockEvent]);

    // Send matching OK response
    server.send(["OK", mockEvent.id, true, ""]);

    await spy.onComplete();

    expect(spy.receivedComplete()).toBe(true);
  });

  it("should ignore OK responses for different events", async () => {
    const spy = subscribeSpyTo(relay.event(mockEvent));
    await server.connected;

    // Send non-matching OK response
    server.send(["OK", "different_id", true, ""]);

    expect(spy.receivedComplete()).toBe(false);

    // Send matching OK response
    server.send(["OK", mockEvent.id, true, ""]);

    expect(spy.receivedComplete()).toBe(true);
  });

  it("should send EVENT message to relay", async () => {
    relay.event(mockEvent).subscribe();

    expect(await server.nextMessage).toEqual(["EVENT", mockEvent]);
  });

  it("should error if no OK received within 10s", async () => {
    vi.useFakeTimers();

    const spy = subscribeSpyTo(relay.event(mockEvent), { expectErrors: true });

    // Fast-forward time by 10 seconds
    vi.advanceTimersByTime(10000);
    await Promise.resolve();

    expect(spy.receivedError()).toBe(true);
    expect(spy.getError()).toBeInstanceOf(RelayEventTimeoutError);
  });

  it("should complete when connection is closed", async () => {
    const spy = subscribeSpyTo(relay.event(mockEvent));
    await server.connected;
    server.close();
    expect(spy.receivedComplete()).toBe(true);
  });

  it("should throw error if relay closes connection with error", async () => {
    const spy = subscribeSpyTo(relay.event(mockEvent), { expectErrors: true });
    await server.connected;

    // Send an error
    server.error({
      reason: "error message",
      code: 1000,
      wasClean: false,
    });

    // Verify the subscription completed with an error
    expect(spy.receivedError()).toBe(true);
  });

  it("should not throw a timeout error while waiting for the relay to be ready", async () => {
    vi.useFakeTimers();

    // @ts-expect-error
    relay._ready$.next(false);

    const spy = subscribeSpyTo(relay.event(mockEvent), { expectErrors: true });

    // Fast-forward time by 20 seconds
    vi.advanceTimersByTime(20000);
    await Promise.resolve();

    expect(spy.receivedComplete()).toBe(false);
    expect(spy.receivedError()).toBe(false);
  });

  it("should reconnect when repeat operator is used", async () => {
    const sub = subscribeSpyTo(relay.event(mockEvent).pipe(repeat()));

    // First connection
    await server.connected;
    server.close();
    await server.closed;

    // Wait for close complete
    expect(sub.receivedComplete()).toBe(false);

    // Should reconnect
    await expect(server.connected).resolves.toBeDefined();

    // Cleanup to prevent retries breaking other tests
    sub.unsubscribe();
    await server.closed;
  });

  it("should wait when relay isn't ready", async () => {
    // @ts-expect-error
    relay._ready$.next(false);

    subscribeSpyTo(relay.event(mockEvent));

    // Wait 10ms to ensure the relay didn't receive anything
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(server.messages.length).toBe(0);

    // @ts-expect-error
    relay._ready$.next(true);

    await expect(server).toReceiveMessage(["EVENT", mockEvent]);
  });
});

describe("EVENT verdict and client-failure error boundary", () => {
  it("a relay rejection carries a typed verdict error", async () => {
    const spy = subscribeSpyTo(relay.event(mockEvent));
    await expect(server).toReceiveMessage(["EVENT", mockEvent]);

    server.send(["OK", mockEvent.id, false, "blocked: not allowed"]);
    await spy.onComplete();

    const lastValue = spy.getLastValue();
    expect(lastValue).toMatchObject({ ok: false, from: "wss://test", message: "blocked: not allowed" });
    expect(lastValue?.error).toBeInstanceOf(RelayEventVerdictError);
  });

  it("a local timeout rejects with a typed client error", async () => {
    vi.useFakeTimers();

    // No OK frame is ever sent for this event — the manufactured timeout is the only possible
    // source of the resolved response, so this expectation is derived from the scenario itself.
    const spy = subscribeSpyTo(relay.event(mockEvent), { expectErrors: true });

    vi.advanceTimersByTime(10_000);
    await Promise.resolve();

    expect(spy.receivedError()).toBe(true);
    expect(spy.getError()).toBeInstanceOf(RelayEventTimeoutError);
  });

  it("AUTH timeout rejects while relay verdict errors are recorded in authentications$", async () => {
    relay.eventTimeout = 20;

    const timedOutUser = new FakeUser();
    const rejectedUser = new FakeUser();

    subscribeSpyTo(relay.req([{ kinds: [1] }], { id: "sub1" }));
    await server.nextMessage; // REQ
    server.send(["AUTH", "challenge-d11"]);
    await firstValueFrom(relay.challenge$.pipe(filter((c) => c !== null)));

    // timedOutUser's AUTH event is sent, but the relay never replies within eventTimeout
    const timedOutPromise = relay.authenticate(timedOutUser);
    await server.nextMessage; // AUTH event sent, deliberately not answered
    await expect(timedOutPromise).rejects.toBeInstanceOf(RelayEventTimeoutError);

    // rejectedUser's AUTH event is refused by the relay
    const rejectedPromise = relay.authenticate(rejectedUser);
    const rejectedAuthMsg = (await server.nextMessage) as [string, NostrEvent];
    server.send(["OK", rejectedAuthMsg[1].id, false, "restricted: not allowed"]);
    const rejectedResult = await rejectedPromise;

    expect(rejectedResult.error).toBeInstanceOf(RelayEventVerdictError);

    // D-11's actual concern: the shared consumer (authentications$) inherits the discriminator too,
    // not only the promise event() directly returns.
    const rejectedRecorded = relay.authentications$.value[rejectedUser.pubkey]?.response;
    expect(relay.authentications$.value[timedOutUser.pubkey]?.response).toBeNull();
    expect(rejectedRecorded?.error).toBeInstanceOf(RelayEventVerdictError);
  });
});

describe("notices$", () => {
  it("retains the latest 100 notices by default", async () => {
    const spy = subscribeSpyTo(relay.req({ kinds: [1] }));
    await server.connected;
    const notices = Array.from({ length: 105 }, (_, index) => `Notice ${index}`);
    for (const notice of notices) server.send(["NOTICE", notice]);

    expect(relay.noticeLimit).toBe(100);
    expect(relay.notices).toEqual(notices.slice(5));
    spy.unsubscribe();
  });

  it.each([1, 3])("retains the latest %s notices without mutating prior snapshots", async (noticeLimit) => {
    relay.close();
    relay = new Relay("wss://test", { noticeLimit, keepAlive: 0 });
    const snapshots = subscribeSpyTo(relay.notices$);
    const spy = subscribeSpyTo(relay.req({ kinds: [1] }));
    await server.connected;
    const notices = ["duplicate", "duplicate", "third", "fourth"];
    for (const notice of notices) {
      server.send(["NOTICE", notice]);
      Object.freeze(relay.notices);
    }

    expect(relay.notices).toEqual(notices.slice(-noticeLimit));
    expect(snapshots.getValues()).toEqual([
      [],
      ...notices.map((_, index) => notices.slice(Math.max(0, index + 1 - noticeLimit), index + 1)),
    ]);
    spy.unsubscribe();
    snapshots.unsubscribe();
  });

  it("disables history with zero while emitting every notice on notice$", async () => {
    relay.close();
    relay = new Relay("wss://test", { noticeLimit: 0, keepAlive: 0 });
    const history = subscribeSpyTo(relay.notices$);
    const live = subscribeSpyTo(relay.notice$);
    const spy = subscribeSpyTo(relay.req({ kinds: [1] }));
    await server.connected;
    server.send(["NOTICE", "first"]);
    server.send(["NOTICE", "second"]);

    expect(history.getValues()).toEqual([[]]);
    expect(relay.notices).toEqual([]);
    expect(live.getValues()).toEqual(["first", "second"]);
    spy.unsubscribe();
    live.unsubscribe();
    history.unsubscribe();
  });

  it("does not restore old notices after a state reset while the watcher remains active", async () => {
    const spy = subscribeSpyTo(relay.req({ kinds: [1] }));
    await server.connected;
    server.send(["NOTICE", "before reset"]);

    relay.open$.next(new Event("open"));
    expect(relay.notices).toEqual([]);
    server.send(["NOTICE", "after reset"]);
    expect(relay.notices).toEqual(["after reset"]);
    spy.unsubscribe();
  });

  it("clears history on disconnect and starts fresh on reconnect", async () => {
    relay.reconnectTimer = () => timer(0);
    const spy = subscribeSpyTo(
      relay.subscription({ kinds: [1] }, { id: "notice-reconnect", reconnect: { count: 1, delay: 0 } }),
    );
    await expect(server).toReceiveMessage(["REQ", "notice-reconnect", { kinds: [1] }]);
    server.send(["NOTICE", "before reconnect"]);
    expect(relay.notices).toEqual(["before reconnect"]);
    server.close({ wasClean: false, code: 1006, reason: "relay crashed" });
    await server.closed;
    expect(relay.notices).toEqual([]);
    server = new WS("wss://test", { jsonProtocol: true });
    await expect(server).toReceiveMessage(["REQ", "notice-reconnect", { kinds: [1] }]);
    server.send(["NOTICE", "after reconnect"]);
    expect(relay.notices).toEqual(["after reconnect"]);
    spy.unsubscribe();
    relay.close();
  });

  it("should not trigger connection to relay", async () => {
    subscribeSpyTo(relay.notices$);
    expect(relay.connected).toBe(false);
  });

  it("should accumulate notices in notices$ state", async () => {
    subscribeSpyTo(relay.req({ kinds: [1] }));

    // Send multiple NOTICE messages
    server.send(["NOTICE", "Notice 1"]);
    server.send(["NOTICE", "Notice 2"]);
    server.send(["NOTICE", "Notice 3"]);

    // Verify the notices state contains all messages
    expect(relay.notices$.value).toEqual(["Notice 1", "Notice 2", "Notice 3"]);
  });

  it("should ignore non-NOTICE messages", async () => {
    subscribeSpyTo(relay.req({ kinds: [1] }));

    server.send(["NOTICE", "Important notice"]);
    server.send(["OTHER", "other message"]);

    // Verify only NOTICE messages are in the state
    expect(relay.notices$.value).toEqual(["Important notice"]);
  });
});

describe("notice$", () => {
  it("should not trigger connection to relay", async () => {
    subscribeSpyTo(relay.notice$);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(relay.connected).toBe(false);
  });

  it("should emit NOTICE messages when they are received", async () => {
    const spy = subscribeSpyTo(relay.notice$);

    // Start connection
    subscribeSpyTo(relay.req({ kinds: [1] }));

    // Send multiple NOTICE messages
    server.send(["NOTICE", "Notice 1"]);
    server.send(["NOTICE", "Notice 2"]);
    server.send(["NOTICE", "Notice 3"]);

    // Verify the notices state contains all messages
    expect(spy.getValues()).toEqual(["Notice 1", "Notice 2", "Notice 3"]);
  });

  it("should ignore non-NOTICE messages", async () => {
    const spy = subscribeSpyTo(relay.notice$);

    // Start connection
    subscribeSpyTo(relay.req({ kinds: [1] }));

    server.send(["NOTICE", "Important notice"]);
    server.send(["OTHER", "other message"]);

    // Verify only NOTICE messages are in the state
    expect(spy.getValues()).toEqual(["Important notice"]);
  });
});

describe("message$", () => {
  it("should not trigger connection to relay", async () => {
    subscribeSpyTo(relay.message$);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(relay.connected).toBe(false);
  });

  it("should emit all messages when they are received", async () => {
    const spy = subscribeSpyTo(relay.message$);

    // Start connection
    subscribeSpyTo(relay.req({ kinds: [1] }));

    // Send multiple NOTICE messages
    server.send(["NOTICE", "Notice 1"]);
    server.send(["EVENT", "sub1", mockEvent]);
    server.send(["EOSE", "sub1"]);

    // Verify the notices state contains all messages
    expect(spy.getValues()).toEqual([
      ["NOTICE", "Notice 1"],
      ["EVENT", "sub1", mockEvent],
      ["EOSE", "sub1"],
    ]);
  });
});

describe("lastMessageAt$", () => {
  it("should only emit when the timestamp changes", async () => {
    subscribeSpyTo(relay.req({ kinds: [1] }));
    await server.connected;
    const spy = subscribeSpyTo(relay.lastMessageAt$);

    const now = vi.spyOn(Date, "now").mockReturnValue(1000);
    server.send(["NOTICE", "a"]);
    server.send(["NOTICE", "b"]);
    now.mockReturnValue(2000);
    server.send(["NOTICE", "c"]);
    now.mockRestore();

    expect(spy.getValues()).toEqual([0, 1000, 2000]);
    expect(relay.lastMessageAt).toBe(2000);
  });
});

describe("sync", () => {
  it("should wait for authentication if relay responds with NEG-ERR auth-required", async () => {
    const spy = subscribeSpyTo(relay.sync([], { kinds: [1] }), { expectErrors: true });

    // Relay should receive a NEG-OPEN message
    const open = (await server.nextMessage) as any[];
    expect(open[0]).toBe("NEG-OPEN");

    // Reject the negotiation with auth-required
    server.send(["NEG-ERR", open[1], "auth-required: need to authenticate"]);

    // Should be waiting for auth, not errored or completed
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(spy.receivedComplete()).toBe(false);
    expect(spy.receivedError()).toBe(false);

    // Simulate successful authentication
    relay.authenticationResponse$.next({ ok: true, from: "wss://test" });

    // Sync should retry the negotiation after auth (draining the NEG-CLOSE teardown from the first attempt)
    let retried = false;
    for (let i = 0; i < 3 && !retried; i++) {
      const message = (await server.nextMessage) as any[];
      if (message[0] === "NEG-OPEN") retried = true;
    }
    expect(retried).toBe(true);
  });

  it("should throw AuthRequiredError when waitForAuth=false and relay sends NEG-ERR auth-required", async () => {
    const spy = subscribeSpyTo(relay.sync([], { kinds: [1] }, SyncDirection.RECEIVE, { waitForAuth: false }), {
      expectErrors: true,
    });

    const open = (await server.nextMessage) as any[];
    server.send(["NEG-ERR", open[1], "auth-required: need to authenticate"]);

    await spy.onError();
    expect(spy.getError()).toBeInstanceOf(AuthRequiredError);
  });
});

describe("challenge$", () => {
  it("should not trigger connection to relay", async () => {
    subscribeSpyTo(relay.challenge$);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(relay.connected).toBe(false);
  });

  it("should set challenge$ when AUTH message received", async () => {
    subscribeSpyTo(relay.req({ kinds: [1] }));

    // Send AUTH message with challenge string
    server.send(["AUTH", "challenge-string-123"]);

    // Verify challenge$ was set
    expect(relay.challenge$.value).toBe("challenge-string-123");
  });

  it("should ignore non-AUTH messages", async () => {
    subscribeSpyTo(relay.req({ kinds: [1] }));

    server.send(["NOTICE", "Not a challenge"]);
    server.send(["OTHER", "other message"]);

    // Verify challenge$ remains null
    expect(relay.challenge$.value).toBe(null);
  });
});

describe("information$", () => {
  it("should fetch information document when information$ is subscribed to", async () => {
    // Mock the fetchInformationDocument method
    const mockInfo: RelayInformation = { ...defaultMockInfo, limitation: { auth_required: false } };
    vi.spyOn(Relay, "fetchInformationDocument").mockResolvedValue(mockInfo);

    // Subscribe to information$
    const sub = subscribeSpyTo(relay.information$);

    // Verify fetchInformationDocument was called with the relay URL
    expect(Relay.fetchInformationDocument).toHaveBeenCalledWith(relay.url);

    // Verify the information was emitted
    await vi.waitFor(() => expect(sub.getLastValue()).toEqual(mockInfo));
  });

  it("should return null when fetchInformationDocument fails", async () => {
    // Mock the fetchInformationDocument method to throw an error
    vi.spyOn(Relay, "fetchInformationDocument").mockRejectedValue(new Error("Failed to fetch"));

    // Subscribe to information$
    const sub = subscribeSpyTo(relay.information$);

    // Verify fetchInformationDocument was called
    expect(Relay.fetchInformationDocument).toHaveBeenCalled();

    // Verify null was emitted
    await vi.waitFor(() => expect(sub.getLastValue()).toBeNull());
  });

  it("should cache the information document", async () => {
    // Mock the fetchInformationDocument method
    const mockInfo: RelayInformation = { ...defaultMockInfo, limitation: { auth_required: true } };
    vi.spyOn(Relay, "fetchInformationDocument").mockResolvedValue(mockInfo);

    // Subscribe to information$ multiple times
    const sub1 = subscribeSpyTo(relay.information$);
    const sub2 = subscribeSpyTo(relay.information$);

    // Verify fetchInformationDocument was called only once
    expect(Relay.fetchInformationDocument).toHaveBeenCalledTimes(1);

    // Verify both subscriptions received the same information
    await vi.waitFor(() => expect(sub1.getLastValue()).toEqual(mockInfo));
    expect(sub2.getLastValue()).toEqual(mockInfo);

    // Verify the internal state was updated
    expect(relay.information).toEqual(mockInfo);
  });
});

describe("name$", () => {
  it("should emit the URL first and then the NIP-11 name", async () => {
    let resolveInfo!: (info: RelayInformation) => void;
    vi.spyOn(Relay, "fetchInformationDocument").mockReturnValue(new Promise((resolve) => (resolveInfo = resolve)));

    const sub = subscribeSpyTo(relay.name$);
    expect(sub.getValues()).toEqual(["test"]);

    resolveInfo({ ...defaultMockInfo, name: "Test Relay" });
    await vi.waitFor(() => expect(sub.getValues()).toEqual(["test", "Test Relay"]));
  });

  it("should keep the URL name when the fetch fails", async () => {
    vi.spyOn(Relay, "fetchInformationDocument").mockRejectedValue(new Error("Failed to fetch"));

    const sub = subscribeSpyTo(relay.name$);
    expect(sub.getValues()).toEqual(["test"]);
  });

  it("should keep the URL name when the NIP-11 name is blank", async () => {
    vi.spyOn(Relay, "fetchInformationDocument").mockResolvedValue({ ...defaultMockInfo, name: "  " });

    const sub = subscribeSpyTo(relay.name$);
    expect(sub.getValues()).toEqual(["test"]);
  });
});

describe("createReconnectTimer", () => {
  it("should create a reconnect timer when relay closes with error", async () => {
    const reconnectTimer = vi.fn().mockReturnValue(timer(1000));
    vi.spyOn(Relay, "createReconnectTimer").mockReturnValue(reconnectTimer);

    relay = new Relay("wss://test");
    const spy = subscribeSpyTo(relay.req([{ kinds: [1] }]), { expectErrors: true });

    // Send an error
    server.error({
      reason: "error message",
      code: 1000,
      wasClean: false,
    });

    // Verify the subscription errored
    expect(spy.receivedError()).toBe(true);

    expect(reconnectTimer).toHaveBeenCalledWith(expect.any(Error), 1);
  });

  it("should set ready$ to false until the reconnect timer completes", async () => {
    vi.useFakeTimers();
    const reconnectTimer = vi.fn().mockReturnValue(timer(1000));
    vi.spyOn(Relay, "createReconnectTimer").mockReturnValue(reconnectTimer);
    relay = new Relay("wss://test");

    subscribeSpyTo(relay.req([{ kinds: [1] }]), { expectErrors: true });

    // Send an error
    server.error({
      reason: "error message",
      code: 1000,
      wasClean: false,
    });

    expect(relay.ready).toBe(false);

    // Fast-forward time by 10ms
    vi.advanceTimersByTime(5000);
    await Promise.resolve();

    expect(relay.ready).toBe(true);
  });
});

describe("publish", () => {
  it("does not resend EVENT after an arbitrary non-transient error", async () => {
    const unexpected = new Error("unexpected operator failure");
    const event = relay.event.bind(relay);
    vi.spyOn(relay, "event").mockImplementation((value) =>
      event(value).pipe(mergeMap(() => throwError(() => unexpected))),
    );

    const result = relay.publish(mockEvent, { retries: { count: 1, delay: 0 } });

    await expect(server).toReceiveMessage(["EVENT", mockEvent]);
    server.send(["OK", mockEvent.id, true, ""]);

    await expect(result).rejects.toBe(unexpected);
    expect(server.messages.filter((message: any) => message[0] === "EVENT")).toHaveLength(1);
  });

  it("keeps auth and transient retry budgets additive across one publish call", async () => {
    relay.eventTimeout = 20;
    const onAuthRequired = vi.fn(() => {
      relay.authenticationResponse$.next({ ok: true, from: relay.url });
    });
    const result = relay
      .publish(mockEvent, { authRetries: 1, retries: { count: 1, delay: 0 }, onAuthRequired, authTimeout: 50 })
      .catch((error) => error);

    await expect(server).toReceiveMessage(["EVENT", mockEvent]);
    server.send(["OK", mockEvent.id, false, "auth-required: first"]);
    await expect(server).toReceiveMessage(["EVENT", mockEvent]);
    await new Promise((resolve) => setTimeout(resolve, 25));
    await expect(server).toReceiveMessage(["EVENT", mockEvent]);
    server.send(["OK", mockEvent.id, false, "auth-required: exhausted"]);

    await expect(result).resolves.toBeInstanceOf(AuthRequiredError);
    expect(server.messages.filter((m: any) => m[0] === "EVENT")).toHaveLength(3);
    expect(onAuthRequired).toHaveBeenCalledTimes(1);
  });

  it("should retry when auth-required is received and authentication is completed", async () => {
    // First attempt to publish
    const spy = relay.publish(mockEvent, { reconnect: { count: Infinity, delay: 0 } }).catch(() => {});

    // Verify EVENT was sent
    await expect(server).toReceiveMessage(["EVENT", mockEvent]);

    // Send auth-required response
    server.send(["AUTH", "challenge-string"]);
    server.send(["OK", mockEvent.id, false, "auth-required: need to authenticate"]);

    // Send auth event
    const authEvent = { ...mockEvent, id: "auth-id" };
    relay.auth(authEvent);

    // Verify AUTH was sent
    await expect(server).toReceiveMessage(["AUTH", authEvent]);

    // Send successful auth response
    server.send(["OK", authEvent.id, true, ""]);

    // Wait for the event to be sent again
    await expect(server).toReceiveMessage(["EVENT", mockEvent]);

    // Send successful response for the retried event
    server.send(["OK", mockEvent.id, true, ""]);

    // Verify the final result is successful
    await expect(spy).resolves.toEqual({ ok: true, message: "", from: "wss://test" });
  });

  it("should support reconnection", async () => {
    const spy = relay.publish(mockEvent, { reconnect: true }).catch(() => {});

    await server.connected;
    server.close();
    await server.closed;

    // Should reconnect
    await expect(server.connected).resolves.toBeDefined();

    // Cleanup to prevent retries breaking other tests
    await spy;
  });

  it("should support retries on connection errors", async () => {
    const spy = relay.publish(mockEvent, { retries: 2 }).catch(() => {});

    await server.connected;
    server.close({ wasClean: false, code: 1000, reason: "error message" });
    await server.closed;

    // Should retry
    await expect(server.connected).resolves.toBeDefined();

    // Cleanup to prevent retries breaking other tests
    await spy;
  });
});

describe("operation-scoped EVENT/PUBLISH auth (13-05)", () => {
  it("T-13-01 (RESEARCH gap 1): a persistently auth-requiring relay receives exactly authRetries + 1 EVENT frames, then a terminal AuthRequiredError, with the default retries left in place", async () => {
    // The relay never really authenticates — onAuthRequired pokes authenticationResponse$ directly
    // (this suite's established out-of-band convention) so authSatisfied$ resolves and the shared
    // operator resends, while the mock relay keeps answering every EVENT with auth-required. Only the
    // operator's own authRetries budget (default 1) can end this, giving authRetries + 1 = 2 sends.
    const onAuthRequired = vi.fn(() => {
      relay.authenticationResponse$.next({ ok: true, from: relay.url });
    });

    const spy = relay.publish(mockEvent, { onAuthRequired, authTimeout: 50 }).catch((err) => err);

    // First EVENT
    await expect(server).toReceiveMessage(["EVENT", mockEvent]);
    server.send(["OK", mockEvent.id, false, "auth-required: need to authenticate"]);

    // Second (and last) EVENT — authRetries defaults to 1, so authRetries + 1 = 2 total sends
    await expect(server).toReceiveMessage(["EVENT", mockEvent]);
    server.send(["OK", mockEvent.id, false, "auth-required: need to authenticate"]);

    const result = await spy;
    expect(result).toBeInstanceOf(AuthRequiredError);

    // Prove publish's own (default, left-in-place) retry budget does NOT retry the exhausted auth
    // failure — this is the RESEARCH gap: without customRetryOperator's RelayClosedError skip, this
    // would fire a third (and more) EVENT frame after this.publishRetry's linear backoff (1000ms for
    // the first retry). Wait comfortably past that first-retry delay — not a short window — so this
    // assertion cannot pass vacuously just because the retry hadn't fired yet. Non-vacuity: this
    // assertion was observed RED (a 3rd EVENT frame arrives ~1s later) against a customRetryOperator
    // without the skip.
    await new Promise((resolve) => setTimeout(resolve, 1200));

    const eventFrames = server.messages.filter((m: any) => Array.isArray(m) && m[0] === "EVENT");
    expect(eventFrames).toHaveLength(2);
    expect(onAuthRequired).toHaveBeenCalledTimes(1);
  });

  it("RAUTH-02: a fresh publish sends its EVENT frame immediately, before any AUTH frame, even after an earlier publish already received auth-required", async () => {
    // First EVENT is told auth is required — the old pre-block would have made a fresh EVENT wait
    // behind this flag. Non-vacuity: this assertion was observed RED (the second EVENT never arrives)
    // against the pre-task event()'s ambient waitForAuth() wrapper. Deliberately no wait between the
    // first response and the second event() call: this fixture's keepAlive=0 drops the connection (and
    // resets auth state) within a few ms of nothing being subscribed, which would falsely "pass" even the
    // old pre-blocked model — checking immediately is what actually exercises RAUTH-02 rather than an
    // unrelated timing quirk.
    const firstSub = relay.event(mockEvent).subscribe({ error: () => undefined });
    await expect(server).toReceiveMessage(["EVENT", mockEvent]);
    server.send(["OK", mockEvent.id, false, "auth-required: need to authenticate"]);

    const secondEvent = { ...mockEvent, id: "second-event-id" };
    const secondSub = relay.event(secondEvent).subscribe({ error: () => undefined });

    // The second EVENT must be sent immediately, before any AUTH frame is ever sent
    await expect(server).toReceiveMessage(["EVENT", secondEvent]);
    expect(server.messages.some((m: any) => Array.isArray(m) && m[0] === "AUTH")).toBe(false);

    firstSub.unsubscribe();
    secondSub.unsubscribe();
  });

  it('RAUTH-01/RAUTH-03: invokes onAuthRequired with operation "publish" and resends the EVENT after the handler authenticates', async () => {
    const user = new FakeUser();
    const onAuthRequired = vi.fn(async () => {
      await relay.authenticate(user);
    });

    const spy = relay.publish(mockEvent, { onAuthRequired });

    await expect(server).toReceiveMessage(["EVENT", mockEvent]);
    server.send(["AUTH", "challenge-1"]);
    server.send(["OK", mockEvent.id, false, "auth-required: need to authenticate"]);

    const authMsg = (await server.nextMessage) as [string, NostrEvent];
    expect(authMsg[0]).toBe("AUTH");
    server.send(["OK", authMsg[1].id, true, ""]);

    await expect(server).toReceiveMessage(["EVENT", mockEvent]);
    server.send(["OK", mockEvent.id, true, ""]);

    await expect(spy).resolves.toEqual({ ok: true, message: "", from: "wss://test" });

    expect(onAuthRequired).toHaveBeenCalledTimes(1);
    expect(onAuthRequired).toHaveBeenCalledWith({
      relay,
      url: relay.url,
      challenge: "challenge-1",
      request: { verb: "EVENT", event: mockEvent },
      requirement: true,
      missingPubkeys: null,
      reason: "auth-required: need to authenticate",
      signal: expect.any(AbortSignal),
    });
  });

  it("RAUTH-04: a short authTimeout rejects the publish with AuthTimeoutError", async () => {
    const onAuthRequired = vi.fn();
    const spy = relay.publish(mockEvent, { onAuthRequired, authTimeout: 30 }).catch((err) => err);

    await expect(server).toReceiveMessage(["EVENT", mockEvent]);
    server.send(["OK", mockEvent.id, false, "auth-required: need to authenticate"]);

    const result = await spy;
    expect(result).toBeInstanceOf(AuthTimeoutError);
    expect(onAuthRequired).toHaveBeenCalledTimes(1);
  });

  it("RAUTH-04: a rejecting handler rejects the publish with AuthHandlerError carrying the rejection as cause", async () => {
    const cause = new Error("nope");
    const onAuthRequired = vi.fn().mockRejectedValue(cause);
    const spy = relay.publish(mockEvent, { onAuthRequired }).catch((err) => err);

    await expect(server).toReceiveMessage(["EVENT", mockEvent]);
    server.send(["OK", mockEvent.id, false, "auth-required: need to authenticate"]);

    const result = await spy;
    expect(result).toBeInstanceOf(AuthHandlerError);
    expect((result as AuthHandlerError).cause).toBe(cause);
  });

  it("RAUTH-04: authTimeout:false leaves the EVENT pending past a short window", async () => {
    const onAuthRequired = vi.fn(); // no-op — auth happens out of band, not through this handler
    const promise = relay.publish(mockEvent, { onAuthRequired, authTimeout: false }).catch(() => undefined);

    await expect(server).toReceiveMessage(["EVENT", mockEvent]);
    server.send(["OK", mockEvent.id, false, "auth-required: need to authenticate"]);

    // A short bound (e.g. 30ms) would already have errored/completed by now — authTimeout: false must not have
    await new Promise((resolve) => setTimeout(resolve, 60));
    let settled = false;
    void promise.finally(() => (settled = true));
    expect(settled).toBe(false);
    expect(onAuthRequired).toHaveBeenCalledTimes(1);
  });

  it("RAUTH-06: auth() stays raw when the relay answers auth-required", async () => {
    const onAuthRequired = vi.fn();
    const authEvent = { ...mockEvent, id: "auth-event-id" };
    const publish = vi.spyOn(relay, "publish");
    const result = relay.auth(authEvent);

    await expect(server).toReceiveMessage(["AUTH", authEvent]);
    server.send(["OK", authEvent.id, false, "auth-required: need to authenticate"]);

    const verdict = await result;
    expect(verdict).toMatchObject({
      ok: false,
      from: "wss://test",
      message: "auth-required: need to authenticate",
    });
    expect(onAuthRequired).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
    expect(verdict.error).toBeInstanceOf(RelayEventVerdictError);
  });

  it("RAUTH-06: waitForAuth:false never invokes the handler", async () => {
    const onAuthRequired = vi.fn();
    const result = relay.publish(mockEvent, { waitForAuth: false, onAuthRequired }).catch((error) => error);

    await expect(server).toReceiveMessage(["EVENT", mockEvent]);
    server.send(["OK", mockEvent.id, false, "auth-required: need to authenticate"]);

    expect(onAuthRequired).not.toHaveBeenCalled();
    await expect(result).resolves.toBeInstanceOf(AuthRequiredError);
  });

  it("D-15: publish's timeout is suspended across the auth phase", async () => {
    // Keep the socket alive across the auth phase. `event()` completes its per-attempt stream
    // (take(1)) on the auth-required OK, and this fixture's default keepAlive=0 then tears the
    // connection down while the async handler is still running, so the resend has to race a
    // reconnect. That drop is orthogonal to D-15 (which asserts only that the operation clock is
    // suspended, not that a zero keepAlive socket survives an auth phase), so raise keepAlive past
    // the handler's wait to isolate what this test actually measures.
    relay.keepAlive = 1_000;

    // Handler + wait together comfortably outlast `timeout`, so without suspension the clock would
    // fire and the publish would fail (non-vacuous). Both numbers are sized well above the
    // connection/first-round-trip overhead (tens of ms on a loaded CI box): the suspended clock must
    // keep enough remaining budget for the whole post-auth resend + OK, not barely enough.
    // Authentication is completed out of band via authenticationResponse$ (this suite's established
    // convention, see 13-02-SUMMARY.md) rather than a live relay.authenticate() round trip.
    const onAuthRequired = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
      relay.authenticationResponse$.next({ ok: true, from: "wss://test" });
    });

    const spy = relay.publish(mockEvent, { onAuthRequired, timeout: 80, authTimeout: false });

    await expect(server).toReceiveMessage(["EVENT", mockEvent]);
    server.send(["OK", mockEvent.id, false, "auth-required: need to authenticate"]);

    await expect(server).toReceiveMessage(["EVENT", mockEvent]);
    server.send(["OK", mockEvent.id, true, ""]);

    await expect(spy).resolves.toEqual({ ok: true, message: "", from: "wss://test" });
  });

  it("RAUTH-07: publish() forwards onAuthRequired to the underlying EVENT auth phase", async () => {
    const onAuthRequired = vi.fn();
    const spy = relay.publish(mockEvent, { onAuthRequired, authTimeout: 30 }).catch((err) => err);

    await expect(server).toReceiveMessage(["EVENT", mockEvent]);
    server.send(["OK", mockEvent.id, false, "auth-required: need to authenticate"]);

    await spy;
    expect(onAuthRequired).toHaveBeenCalledTimes(1);
  });
});

describe("request", () => {
  it("does not reconnect arbitrary errors", () => {
    const cause = new Error("programming error");
    let attempts = 0;
    const source = defer(() => {
      attempts += 1;
      return throwError(() => cause);
    });
    const spy = subscribeSpyTo(source.pipe((relay as any).customConnectionRetryOperator({ count: 2, delay: 0 })), {
      expectErrors: true,
    });

    expect(spy.getError()).toBe(cause);
    expect(attempts).toBe(1);
  });

  it("does not reconnect a clean close wrapped as a typed error", async () => {
    const close = new RelayConnectionClosedError("wss://test", { code: 1000, reason: "", wasClean: true });
    let attempts = 0;
    const source = defer(() => {
      attempts += 1;
      return throwError(() => close);
    });
    const spy = subscribeSpyTo(source.pipe((relay as any).customConnectionRetryOperator({ count: 1, delay: 0 })), {
      expectErrors: true,
    });

    await spy.onError();
    expect(spy.getError()).toBe(close);
    expect(attempts).toBe(1);
  });

  it("rejects auth() with a typed error when the socket closes before OK", async () => {
    subscribeSpyTo(relay.req({ kinds: [1] }, { id: "close-auth" }), { expectErrors: true });
    await expect(server).toReceiveMessage(["REQ", "close-auth", { kinds: [1] }]);

    const authEvent = { ...mockEvent, id: "close-auth-id" };
    const result = relay.auth(authEvent).catch((error) => error);
    await expect(server).toReceiveMessage(["AUTH", authEvent]);
    server.close({ wasClean: false, code: 1006, reason: "relay crashed" });

    const error = await result;
    expect(error).toBeInstanceOf(RelayConnectionClosedError);
    expect(error).toBeInstanceOf(RelayConnectionError);
    expect(error.message).toBe("Connection to wss://test closed (1006: relay crashed)");
  });

  it("errors req() with a typed error when the socket closes", async () => {
    const spy = subscribeSpyTo(relay.req({ kinds: [1] }, { id: "close-req" }), { expectErrors: true });
    await expect(server).toReceiveMessage(["REQ", "close-req", { kinds: [1] }]);
    server.close({ wasClean: false, code: 1006, reason: "relay crashed" });

    await spy.onError();
    expect(spy.getError()).toBeInstanceOf(RelayConnectionClosedError);
    expect(spy.getError()).toMatchObject({ code: 1006, wasClean: false });
  });

  it("reconnects unclean transport close errors", async () => {
    const close = { wasClean: false, code: 1006 };
    let attempts = 0;
    const source = defer(() => {
      attempts += 1;
      return attempts === 1 ? throwError(() => close) : of("connected");
    });
    const spy = subscribeSpyTo(source.pipe((relay as any).customConnectionRetryOperator({ count: 1, delay: 0 })), {
      expectErrors: true,
    });

    await spy.onComplete();
    expect(spy.getValues()).toEqual(["connected"]);
    expect(attempts).toBe(2);
  });

  it("should retry when auth-required is received and authentication is completed", async () => {
    // First attempt to request
    const spy = subscribeSpyTo(relay.request({ kinds: [1] }, { id: "sub1" }));

    // Verify REQ was sent
    await expect(server).toReceiveMessage(["REQ", "sub1", { kinds: [1] }]);

    // Send auth-required response
    server.send(["AUTH", "challenge-string"]);
    server.send(["CLOSED", "sub1", "auth-required: need to authenticate"]);

    // Send auth event
    const authEvent = { ...mockEvent, id: "auth-id" };
    const auth = relay.auth(authEvent);

    // Verify AUTH was sent
    await expect(server).toReceiveMessage(["AUTH", authEvent]);
    server.send(["OK", authEvent.id, true, ""]);

    // Wait for auth to complete
    await auth;

    // Wait for resubscribe (CLOSED triggers repeat, which waits for auth then re-sends REQ)
    await expect(server).toReceiveMessage(["REQ", "sub1", { kinds: [1] }]);

    // Send response
    server.send(["EVENT", "sub1", mockEvent]);
    server.send(["EOSE", "sub1"]);

    // Verify the final result is successful
    expect(spy.getLastValue()).toEqual(expect.objectContaining(mockEvent));
    expect(spy.receivedComplete()).toBe(true);
  });

  it("should support resubscribe", async () => {
    const spy = subscribeSpyTo(relay.request({ kinds: [1] }, { id: "sub1", resubscribe: true }));

    await expect(server).toReceiveMessage(["REQ", "sub1", { kinds: [1] }]);
    server.send(["CLOSED", "sub1", ""]);

    expect(spy.receivedComplete()).toBe(false);

    await expect(server).toReceiveMessage(["REQ", "sub1", { kinds: [1] }]);

    // Cleanup to prevent retries breaking other tests
    spy.unsubscribe();
  });

  it("should support reconnect on connection errors", async () => {
    const spy = subscribeSpyTo(relay.request({ kinds: [1] }, { reconnect: 5 }), { expectErrors: true });

    await server.connected;
    server.close({ wasClean: false, code: 1000, reason: "error message" });
    await server.closed;

    // Should retry
    await expect(server.connected).resolves.toBeDefined();

    // Cleanup to prevent retries breaking other tests
    spy.unsubscribe();
    await server.closed;
  });

  it("should pass request reconnect option to req retry operator", () => {
    const reconnect = { count: 2, delay: 5 };
    const retry = vi.spyOn(relay as any, "customConnectionRetryOperator");

    relay.request({ kinds: [1] }, { reconnect });

    expect(retry).toHaveBeenCalledWith(reconnect);
  });

  it("should throw AuthRequiredError when waitForAuth=false and relay responds with auth-required", async () => {
    const spy = subscribeSpyTo(relay.request({ kinds: [1] }, { id: "sub1", waitForAuth: false }), {
      expectErrors: true,
    });

    await expect(server).toReceiveMessage(["REQ", "sub1", { kinds: [1] }]);
    server.send(["CLOSED", "sub1", "auth-required: need to authenticate"]);

    await spy.onError();
    expect(spy.getError()).toBeInstanceOf(AuthRequiredError);
  });

  it("WR-01: request()'s operation clock fires against a relay that accepts the REQ and then says nothing at all", async () => {
    // No auth involved here at all — a relay that answers the REQ with total silence (no EVENT, no
    // EOSE, no CLOSED). req()'s own synthetic OPEN message is the only value this stream will ever
    // emit, and isReqProgress (CR-01/WR-01) correctly rejects it as bookkeeping, not progress — so
    // this test proves request()'s operation clock still starts and fires on its own, independent of
    // the auth-suspension mechanism the D-15 test below exercises.
    const spy = subscribeSpyTo(relay.request({ kinds: [1] }, { id: "sub1", timeout: 40 }), { expectErrors: true });

    await expect(server).toReceiveMessage(["REQ", "sub1", { kinds: [1] }]);
    // Deliberately send nothing back.

    await spy.onError();

    expect(spy.getError()).toBeInstanceOf(Error);
    expect(spy.receivedComplete()).toBe(false);
  });

  it("keeps the request lifetime active after an early event", async () => {
    const spy = subscribeSpyTo(relay.request({ kinds: [1] }, { id: "sub1", timeout: 40 }), { expectErrors: true });

    await expect(server).toReceiveMessage(["REQ", "sub1", { kinds: [1] }]);
    server.send(["EVENT", "sub1", mockEvent]);
    expect(spy.getValues()).toEqual([expect.objectContaining(mockEvent)]);

    await spy.onError();
    expect(spy.getError()).toBeInstanceOf(Error);
    expect(spy.receivedComplete()).toBe(false);
  });
});

describe("subscription", () => {
  it("should retry when auth-required is received and authentication is completed", async () => {
    // First attempt to request
    const spy = subscribeSpyTo(relay.subscription({ kinds: [1] }, { id: "sub1" }));

    // Verify REQ was sent
    await expect(server).toReceiveMessage(["REQ", "sub1", { kinds: [1] }]);

    // Send auth-required response
    server.send(["AUTH", "challenge-string"]);
    server.send(["CLOSED", "sub1", "auth-required: need to authenticate"]);

    // Send auth event
    const authEvent = { ...mockEvent, id: "auth-id" };
    const auth = relay.auth(authEvent);

    // Verify AUTH was sent
    await expect(server).toReceiveMessage(["AUTH", authEvent]);
    server.send(["OK", authEvent.id, true, ""]);

    // Wait for auth to complete
    await auth;

    // Wait for resubscribe (CLOSED triggers repeat, which waits for auth then re-sends REQ)
    await expect(server).toReceiveMessage(["REQ", "sub1", { kinds: [1] }]);

    // Send response
    server.send(["EVENT", "sub1", mockEvent]);
    server.send(["EOSE", "sub1"]);

    // Verify the final result is successful
    expect(spy.getValues()).toEqual([expect.objectContaining(mockEvent), "EOSE"]);
    expect(spy.receivedComplete()).toBe(false);
  });

  it("should support resubscribe", async () => {
    const spy = subscribeSpyTo(relay.subscription({ kinds: [1] }, { id: "sub1", resubscribe: true }));

    await expect(server).toReceiveMessage(["REQ", "sub1", { kinds: [1] }]);
    server.send(["CLOSED", "sub1", ""]);

    expect(spy.receivedComplete()).toBe(false);

    await expect(server).toReceiveMessage(["REQ", "sub1", { kinds: [1] }]);

    // Cleanup to prevent resubscribe breaking other tests
    spy.unsubscribe();
  });

  it("should support reconnection on connection errors", async () => {
    const spy = subscribeSpyTo(relay.subscription({ kinds: [1] }, { reconnect: 5 }), { expectErrors: true });

    await server.connected;
    server.close({ wasClean: false, code: 1006, reason: "relay crashed" });
    await server.closed;

    // Should retry
    await expect(server.connected).resolves.toBeDefined();

    // Cleanup to prevent reconnection breaking other tests
    spy.unsubscribe();
    await server.closed;
  });

  it.each([1, Infinity])("reconnects after socket errors with a retry count of %s", async (count) => {
    relay.reconnectTimer = () => timer(30);
    const spy = subscribeSpyTo(relay.subscription({ kinds: [1] }, { id: "sub1", reconnect: { count, delay: 0 } }), {
      expectErrors: true,
    });

    try {
      await expect(server).toReceiveMessage(["REQ", "sub1", { kinds: [1] }]);
      server.send(["EOSE", "sub1"]);
      server.error({ code: 1006, wasClean: false });

      expect(spy.receivedError()).toBe(false);
      await server.closed;

      server = new WS("wss://test", { jsonProtocol: true });
      await expect(server).toReceiveMessage(["REQ", "sub1", { kinds: [1] }]);
      server.send(["EOSE", "sub1"]);

      expect(spy.getValues()).toEqual(["EOSE", "EOSE"]);
      expect(spy.receivedComplete()).toBe(false);

      if (count === 1) {
        server.error({ code: 1006, wasClean: false });
        expect(spy.getError()).toBeInstanceOf(RelayConnectionError);
      }
    } finally {
      spy.unsubscribe();
      relay.close();
    }
  });

  it.each([false, { count: 0 }])("does not retry socket errors with reconnect %j", async (reconnect) => {
    const spy = subscribeSpyTo(relay.subscription({ kinds: [1] }, { id: "sub1", reconnect }), {
      expectErrors: true,
    });

    try {
      await expect(server).toReceiveMessage(["REQ", "sub1", { kinds: [1] }]);
      server.error({ code: 1006, wasClean: false });

      expect(spy.getError()).toBeInstanceOf(RelayConnectionError);
    } finally {
      spy.unsubscribe();
      relay.close();
    }
  });

  it("should pass subscription reconnect option to req retry operator", () => {
    const reconnect = { count: 2, delay: 5 };
    const retry = vi.spyOn(relay as any, "customConnectionRetryOperator");

    relay.subscription({ kinds: [1] }, { reconnect });

    expect(retry).toHaveBeenCalledWith(reconnect);
  });

  it("should throw AuthRequiredError when waitForAuth=false and relay responds with auth-required", async () => {
    const spy = subscribeSpyTo(relay.subscription({ kinds: [1] }, { id: "sub1", waitForAuth: false }), {
      expectErrors: true,
    });

    await expect(server).toReceiveMessage(["REQ", "sub1", { kinds: [1] }]);
    server.send(["CLOSED", "sub1", "auth-required: need to authenticate"]);

    await spy.onError();
    expect(spy.getError()).toBeInstanceOf(AuthRequiredError);
  });
});

describe("operation-scoped REQ auth (13-02)", () => {
  it("RAUTH-02: a fresh REQ is sent immediately while an earlier, unrelated REQ is auth-blocked", async () => {
    const specA = subscribeSpyTo(relay[RELAY_REQ_LIFECYCLE]([{ kinds: [1] }], { id: "a", authTimeout: 30 }), {
      expectErrors: true,
    });
    await expect(server).toReceiveMessage(["REQ", "a", { kinds: [1] }]);

    // "a" is told auth is required — the old pre-block would have made every OTHER REQ wait behind this
    server.send(["CLOSED", "a", "auth-required: need to authenticate"]);

    const specB = subscribeSpyTo(relay.req([{ kinds: [1] }], { id: "b" }));

    // "b" must send its own REQ immediately, before any AUTH frame is ever sent
    await expect(server).toReceiveMessage(["REQ", "b", { kinds: [1] }]);
    expect(server.messages.some((m: any) => m[0] === "AUTH")).toBe(false);

    specA.unsubscribe();
    specB.unsubscribe();
  });

  it("RAUTH-01: invokes onAuthRequired with the full operation-local context", async () => {
    const onAuthRequired = vi.fn().mockResolvedValue(undefined);
    const spy = subscribeSpyTo(
      relay[RELAY_REQ_LIFECYCLE]([{ kinds: [1] }], { id: "sub1", onAuthRequired, authTimeout: 50 }),
      {
        expectErrors: true,
      },
    );

    await expect(server).toReceiveMessage(["REQ", "sub1", { kinds: [1] }]);
    server.send(["AUTH", "challenge-xyz"]);
    server.send(["CLOSED", "sub1", "auth-required: need to authenticate"]);

    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(onAuthRequired).toHaveBeenCalledTimes(1);
    expect(onAuthRequired).toHaveBeenCalledWith({
      relay,
      url: relay.url,
      challenge: "challenge-xyz",
      request: { verb: "REQ", id: "sub1", filters: [{ kinds: [1] }] },
      requirement: true,
      missingPubkeys: null,
      reason: "auth-required: need to authenticate",
      signal: expect.any(AbortSignal),
    });

    spy.unsubscribe();
  });

  it("RAUTH-01: missingPubkeys reflects only the not-yet-authenticated entry of an array requirement", async () => {
    const userA = new FakeUser();
    const userB = new FakeUser();

    // Pre-authenticate userA on this connection via an unrelated REQ
    subscribeSpyTo(relay.req([{ kinds: [1] }], { id: "sub1" }));
    await server.nextMessage;
    server.send(["AUTH", "challenge-1"]);
    const authPromise = relay.authenticate(userA);
    const authMsg = (await server.nextMessage) as [string, NostrEvent];
    server.send(["OK", authMsg[1].id, true, ""]);
    await authPromise;

    const onAuthRequired = vi.fn().mockResolvedValue(undefined);
    const spy = subscribeSpyTo(
      relay[RELAY_REQ_LIFECYCLE]([{ kinds: [1] }], {
        id: "sub2",
        waitForAuth: [userA.pubkey, userB.pubkey],
        onAuthRequired,
        authTimeout: 50,
      }),
      { expectErrors: true },
    );

    await expect(server).toReceiveMessage(["REQ", "sub2", { kinds: [1] }]);
    server.send(["CLOSED", "sub2", "auth-required: need to authenticate"]);

    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(onAuthRequired).toHaveBeenCalledWith(expect.objectContaining({ missingPubkeys: [userB.pubkey] }));

    spy.unsubscribe();
  });

  it("RAUTH-03: retries exactly once by default and resends the REQ after the handler authenticates", async () => {
    const user = new FakeUser();
    const onAuthRequired = vi.fn(async () => {
      await relay.authenticate(user);
    });

    const spy = subscribeSpyTo(relay[RELAY_REQ_LIFECYCLE]([{ kinds: [1] }], { id: "sub1", onAuthRequired }));

    await expect(server).toReceiveMessage(["REQ", "sub1", { kinds: [1] }]);
    server.send(["AUTH", "challenge-1"]);
    server.send(["CLOSED", "sub1", "auth-required: need to authenticate"]);

    const authMsg = (await server.nextMessage) as [string, NostrEvent];
    expect(authMsg[0]).toBe("AUTH");
    server.send(["OK", authMsg[1].id, true, ""]);

    await expect(server).toReceiveMessage(["REQ", "sub1", { kinds: [1] }]);

    server.send(["EVENT", "sub1", mockEvent]);
    server.send(["EOSE", "sub1"]);

    await new Promise((resolve) => setTimeout(resolve, 10));

    const reqFrames = server.messages.filter((m: any) => m[0] === "REQ" && m[1] === "sub1");
    expect(reqFrames).toHaveLength(2);
    expect(onAuthRequired).toHaveBeenCalledTimes(1);

    spy.unsubscribe();
  });

  it("RAUTH-03: authRetries:2 allows three REQ frames total", async () => {
    const user = new FakeUser();
    const onAuthRequired = vi.fn(async () => {
      if (!relay.isAuthenticated(user.pubkey)) await relay.authenticate(user);
    });

    const spy = subscribeSpyTo(
      relay[RELAY_REQ_LIFECYCLE]([{ kinds: [1] }], { id: "sub1", onAuthRequired, authRetries: 2 }),
    );

    await expect(server).toReceiveMessage(["REQ", "sub1", { kinds: [1] }]);
    server.send(["AUTH", "challenge-1"]);
    server.send(["CLOSED", "sub1", "auth-required: need to authenticate"]);

    const authMsg = (await server.nextMessage) as [string, NostrEvent];
    server.send(["OK", authMsg[1].id, true, ""]);

    await expect(server).toReceiveMessage(["REQ", "sub1", { kinds: [1] }]);

    // The relay demands auth again on the second attempt (already-authenticated user, no new AUTH round trip)
    server.send(["CLOSED", "sub1", "auth-required: need to authenticate"]);

    await expect(server).toReceiveMessage(["REQ", "sub1", { kinds: [1] }]);

    server.send(["EVENT", "sub1", mockEvent]);
    server.send(["EOSE", "sub1"]);

    await new Promise((resolve) => setTimeout(resolve, 10));

    const reqFrames = server.messages.filter((m: any) => m[0] === "REQ" && m[1] === "sub1");
    expect(reqFrames).toHaveLength(3);
    expect(onAuthRequired).toHaveBeenCalledTimes(2);

    spy.unsubscribe();
  });

  it("RAUTH-03: authRetries:0 exhausts immediately without invoking the handler or retrying", async () => {
    const onAuthRequired = vi.fn();
    const spy = subscribeSpyTo(
      relay[RELAY_REQ_LIFECYCLE]([{ kinds: [1] }], { id: "sub1", onAuthRequired, authRetries: 0 }),
      {
        expectErrors: true,
      },
    );

    await expect(server).toReceiveMessage(["REQ", "sub1", { kinds: [1] }]);
    server.send(["CLOSED", "sub1", "auth-required: need to authenticate"]);

    await spy.onError();

    expect(spy.getError()).toBeInstanceOf(AuthRequiredError);
    expect(onAuthRequired).not.toHaveBeenCalled();

    const reqFrames = server.messages.filter((m: any) => m[0] === "REQ" && m[1] === "sub1");
    expect(reqFrames).toHaveLength(1);
  });

  it("RAUTH-04: a short authTimeout errors with AuthTimeoutError when the requirement is never satisfied", async () => {
    const onAuthRequired = vi.fn();
    const spy = subscribeSpyTo(
      relay[RELAY_REQ_LIFECYCLE]([{ kinds: [1] }], { id: "sub1", onAuthRequired, authTimeout: 30 }),
      {
        expectErrors: true,
      },
    );

    await expect(server).toReceiveMessage(["REQ", "sub1", { kinds: [1] }]);
    server.send(["CLOSED", "sub1", "auth-required: need to authenticate"]);

    await spy.onError();

    expect(spy.getError()).toBeInstanceOf(AuthTimeoutError);
    expect(onAuthRequired).toHaveBeenCalledTimes(1);
  });

  it("RAUTH-04: authTimeout:false waits past a short window and still retries once satisfied out of band", async () => {
    const onAuthRequired = vi.fn(); // no-op — auth happens out of band, not through this handler

    const spy = subscribeSpyTo(
      relay[RELAY_REQ_LIFECYCLE]([{ kinds: [1] }], { id: "sub1", onAuthRequired, authTimeout: false }),
    );

    await expect(server).toReceiveMessage(["REQ", "sub1", { kinds: [1] }]);
    server.send(["CLOSED", "sub1", "auth-required: need to authenticate"]);

    // A short bound (e.g. 30ms) would already have errored by now — authTimeout: false must not have
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(spy.receivedError()).toBe(false);
    expect(spy.receivedComplete()).toBe(false);

    // Satisfy the requirement out of band — e.g. a concurrent operation's handler authenticating the
    // same connection, or an in-flight relay.auth() the app already had running — not this REQ's own
    // handler. Poking authenticationResponse$ directly (matching this suite's existing convention for
    // "simulate successful authentication") avoids depending on a live challenge/AUTH round trip,
    // which this fixture's keepAlive=0 can drop while nothing is subscribed during the wait.
    relay.authenticationResponse$.next({ ok: true, from: "wss://test" });

    await expect(server).toReceiveMessage(["REQ", "sub1", { kinds: [1] }]);

    spy.unsubscribe();
  });

  it("RAUTH-05: two concurrent REQs each invoke their own handler independently", async () => {
    const userA = new FakeUser();
    const userB = new FakeUser();
    const handlerA = vi.fn(async () => {
      await relay.authenticate(userA);
    });
    const handlerB = vi.fn(async () => {
      await relay.authenticate(userB);
    });

    const specA = subscribeSpyTo(relay[RELAY_REQ_LIFECYCLE]([{ kinds: [1] }], { id: "a", onAuthRequired: handlerA }));
    const specB = subscribeSpyTo(relay[RELAY_REQ_LIFECYCLE]([{ kinds: [2] }], { id: "b", onAuthRequired: handlerB }));

    await expect(server).toReceiveMessage(["REQ", "a", { kinds: [1] }]);
    await expect(server).toReceiveMessage(["REQ", "b", { kinds: [2] }]);

    server.send(["AUTH", "challenge-1"]);
    server.send(["CLOSED", "a", "auth-required: need to authenticate"]);
    server.send(["CLOSED", "b", "auth-required: need to authenticate"]);

    // Respond OK to both AUTH round trips, regardless of arrival order
    for (let i = 0; i < 2; i++) {
      const msg = (await server.nextMessage) as [string, NostrEvent];
      expect(msg[0]).toBe("AUTH");
      server.send(["OK", msg[1].id, true, ""]);
    }

    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(handlerA).toHaveBeenCalledTimes(1);
    expect(handlerB).toHaveBeenCalledTimes(1);
    expect(server.messages.filter((m: any) => m[0] === "REQ" && m[1] === "a")).toHaveLength(2);
    expect(server.messages.filter((m: any) => m[0] === "REQ" && m[1] === "b")).toHaveLength(2);

    specA.unsubscribe();
    specB.unsubscribe();
  });

  it("RAUTH-05: a rejecting handler on one REQ does not affect a concurrent REQ's retry", async () => {
    const userB = new FakeUser();
    const handlerA = vi.fn().mockRejectedValue(new Error("nope"));
    const handlerB = vi.fn(async () => {
      await relay.authenticate(userB);
    });

    const specA = subscribeSpyTo(relay[RELAY_REQ_LIFECYCLE]([{ kinds: [1] }], { id: "a", onAuthRequired: handlerA }), {
      expectErrors: true,
    });
    const specB = subscribeSpyTo(relay[RELAY_REQ_LIFECYCLE]([{ kinds: [2] }], { id: "b", onAuthRequired: handlerB }));

    await expect(server).toReceiveMessage(["REQ", "a", { kinds: [1] }]);
    await expect(server).toReceiveMessage(["REQ", "b", { kinds: [2] }]);

    server.send(["AUTH", "challenge-1"]);
    server.send(["CLOSED", "a", "auth-required: need to authenticate"]);
    server.send(["CLOSED", "b", "auth-required: need to authenticate"]);

    await specA.onError();
    expect(specA.getError()).toBeInstanceOf(AuthHandlerError);

    const authMsg = (await server.nextMessage) as [string, NostrEvent];
    expect(authMsg[0]).toBe("AUTH");
    server.send(["OK", authMsg[1].id, true, ""]);

    await expect(server).toReceiveMessage(["REQ", "b", { kinds: [2] }]);

    specB.unsubscribe();
  });

  it("RAUTH-06: waitForAuth:false never invokes the handler and errors with AuthRequiredError", async () => {
    const onAuthRequired = vi.fn();
    const spy = subscribeSpyTo(
      relay[RELAY_REQ_LIFECYCLE]([{ kinds: [1] }], { id: "sub1", waitForAuth: false, onAuthRequired }),
      {
        expectErrors: true,
      },
    );

    await expect(server).toReceiveMessage(["REQ", "sub1", { kinds: [1] }]);
    server.send(["CLOSED", "sub1", "auth-required: need to authenticate"]);

    await spy.onError();

    expect(spy.getError()).toBeInstanceOf(AuthRequiredError);
    expect(onAuthRequired).not.toHaveBeenCalled();
  });

  it("D-03: a non-auth CLOSED prefix still throws RelayClosedError immediately, without invoking the handler", async () => {
    const onAuthRequired = vi.fn();
    const spy = subscribeSpyTo(relay[RELAY_REQ_LIFECYCLE]([{ kinds: [1] }], { id: "sub1", onAuthRequired }), {
      expectErrors: true,
    });

    await expect(server).toReceiveMessage(["REQ", "sub1", { kinds: [1] }]);
    server.send(["CLOSED", "sub1", "restricted: not allowed"]);

    await spy.onError();

    expect(spy.getError()).toBeInstanceOf(RelayClosedError);
    expect(spy.getError()).not.toBeInstanceOf(AuthRequiredError);
    expect(onAuthRequired).not.toHaveBeenCalled();
  });

  it.each(["constructor: hostile", "__proto__: hostile", "unknown: hostile"])(
    "FIX-01: treats %s as an untyped graceful close without reconnecting",
    async (reason) => {
      const spy = subscribeSpyTo(
        relay[RELAY_REQ_LIFECYCLE]([{ kinds: [1] }], { id: "sub1", reconnect: { count: 1, delay: 0 } }),
        { expectErrors: true },
      );

      await expect(server).toReceiveMessage(["REQ", "sub1", { kinds: [1] }]);
      server.send(["CLOSED", "sub1", reason]);

      await spy.onComplete();
      expect(spy.receivedError()).toBe(false);
      expect(server.messages.filter((m: any) => m[0] === "REQ" && m[1] === "sub1")).toHaveLength(1);
    },
  );

  it("FIX-01: keeps recognized CLOSED prefixes typed and excluded from reconnect", async () => {
    const spy = subscribeSpyTo(
      relay[RELAY_REQ_LIFECYCLE]([{ kinds: [1] }], { id: "sub1", reconnect: { count: 1, delay: 0 } }),
      { expectErrors: true },
    );

    await expect(server).toReceiveMessage(["REQ", "sub1", { kinds: [1] }]);
    server.send(["CLOSED", "sub1", "restricted: not allowed"]);

    await spy.onError();
    expect(spy.getError()).toBeInstanceOf(RelayClosedError);
    expect(spy.getError()).not.toBeInstanceOf(AuthRequiredError);
    expect(server.messages.filter((m: any) => m[0] === "REQ" && m[1] === "sub1")).toHaveLength(1);
  });

  it("D-15: request()'s operation clock is suspended across the auth phase", async () => {
    // Non-vacuity (13-09 Task 3 repair): the auth phase duration (100ms, the handler's own wait below)
    // deliberately EXCEEDS the operation timeout (40ms, passed to request() below) so the two are
    // unambiguously ordered on real timers (D-20) — without gate suspension the 40ms clock would fire
    // and error long before the 100ms auth round trip ever resolves, so the request can only survive
    // because the clock is paused for the whole auth phase and resumes with its remaining budget once
    // it closes. Verified by temporarily threading a fresh, never-opened AuthPhaseGate into request()'s
    // own suspendableTimeout call (so gate.active$ never reports "in an auth phase" and the clock is
    // never actually suspended): this test went RED (timed out waiting for spy.onComplete()) against
    // that substitution, and GREEN again once the real threaded gate was restored — recorded in the
    // plan SUMMARY.
    const onAuthRequired = vi.fn(async () => {
      // A slow out-of-band auth round trip, comfortably longer than request()'s own timeout budget.
      // Resolved via authenticationResponse$ (matching this suite's existing convention) rather than
      // a live relay.authenticate() round trip, which this fixture's keepAlive=0 can drop while
      // nothing is subscribed during the wait (a pre-existing quirk, reproducible pre-13-02 too).
      await new Promise((resolve) => setTimeout(resolve, 100));
      relay.authenticationResponse$.next({ ok: true, from: "wss://test" });
    });

    const spy = subscribeSpyTo(relay.request({ kinds: [1] }, { id: "sub1", onAuthRequired, timeout: 40 }));

    await expect(server).toReceiveMessage(["REQ", "sub1", { kinds: [1] }]);
    server.send(["CLOSED", "sub1", "auth-required: need to authenticate"]);

    await expect(server).toReceiveMessage(["REQ", "sub1", { kinds: [1] }]);

    server.send(["EVENT", "sub1", mockEvent]);
    server.send(["EOSE", "sub1"]);

    await spy.onComplete();

    expect(spy.getValues()).toEqual([expect.objectContaining(mockEvent)]);
    expect(spy.receivedError()).toBe(false);
  });

  it("D-08: the consecutive counter resets after real progress, so a second auth-required cycle is still handled", async () => {
    const user = new FakeUser();
    const onAuthRequired = vi.fn(async () => {
      if (!relay.isAuthenticated(user.pubkey)) await relay.authenticate(user);
    });

    const spy = subscribeSpyTo(relay[RELAY_REQ_LIFECYCLE]([{ kinds: [1] }], { id: "sub1", onAuthRequired }));

    await expect(server).toReceiveMessage(["REQ", "sub1", { kinds: [1] }]);
    server.send(["AUTH", "challenge-1"]);
    server.send(["CLOSED", "sub1", "auth-required: need to authenticate"]);

    const authMsg = (await server.nextMessage) as [string, NostrEvent];
    server.send(["OK", authMsg[1].id, true, ""]);

    await expect(server).toReceiveMessage(["REQ", "sub1", { kinds: [1] }]);

    // Real progress: an event is delivered on the resumed subscription
    server.send(["EVENT", "sub1", mockEvent]);
    server.send(["EOSE", "sub1"]);

    await new Promise((resolve) => setTimeout(resolve, 10));

    // A second, independent auth-required cycle on the same long-lived subscription
    server.send(["CLOSED", "sub1", "auth-required: need to authenticate"]);

    await expect(server).toReceiveMessage(["REQ", "sub1", { kinds: [1] }]);

    expect(onAuthRequired).toHaveBeenCalledTimes(2);
    expect(spy.receivedError()).toBe(false);

    spy.unsubscribe();
  });

  it("D-01: req() keeps multi-hop auth signalling internal to its operator chain", async () => {
    const user = new FakeUser();
    const onAuthRequired = vi.fn(async () => {
      await relay.authenticate(user);
    });

    const spy = subscribeSpyTo(relay[RELAY_REQ_LIFECYCLE]([{ kinds: [1] }], { id: "sub1", onAuthRequired }));

    await expect(server).toReceiveMessage(["REQ", "sub1", { kinds: [1] }]);
    server.send(["AUTH", "challenge-1"]);
    server.send(["CLOSED", "sub1", "auth-required: need to authenticate"]);

    const authMsg = (await server.nextMessage) as [string, NostrEvent];
    server.send(["OK", authMsg[1].id, true, ""]);

    await expect(server).toReceiveMessage(["REQ", "sub1", { kinds: [1] }]);

    server.send(["EVENT", "sub1", mockEvent]);
    server.send(["EOSE", "sub1"]);

    await new Promise((resolve) => setTimeout(resolve, 10));

    const validTypes = new Set(["OPEN", "EVENT", "EOSE", "CLOSED"]);
    expect(spy.getValues().length).toBeGreaterThan(0);
    expect(spy.getValues().every((v: any) => typeof v === "object" && v !== null && validTypes.has(v.type))).toBe(true);

    spy.unsubscribe();
  });
});

describe("operation-scoped REQ auth gap closure (13-09, CR-02/WR-01)", () => {
  it("T-13-09-01 (REQ leg of RESEARCH gap 1): a persistently auth-requiring relay receives exactly authRetries + 1 REQ frames, then a terminal AuthRequiredError, with the default retries left in place", async () => {
    // Synchronous handler — this is exactly what CR-02 dropped: driving the shared operator's
    // resubscribe from inside the very CLOSED dispatch that delivered auth-required. Against pre-Task-1
    // req(), the second REQ never reached the socket at all (silent complete, 0 events) instead of
    // exhausting cleanly with a terminal AuthRequiredError.
    const onAuthRequired = vi.fn(() => {
      relay.authenticationResponse$.next({ ok: true, from: relay.url });
    });

    // reconnect:true exercises customConnectionRetryOperator's RelayClosedError skip too (mirrors
    // T-13-01's genuine test of the analogous skip in publish()'s customRetryOperator) — without it,
    // the exhausted AuthRequiredError would be retried after the connection-retry's own backoff.
    const spy = subscribeSpyTo(
      relay[RELAY_REQ_LIFECYCLE]([{ kinds: [1] }], { id: "sub1", onAuthRequired, authTimeout: 50, reconnect: true }),
      { expectErrors: true },
    );

    // First REQ
    await expect(server).toReceiveMessage(["REQ", "sub1", { kinds: [1] }]);
    server.send(["CLOSED", "sub1", "auth-required: need to authenticate"]);

    // Second (and last) REQ — authRetries defaults to 1, so authRetries + 1 = 2 total sends
    await expect(server).toReceiveMessage(["REQ", "sub1", { kinds: [1] }]);
    server.send(["CLOSED", "sub1", "auth-required: need to authenticate"]);

    await spy.onError();
    expect(spy.getError()).toBeInstanceOf(AuthRequiredError);

    // Prove customConnectionRetryOperator's RelayClosedError skip (D-07) does not let a third REQ
    // frame land after the exhausted auth failure — DEFAULT_RETRY_CONFIG's first backoff is
    // count(1) * 1000ms = 1000ms. Wait comfortably past that (1200ms, matching T-13-01's identical
    // non-vacuity reasoning), not a short window, so this assertion cannot pass vacuously just
    // because the retry hadn't fired yet.
    await new Promise((resolve) => setTimeout(resolve, 1200));

    const reqFrames = server.messages.filter((m: any) => m[0] === "REQ" && m[1] === "sub1");
    expect(reqFrames).toHaveLength(2);
    expect(onAuthRequired).toHaveBeenCalledTimes(1);
  });

  it("CR-02: a synchronously-resolving auth phase produces a real REQ resend whose reply is observed", async () => {
    // waitForAuth: [] is an already-satisfied requirement (empty array), so per D-11 the shared
    // operator's wait resolves synchronously the instant the (synchronous, non-Promise-returning)
    // handler returns — driving the resubscribe from inside the very CLOSED-message dispatch that
    // delivered auth-required. This is the exact reentrancy CR-02 describes; an async handler always
    // worked correctly even against the pre-Task-1 code (13-05 precedent for the same defect class in
    // event()).
    const onAuthRequired = vi.fn();

    const spy = subscribeSpyTo(
      relay[RELAY_REQ_LIFECYCLE]([{ kinds: [1] }], { id: "sub1", onAuthRequired, waitForAuth: [] }),
    );

    await expect(server).toReceiveMessage(["REQ", "sub1", { kinds: [1] }]);
    server.send(["CLOSED", "sub1", "auth-required: need to authenticate"]);

    // The resend must actually reach the wire — against pre-Task-1 req() this second REQ frame never
    // arrived (the socket saw exactly one REQ frame and the subscriber silently completed with 0 events).
    await expect(server).toReceiveMessage(["REQ", "sub1", { kinds: [1] }]);
    expect(spy.receivedComplete()).toBe(false);

    // Non-vacuity: asserting only the frame count would still pass against a resend that reaches the
    // wire but joins a dead listen chain (count()'s pre-13-10 CR-03 shape) — the reply must be observed.
    server.send(["EVENT", "sub1", mockEvent]);
    server.send(["EOSE", "sub1"]);

    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(spy.getValues().some((v: any) => v.type === "EVENT" && v.event.id === mockEvent.id)).toBe(true);
    expect(onAuthRequired).toHaveBeenCalledTimes(1);

    spy.unsubscribe();
  });

  it("RAUTH-07 (inheritance leg): subscription()'s REQ resend is bounded exactly like req()'s own, not an unbounded loop", async () => {
    // Short — exists to prove subscription() inherits req()'s bound rather than re-testing the
    // mechanism, which the two tests above already cover directly on req().
    const onAuthRequired = vi.fn(() => {
      relay.authenticationResponse$.next({ ok: true, from: relay.url });
    });

    const spy = subscribeSpyTo(relay.subscription({ kinds: [1] }, { id: "sub1", onAuthRequired, authTimeout: 50 }), {
      expectErrors: true,
    });

    await expect(server).toReceiveMessage(["REQ", "sub1", { kinds: [1] }]);
    server.send(["CLOSED", "sub1", "auth-required: need to authenticate"]);

    await expect(server).toReceiveMessage(["REQ", "sub1", { kinds: [1] }]);
    server.send(["CLOSED", "sub1", "auth-required: need to authenticate"]);

    await spy.onError();
    expect(spy.getError()).toBeInstanceOf(AuthRequiredError);

    const reqFrames = server.messages.filter((m: any) => m[0] === "REQ" && m[1] === "sub1");
    expect(reqFrames).toHaveLength(2);
    expect(onAuthRequired).toHaveBeenCalledTimes(1);
  });
});

describe("send", () => {
  it("should send a custom message to the server", async () => {
    // Force a connection
    subscribeSpyTo(relay.subscription({ kinds: [1] }));
    await server.nextMessage;

    relay.send(["CUSTOM", "message"]);
    await server.nextMessage;
    expect(server).toHaveReceivedMessages([["CUSTOM", "message"]]);
  });
});

describe("multiplex", () => {
  it("should use underlying sock multiplex", () => {
    vi.spyOn(Reflect.get(relay, "socket"), "multiplex");

    subscribeSpyTo(
      relay.multiplex(
        () => ["OPEN"],
        () => ["CLOSE"],
        () => true,
      ),
    );

    expect(Reflect.get(relay, "socket").multiplex).toHaveBeenCalled();
  });
});

describe("authenticate", () => {
  const signer = new FakeUser();

  it.each([-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects invalid challengeRetries policy %s before connecting",
    async (challengeRetries) => {
      await expect(relay.authenticate(signer, { challengeRetries })).rejects.toThrow(
        "challengeRetries must be a finite non-negative integer",
      );
      expect(server.messages).toEqual([]);
    },
  );

  it.each([-1, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects invalid timeout policy %s before connecting",
    async (timeout) => {
      await expect(relay.authenticate(signer, { timeout })).rejects.toThrow(
        "timeout must be false or a finite non-negative duration",
      );
      expect(server.messages).toEqual([]);
    },
  );

  it("allows a zero timeout and expires before writing AUTH", async () => {
    await expect(relay.authenticate(signer, { timeout: 0 })).rejects.toBeInstanceOf(RelayAuthChallengeTimeoutError);
    expect(server.messages).toEqual([]);
  });

  it("allows zero challenge retries and rejects the first post-sign challenge change", async () => {
    const user = new FakeUser();
    const signEvent = vi.fn(async (template: Parameters<typeof user.signEvent>[0]) => {
      const event = await user.signEvent(template);
      relay.challenge$.next("changed");
      return event;
    });
    const promise = relay.authenticate({ signEvent }, { timeout: 500, challengeRetries: 0 });
    await expect(server.connected).resolves.toBeDefined();
    server.send(["AUTH", "original"]);

    await expect(promise).rejects.toBeInstanceOf(RelayAuthChallengeChangedError);
    expect(signEvent).toHaveBeenCalledOnce();
    expect(server.messages.some((message: any) => message[0] === "AUTH")).toBe(false);
  });

  it("waits for a challenge and rejects at the whole-operation deadline", async () => {
    const result = relay.authenticate(signer, { timeout: 20 }).catch((error) => error);

    await expect(server.connected).resolves.toBeDefined();
    expect(await result).toBeInstanceOf(RelayAuthChallengeTimeoutError);
    expect(server.messages.some((message: any) => message[0] === "AUTH")).toBe(false);
  });

  it("connects from fresh state and completes the full authentication flow", async () => {
    const promise = relay.authenticate(signer, { timeout: 500 });
    await expect(server.connected).resolves.toBeDefined();
    server.send(["AUTH", "challenge-string"]);
    await vi.waitFor(() => expect(server.messages.filter((message: any) => message[0] === "AUTH")).toHaveLength(1));
    const auth = server.messages.find((message: any) => message[0] === "AUTH") as ["AUTH", NostrEvent];
    server.send(["OK", auth[1].id, true, ""]);

    await expect(promise).resolves.toMatchObject({ ok: true });
    expect(relay.isAuthenticated(signer.pubkey)).toBe(true);
  });

  it("preserves signer rejection identity", async () => {
    const failure = new Error("signer refused");
    const promise = relay.authenticate({ signEvent: () => Promise.reject(failure) }, { timeout: 500 });
    await expect(server.connected).resolves.toBeDefined();
    server.send(["AUTH", "challenge-string"]);

    await expect(promise).rejects.toBe(failure);
  });

  it("applies one deadline across signer latency", async () => {
    const hung = relay.authenticate({ signEvent: () => new Promise<NostrEvent>(() => {}) }, { timeout: 20 });
    await expect(server.connected).resolves.toBeDefined();
    server.send(["AUTH", "challenge-hung"]);
    await expect(hung).rejects.toBeInstanceOf(RelayAuthChallengeTimeoutError);
  });

  it("keeps the raw reply bound when the outer timeout is disabled", async () => {
    relay.eventTimeout = 20;
    const unbounded = relay.authenticate(signer, { timeout: false });
    await expect(server.connected).resolves.toBeDefined();
    server.send(["AUTH", "challenge-unbounded"]);
    const auth = (await server.nextMessage) as ["AUTH", NostrEvent];
    expect(auth[0]).toBe("AUTH");
    await expect(unbounded).rejects.toBeInstanceOf(RelayEventTimeoutError);
  });

  it("serializes duplicate AUTH event IDs and keeps opposite outcomes with their logical calls", async () => {
    const signEvent = vi.fn((template: Parameters<typeof signer.signEvent>[0]) =>
      signer.signEvent({ ...template, created_at: 1_700_000_000 }),
    );
    const deterministicSigner = { signEvent };
    const first = relay.authenticate(deterministicSigner, { timeout: 500 });
    const firstAgain = first;
    const second = relay.authenticate(deterministicSigner, { timeout: 500 });
    await expect(server.connected).resolves.toBeDefined();
    server.send(["AUTH", "challenge-shared"]);

    await vi.waitFor(() => expect(server.messages.filter((message: any) => message[0] === "AUTH")).toHaveLength(1));
    const firstFrame = server.messages.find((message: any) => message[0] === "AUTH") as ["AUTH", NostrEvent];
    server.send(["OK", firstFrame[1].id, false, "older denied"]);
    await expect(first).resolves.toMatchObject({ ok: false, message: "older denied" });
    await expect(firstAgain).resolves.toMatchObject({ ok: false, message: "older denied" });
    expect(relay.authentications[signer.pubkey]).toMatchObject({ response: null });
    expect(relay.authenticationResponse).toBeNull();

    await vi.waitFor(() => expect(server.messages.filter((message: any) => message[0] === "AUTH")).toHaveLength(2));
    const secondFrame = server.messages.filter((message: any) => message[0] === "AUTH")[1] as ["AUTH", NostrEvent];
    expect(secondFrame[1].id).toBe(firstFrame[1].id);
    server.send(["OK", secondFrame[1].id, true, "newer accepted"]);

    await expect(second).resolves.toMatchObject({ ok: true, message: "newer accepted" });
    expect(signEvent).toHaveBeenCalledTimes(2);
    expect(relay.authentications[signer.pubkey]).toMatchObject({ response: { ok: true, message: "newer accepted" } });
    expect(relay.authenticationResponse).toMatchObject({ ok: true, message: "newer accepted" });
  });

  it("discards a stale signed candidate and re-signs the current challenge", async () => {
    const user = new FakeUser();
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => (releaseFirst = resolve));
    const challenges: string[] = [];
    const signEvent = vi.fn(async (template: Parameters<typeof user.signEvent>[0]) => {
      const challenge = template.tags.find((tag) => tag[0] === "challenge")?.[1] ?? "";
      challenges.push(challenge);
      if (challenges.length === 1) await firstGate;
      return user.signEvent(template);
    });

    const promise = relay.authenticate({ signEvent }, { timeout: 500 });
    await expect(server.connected).resolves.toBeDefined();
    server.send(["AUTH", "challenge-one"]);
    await vi.waitFor(() => expect(signEvent).toHaveBeenCalledTimes(1));
    relay.challenge$.next("challenge-two");
    releaseFirst();

    await vi.waitFor(() => expect(server.messages.filter((message: any) => message[0] === "AUTH")).toHaveLength(1));
    const auth = server.messages.find((message: any) => message[0] === "AUTH") as ["AUTH", NostrEvent];
    expect(auth[1].tags).toContainEqual(["challenge", "challenge-two"]);
    expect(server.messages.filter((message: any) => message[0] === "AUTH")).toHaveLength(1);
    server.send(["OK", auth[1].id, false, "denied"]);
    await expect(promise).resolves.toMatchObject({ ok: false, message: "denied" });
    expect(challenges).toEqual(["challenge-one", "challenge-two"]);
  });

  it("rejects exact freshness exhaustion without writing a stale candidate", async () => {
    const user = new FakeUser();
    let attempt = 0;
    const signEvent = vi.fn(async (template: Parameters<typeof user.signEvent>[0]) => {
      attempt += 1;
      const event = await user.signEvent(template);
      relay.challenge$.next(`challenge-${attempt + 1}`);
      return event;
    });
    const promise = relay.authenticate({ signEvent }, { timeout: 500, challengeRetries: 1 });
    await expect(server.connected).resolves.toBeDefined();
    server.send(["AUTH", "challenge-1"]);

    await expect(promise).rejects.toBeInstanceOf(RelayAuthChallengeChangedError);
    expect(signEvent).toHaveBeenCalledTimes(2);
    expect(server.messages.some((message: any) => message[0] === "AUTH")).toBe(false);
  });

  it("aborts a deferred signer and suppresses its late AUTH frame", async () => {
    const user = new FakeUser();
    const controller = new AbortController();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const signEvent = vi.fn(async (template: Parameters<typeof user.signEvent>[0]) => {
      await gate;
      return user.signEvent(template);
    });
    const reason = new Error("stop auth");
    const promise = relay.authenticate({ signEvent }, { timeout: 500, signal: controller.signal });
    await expect(server.connected).resolves.toBeDefined();
    server.send(["AUTH", "challenge-abort"]);
    await vi.waitFor(() => expect(signEvent).toHaveBeenCalledOnce());
    controller.abort(reason);

    await expect(promise).rejects.toBe(reason);
    release();
    await Promise.resolve();
    await Promise.resolve();
    expect(server.messages.some((message: any) => message[0] === "AUTH")).toBe(false);
    expect(relay.authentications).toEqual({});
  });

  it("unsubscribes an AUTH exchange aborted after its wire write and ignores a late OK", async () => {
    const controller = new AbortController();
    const reason = new Error("stop after write");
    const promise = relay.authenticate(signer, { timeout: 500, signal: controller.signal });
    await expect(server.connected).resolves.toBeDefined();
    server.send(["AUTH", "challenge-after-write"]);
    const auth = (await server.nextMessage) as ["AUTH", NostrEvent];

    controller.abort(reason);
    await expect(promise).rejects.toBe(reason);
    server.send(["OK", auth[1].id, true, "too late"]);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(relay.authentications[signer.pubkey]).toMatchObject({ response: null });
    expect(relay.authenticationResponse).toBeNull();
    expect(relay.authenticated).toBe(false);
    expect(relay.authenticatedPubkeys).toEqual([]);
  });

  it("unsubscribes an AUTH exchange at the outer timeout and ignores a late OK", async () => {
    // Observe the rejection immediately: under load the 20ms timeout can fire before the AUTH frame arrives
    const result = relay.authenticate(signer, { timeout: 20 }).catch((error) => error);
    await expect(server.connected).resolves.toBeDefined();
    server.send(["AUTH", "challenge-timeout-after-write"]);
    const auth = (await server.nextMessage) as ["AUTH", NostrEvent];

    expect(await result).toBeInstanceOf(RelayAuthChallengeTimeoutError);
    server.send(["OK", auth[1].id, true, "too late"]);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(relay.authentications[signer.pubkey]).toMatchObject({ response: null });
    expect(relay.authenticationResponse).toBeNull();
    expect(relay.authenticated).toBe(false);
    expect(relay.authenticatedPubkeys).toEqual([]);
  });
});

describe("concurrent AUTH attempts", () => {
  /** Reads the NIP-42 challenge tag from an AUTH frame */
  const challengeOf = (frame: unknown) =>
    (frame as ["AUTH", NostrEvent])[1].tags.find((t) => t[0] === "challenge")?.[1];

  /** A signer whose AUTH events never share an ID, even within the same second */
  const distinctSigner = (user: FakeUser) => {
    let offset = 0;
    return {
      signEvent: (draft: EventTemplate) => user.signEvent({ ...draft, created_at: draft.created_at + offset++ }),
    };
  };

  /** A signer whose AUTH events share an ID whenever the challenge is the same */
  const pinnedSigner = (user: FakeUser) => ({
    signEvent: (draft: EventTemplate) => user.signEvent({ ...draft, created_at: 1_700_000_000 }),
  });

  async function connectWithChallenge(challenge: string) {
    relay.reconnectTimer = () => timer(0);
    subscribeSpyTo(relay.subscription({ kinds: [1] }, { id: "auth-race", reconnect: { count: 1, delay: 0 } }));
    await expect(server).toReceiveMessage(["REQ", "auth-race", { kinds: [1] }]);
    server.send(["AUTH", challenge]);
    await firstValueFrom(relay.challenge$.pipe(filter((c) => c === challenge)));
  }

  it("keeps an accepted identity when a later same-key attempt is rejected", async () => {
    const user = new FakeUser();
    const signer = distinctSigner(user);
    await connectWithChallenge("c1");

    const first = relay.authenticate(signer);
    const firstFrame = (await server.nextMessage) as ["AUTH", NostrEvent];
    const second = relay.authenticate(signer);
    const secondFrame = (await server.nextMessage) as ["AUTH", NostrEvent];

    server.send(["OK", firstFrame[1].id, true, ""]);
    expect((await first).ok).toBe(true);
    expect(relay.isAuthenticated(user.pubkey)).toBe(true);

    server.send(["OK", secondFrame[1].id, false, "restricted: nope"]);
    expect((await second).ok).toBe(false);
    expect(relay.isAuthenticated(user.pubkey)).toBe(true);
    expect(relay.authentications[user.pubkey].response?.ok).toBe(true);
  });

  it("keeps an accepted identity when a later same-key attempt stalls", async () => {
    relay.eventTimeout = 50;
    const user = new FakeUser();
    const signer = distinctSigner(user);
    await connectWithChallenge("c1");

    const first = relay.authenticate(signer);
    const firstFrame = (await server.nextMessage) as ["AUTH", NostrEvent];
    const second = relay.authenticate(signer);
    await server.nextMessage; // deliberately never answered

    server.send(["OK", firstFrame[1].id, true, ""]);
    expect((await first).ok).toBe(true);

    await expect(second).rejects.toBeInstanceOf(RelayEventTimeoutError);
    expect(relay.isAuthenticated(user.pubkey)).toBe(true);
  });

  it("keeps an accepted identity when a later same-key attempt is cancelled", async () => {
    const user = new FakeUser();
    const signer = distinctSigner(user);
    await connectWithChallenge("c1");

    const first = relay.authenticate(signer);
    const firstFrame = (await server.nextMessage) as ["AUTH", NostrEvent];
    const controller = new AbortController();
    const second = relay.authenticate(signer, { signal: controller.signal }).catch((error) => error);
    await server.nextMessage;

    server.send(["OK", firstFrame[1].id, true, ""]);
    expect((await first).ok).toBe(true);

    controller.abort();
    expect(await second).toMatchObject({ name: "AbortError" });
    expect(relay.isAuthenticated(user.pubkey)).toBe(true);
  });

  it("lets overlapping multi-key handlers finish with delayed OKs and a bounded number of AUTH frames", async () => {
    const alice = new FakeUser();
    const bob = new FakeUser();
    const signers = [pinnedSigner(alice), pinnedSigner(bob)];
    const onAuthRequired = vi.fn(async (context: RelayAuthContext) => {
      await Promise.all(signers.map((signer) => context.relay.authenticate(signer, { signal: context.signal })));
    });
    const waitForAuth = [alice.pubkey, bob.pubkey];

    const reads = ["read-a", "read-b"].map((id) =>
      subscribeSpyTo(relay.subscription({ kinds: [1] }, { id, waitForAuth, onAuthRequired })),
    );
    await expect(server).toReceiveMessage(["REQ", "read-a", { kinds: [1] }]);
    await expect(server).toReceiveMessage(["REQ", "read-b", { kinds: [1] }]);
    server.send(["AUTH", "c1"]);
    server.send(["CLOSED", "read-a", "auth-required: protected"]);
    server.send(["CLOSED", "read-b", "auth-required: protected"]);

    // Answer every AUTH frame late, after both handlers have queued their attempts
    let answeredUpTo = 0;
    await vi.waitFor(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      const messages = server.messages as unknown[][];
      for (const message of messages.slice(answeredUpTo)) {
        if (message[0] === "AUTH") server.send(["OK", (message[1] as NostrEvent).id, true, ""]);
      }
      answeredUpTo = messages.length;

      const requests = messages.filter((message) => message[0] === "REQ");
      expect(requests).toHaveLength(4);
    });

    // Identical AUTH events are serialized, so at most one frame per key per handler reaches the socket
    const authFrames = (server.messages as unknown[][]).filter((m) => m[0] === "AUTH");
    expect(authFrames.length).toBeGreaterThanOrEqual(2);
    expect(authFrames.length).toBeLessThanOrEqual(4);
    expect(relay.isAuthenticated(waitForAuth)).toBe(true);
    for (const read of reads) expect(read.receivedError()).toBe(false);
  });

  it("records the first acceptance when a later identical attempt is queued behind it", async () => {
    const user = new FakeUser();
    const signer = pinnedSigner(user);
    await connectWithChallenge("c1");

    const first = relay.authenticate(signer);
    const firstFrame = (await server.nextMessage) as ["AUTH", NostrEvent];
    const second = relay.authenticate(signer);
    await new Promise((resolve) => setTimeout(resolve, 10));

    server.send(["OK", firstFrame[1].id, true, ""]);
    expect((await first).ok).toBe(true);
    expect(relay.isAuthenticated(user.pubkey)).toBe(true);

    const secondFrame = (await server.nextMessage) as ["AUTH", NostrEvent];
    expect(secondFrame[1].id).toBe(firstFrame[1].id);
    server.send(["OK", secondFrame[1].id, true, ""]);
    expect((await second).ok).toBe(true);
  });

  it.each([
    ["in order", false],
    ["out of order", true],
  ])("keeps both different-key identities when accepted %s", async (_label, reversed) => {
    const alice = new FakeUser();
    const bob = new FakeUser();
    await connectWithChallenge("c1");

    const aliceAuth = relay.authenticate(alice);
    const aliceFrame = (await server.nextMessage) as ["AUTH", NostrEvent];
    const bobAuth = relay.authenticate(bob);
    const bobFrame = (await server.nextMessage) as ["AUTH", NostrEvent];

    const frames = reversed ? [bobFrame, aliceFrame] : [aliceFrame, bobFrame];
    for (const frame of frames) server.send(["OK", frame[1].id, true, ""]);
    await Promise.all([aliceAuth, bobAuth]);

    expect(relay.isAuthenticated([alice.pubkey, bob.pubkey])).toBe(true);
  });

  it("lets a read progress when its handler's AUTH succeeds alongside a rejected duplicate", async () => {
    const user = new FakeUser();
    const signer = distinctSigner(user);
    const onAuthRequired = vi.fn(async () => {
      const results = await Promise.allSettled([relay.authenticate(signer), relay.authenticate(signer)]);
      expect(results.some((r) => r.status === "fulfilled" && r.value.ok)).toBe(true);
    });

    const spy = subscribeSpyTo(
      relay.subscription({ kinds: [1] }, { id: "gated", waitForAuth: user.pubkey, onAuthRequired, authTimeout: 1000 }),
    );
    await expect(server).toReceiveMessage(["REQ", "gated", { kinds: [1] }]);
    server.send(["AUTH", "c1"]);
    server.send(["CLOSED", "gated", "auth-required: protected"]);

    const firstFrame = (await server.nextMessage) as ["AUTH", NostrEvent];
    const secondFrame = (await server.nextMessage) as ["AUTH", NostrEvent];
    server.send(["OK", firstFrame[1].id, true, ""]);
    server.send(["OK", secondFrame[1].id, false, "restricted: duplicate"]);

    await expect(server).toReceiveMessage(["REQ", "gated", { kinds: [1] }]);
    server.send(["EVENT", "gated", mockEvent]);
    expect(spy.getValues()).toContainEqual(expect.objectContaining({ id: mockEvent.id }));
    expect(relay.isAuthenticated(user.pubkey)).toBe(true);
  });

  it("stops a multi-key handler from sending further AUTH once its read is gone", async () => {
    const alice = new FakeUser();
    const bob = new FakeUser();
    let handlerResult: Promise<unknown> | undefined;
    const onAuthRequired = vi.fn((context: RelayAuthContext) => {
      handlerResult = (async () => {
        await context.relay.authenticate(alice, { signal: context.signal });
        await context.relay.authenticate(bob, { signal: context.signal });
      })().catch((error) => error);
      return handlerResult as Promise<void>;
    });

    const spy = subscribeSpyTo(
      relay.subscription({ kinds: [1] }, { id: "multi-key", waitForAuth: [alice.pubkey, bob.pubkey], onAuthRequired }),
    );
    await expect(server).toReceiveMessage(["REQ", "multi-key", { kinds: [1] }]);
    server.send(["AUTH", "c1"]);
    server.send(["CLOSED", "multi-key", "auth-required: protected"]);

    const aliceFrame = (await server.nextMessage) as ["AUTH", NostrEvent];
    expect(aliceFrame[1].pubkey).toBe(alice.pubkey);

    // The read goes away while alice's AUTH is still waiting for OK
    spy.unsubscribe();
    expect(await handlerResult).toMatchObject({ name: "AbortError" });

    await new Promise((resolve) => setTimeout(resolve, 20));
    const authFrames = server.messages.filter((m) => (m as unknown[])[0] === "AUTH");
    expect(authFrames).toHaveLength(1);
  });

  it("re-signs a queued identical candidate instead of sending it with a replaced challenge", async () => {
    const user = new FakeUser();
    const signer = pinnedSigner(user);
    await connectWithChallenge("c2");

    const first = relay.authenticate(signer);
    const firstFrame = (await server.nextMessage) as ["AUTH", NostrEvent];
    const second = relay.authenticate(signer);
    await new Promise((resolve) => setTimeout(resolve, 10));

    server.send(["AUTH", "c3"]);
    await firstValueFrom(relay.challenge$.pipe(filter((c) => c === "c3")));
    server.send(["OK", firstFrame[1].id, true, ""]);
    await first;

    const secondFrame = await server.nextMessage;
    expect(challengeOf(secondFrame)).toBe("c3");
    server.send(["OK", (secondFrame as ["AUTH", NostrEvent])[1].id, true, ""]);
    expect((await second).ok).toBe(true);
  });

  it("rejects a queued auth() whose challenge changed instead of sending it", async () => {
    const user = new FakeUser();
    await connectWithChallenge("c2");

    const event = await pinnedSigner(user).signEvent(makeAuthEvent(relay.url, "c2"));
    const first = relay.auth(event);
    await server.nextMessage;
    const second = relay.auth(event);
    await new Promise((resolve) => setTimeout(resolve, 10));

    server.send(["AUTH", "c3"]);
    await firstValueFrom(relay.challenge$.pipe(filter((c) => c === "c3")));
    server.send(["OK", event.id, true, ""]);
    await first;

    await expect(second).rejects.toBeInstanceOf(RelayAuthChallengeStaleError);
    expect(server.messages.filter((m) => (m as unknown[])[0] === "AUTH")).toHaveLength(1);
  });

  it("never sends a queued AUTH from a closed socket on the reconnected socket", async () => {
    const user = new FakeUser();
    const signer = pinnedSigner(user);
    await connectWithChallenge("old");

    const first = relay.authenticate(signer).catch((error) => error);
    await server.nextMessage;
    const second = relay.authenticate(signer);
    await new Promise((resolve) => setTimeout(resolve, 10));

    server.close({ wasClean: false, code: 1006, reason: "relay crashed" });
    await server.closed;
    server = new WS("wss://test", { jsonProtocol: true });

    // The in-flight exchange dies with its socket as a typed error
    expect(await first).toBeInstanceOf(RelayConnectionClosedError);
    expect(await first).toMatchObject({ code: 1006, reason: "relay crashed", wasClean: false });

    // The resumed REQ is the first frame; nothing is sent with the old connection's challenge
    await expect(server).toReceiveMessage(["REQ", "auth-race", { kinds: [1] }]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(server.messages).toEqual([["REQ", "auth-race", { kinds: [1] }]]);

    server.send(["AUTH", "new"]);
    const freshFrame = await server.nextMessage;
    expect(challengeOf(freshFrame)).toBe("new");
    server.send(["OK", (freshFrame as ["AUTH", NostrEvent])[1].id, true, ""]);
    expect((await second).ok).toBe(true);
    expect(relay.isAuthenticated(user.pubkey)).toBe(true);
    relay.close();
  });
});

describe("multi-user authentication", () => {
  const userA = new FakeUser();
  const userB = new FakeUser();

  /** Completes a NIP-42 auth flow for a signer and returns the auth response */
  async function authenticateUser(user: FakeUser) {
    const promise = relay.authenticate(user);
    const message = (await server.nextMessage) as [string, NostrEvent];
    expect(message[0]).toBe("AUTH");
    server.send(["OK", message[1].id, true, ""]);
    return await promise;
  }

  /** Opens a connection and waits for an AUTH challenge from the relay */
  async function connectAndReceiveChallenge() {
    subscribeSpyTo(relay.req([{ kinds: [1] }], { id: "sub1" }));
    await server.nextMessage; // REQ
    server.send(["AUTH", "challenge-string"]);
    await firstValueFrom(relay.challenge$.pipe(filter((c) => c !== null)));
  }

  it("should track multiple authenticated users", async () => {
    await connectAndReceiveChallenge();

    await authenticateUser(userA);
    await authenticateUser(userB);

    expect(relay.authenticatedPubkeys).toEqual([userA.pubkey, userB.pubkey]);
    expect(relay.isAuthenticated(userA.pubkey)).toBe(true);
    expect(relay.isAuthenticated([userA.pubkey, userB.pubkey])).toBe(true);
    expect(relay.authenticated).toBe(true);
    expect(relay.authenticatedAs).toBe(userB.pubkey);
  });

  it("should track failed authentication per pubkey and allow re-authentication", async () => {
    await connectAndReceiveChallenge();

    await authenticateUser(userA);

    // userB fails to authenticate
    const failed = relay.authenticate(userB);
    const message = (await server.nextMessage) as [string, NostrEvent];
    server.send(["OK", message[1].id, false, "restricted: not allowed"]);
    await failed;

    expect(relay.isAuthenticated(userA.pubkey)).toBe(true);
    expect(relay.isAuthenticated(userB.pubkey)).toBe(false);
    expect(relay.isAuthenticated([userA.pubkey, userB.pubkey])).toBe(false);
    expect(relay.authenticatedPubkeys).toEqual([userA.pubkey]);

    // userB retries and succeeds
    await authenticateUser(userB);
    expect(relay.isAuthenticated(userB.pubkey)).toBe(true);
  });

  it("should mirror the most recent authentication on deprecated subjects", async () => {
    await connectAndReceiveChallenge();

    await authenticateUser(userA);
    await authenticateUser(userB);

    expect(relay.authentication?.pubkey).toBe(userB.pubkey);
    expect(relay.authenticationResponse?.ok).toBe(true);
  });

  it("should clear authentication state on disconnect", async () => {
    await connectAndReceiveChallenge();
    await authenticateUser(userA);
    expect(relay.authenticatedPubkeys).toEqual([userA.pubkey]);

    server.close();
    await server.closed;

    expect(relay.authentications$.value).toEqual({});
    expect(relay.authenticated).toBe(false);
    expect(relay.authenticatedPubkeys).toEqual([]);
  });

  it("should wait for the specified pubkey to authenticate before retrying a REQ", async () => {
    subscribeSpyTo(relay[RELAY_REQ_LIFECYCLE]([{ kinds: [1] }], { id: "sub1", waitForAuth: userB.pubkey }));

    await expect(server).toReceiveMessage(["REQ", "sub1", { kinds: [1] }]);
    server.send(["AUTH", "challenge-string"]);
    server.send(["CLOSED", "sub1", "auth-required: need to authenticate"]);

    // userA authenticates, but the REQ should not be retried for them
    await authenticateUser(userA);

    // The next client message must be userB's AUTH, not a resent REQ
    const authB = relay.authenticate(userB);
    const message = (await server.nextMessage) as [string, NostrEvent];
    expect(message[0]).toBe("AUTH");
    server.send(["OK", message[1].id, true, ""]);
    await authB;

    // Now that userB is authenticated the REQ is resent
    await expect(server).toReceiveMessage(["REQ", "sub1", { kinds: [1] }]);
  });

  it("should wait for all pubkeys in an array to authenticate before retrying a REQ", async () => {
    subscribeSpyTo(
      relay[RELAY_REQ_LIFECYCLE]([{ kinds: [1] }], { id: "sub1", waitForAuth: [userA.pubkey, userB.pubkey] }),
    );

    await expect(server).toReceiveMessage(["REQ", "sub1", { kinds: [1] }]);
    server.send(["AUTH", "challenge-string"]);
    server.send(["CLOSED", "sub1", "auth-required: need to authenticate"]);

    // Only one of the two required users authenticates
    await authenticateUser(userA);

    // The next client message must be userB's AUTH, not a resent REQ
    const authB = relay.authenticate(userB);
    const message = (await server.nextMessage) as [string, NostrEvent];
    expect(message[0]).toBe("AUTH");
    server.send(["OK", message[1].id, true, ""]);
    await authB;

    // Both users are authenticated so the REQ is resent
    await expect(server).toReceiveMessage(["REQ", "sub1", { kinds: [1] }]);
  });

  it("should wait for the specified pubkey to authenticate before retrying a publish", async () => {
    const promise = relay.publish(mockEvent, {
      retries: { count: Infinity, delay: 0 },
      waitForAuth: userB.pubkey,
    });

    await expect(server).toReceiveMessage(["EVENT", mockEvent]);
    server.send(["AUTH", "challenge-string"]);
    server.send(["OK", mockEvent.id, false, "auth-required: need to authenticate"]);

    // userA authenticates, but the EVENT should not be retried for them
    await authenticateUser(userA);

    // The next client message must be userB's AUTH, not a resent EVENT
    const authB = relay.authenticate(userB);
    const message = (await server.nextMessage) as [string, NostrEvent];
    expect(message[0]).toBe("AUTH");
    server.send(["OK", message[1].id, true, ""]);
    await authB;

    // Now that userB is authenticated the EVENT is resent
    await expect(server).toReceiveMessage(["EVENT", mockEvent]);
    server.send(["OK", mockEvent.id, true, ""]);

    await expect(promise).resolves.toEqual({ ok: true, message: "", from: "wss://test" });
  });
});

describe("count", () => {
  it("should report dispatch through onSent only after subscribing", async () => {
    const onSent = vi.fn();
    const observable = relay.count([{}], "timing", { retries: false, onSent });
    expect(onSent).not.toHaveBeenCalled();

    const result = firstValueFrom(observable);
    await expect(server).toReceiveMessage(["COUNT", "timing", {}]);
    expect(onSent).toHaveBeenCalledOnce();

    server.send(["COUNT", "timing", { count: 0 }]);
    expect(await result).toMatchObject({ count: 0 });
  });

  it.each(["response", "unsubscribe", "timeout", "refusal", "invalid response"])(
    "should not send CLOSE after %s",
    async (outcome) => {
      const spy = subscribeSpyTo(relay.count({ kinds: [1] }, "count1", { timeout: 50 }), {
        expectErrors: true,
      });
      await expect(server).toReceiveMessage(["COUNT", "count1", { kinds: [1] }]);

      if (outcome === "response") server.send(["COUNT", "count1", { count: 42 }]);
      else if (outcome === "unsubscribe") spy.unsubscribe();
      else if (outcome === "refusal") server.send(["CLOSED", "count1", "restricted: denied"]);
      else if (outcome === "invalid response") server.send(["COUNT", "count1", { count: -1 }]);

      if (outcome === "response") await spy.onComplete();
      else if (outcome !== "unsubscribe") await spy.onError();
      // Allow outbound WebSocket frames to reach the mock server before checking teardown.
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(server.messages).toEqual([["COUNT", "count1", { kinds: [1] }]]);
    },
  );

  it("should trigger connection to relay", async () => {
    const spy = subscribeSpyTo(relay.count([{ kinds: [1] }], "count1"));

    // Wait for connection
    await firstValueFrom(relay.connected$.pipe(filter(Boolean)));

    expect(relay.connected).toBe(true);
    spy.unsubscribe();
  });

  it("should send expected messages to relay", async () => {
    const spy = subscribeSpyTo(relay.count([{ kinds: [1] }], "count1"));

    await expect(server).toReceiveMessage(["COUNT", "count1", { kinds: [1] }]);
    spy.unsubscribe();
  });

  it("should emit count response", async () => {
    const spy = subscribeSpyTo(relay.count([{ kinds: [1] }], "count1"));
    await server.connected;

    // Send COUNT response
    server.send(["COUNT", "count1", { count: 42 }]);

    expect(spy.getValues()).toEqual([{ count: 42 }]);
    expect(spy.receivedComplete()).toBe(true);
  });

  it("should ignore COUNT responses that do not match subscription id", async () => {
    const spy = subscribeSpyTo(relay.count([{ kinds: [1] }], "count1"));
    await server.connected;

    // Send COUNT response with wrong subscription id
    server.send(["COUNT", "wrong_count", { count: 42 }]);

    // Send COUNT response with correct subscription id
    server.send(["COUNT", "count1", { count: 24 }]);

    expect(spy.getValues()).toEqual([{ count: 24 }]);
  });

  it("should error when CLOSED message is received before a COUNT response", async () => {
    const spy = subscribeSpyTo(relay.count([{ kinds: [1] }], "count1"), { expectErrors: true });
    await server.connected;

    // Send CLOSED message for the subscription
    server.send(["CLOSED", "count1", "reason"]);

    await spy.onError();
    expect(spy.getError()).toBeInstanceOf(RelayClosedError);
  });

  it("should report clean socket completion before COUNT as a typed terminal error", async () => {
    const spy = subscribeSpyTo(relay.count([{ kinds: [1] }], "count1", { retries: 3 }), {
      expectErrors: true,
    });
    await expect(server).toReceiveMessage(["COUNT", "count1", { kinds: [1] }]);

    server.close();
    await spy.onError();

    expect(spy.getError()).toBeInstanceOf(RelayCountResponseError);
    expect(spy.getError()).toMatchObject({ message: "COUNT completed without a response" });
    expect(server.messages.filter((message: any) => message[0] === "COUNT")).toHaveLength(1);
  });

  it("should error if no COUNT response received within timeout", async () => {
    vi.useFakeTimers();

    const spy = subscribeSpyTo(relay.count([{ kinds: [1] }], "count1"), { expectErrors: true });

    // Fast-forward time by 10 seconds
    vi.advanceTimersByTime(10000);
    await Promise.resolve();

    expect(spy.receivedError()).toBe(true);
    expect(spy.getError()).toBeInstanceOf(RelayCountTimeoutError);
  });

  it("should honor a custom whole-request timeout", async () => {
    vi.useFakeTimers();
    const spy = subscribeSpyTo(relay.count({ kinds: [1] }, "count1", { timeout: 25 }), { expectErrors: true });

    await vi.advanceTimersByTimeAsync(25);

    expect(spy.getError()).toBeInstanceOf(RelayCountTimeoutError);
  });

  it("should allow the whole-request timeout to be disabled", async () => {
    vi.useFakeTimers();
    const spy = subscribeSpyTo(relay.count({ kinds: [1] }, "count1", { timeout: false }));
    await vi.advanceTimersByTimeAsync(relay.countTimeout * 2);

    expect(spy.receivedError()).toBe(false);
    server.send(["COUNT", "count1", { count: 4 }]);
    expect(spy.getValues()).toEqual([{ count: 4 }]);
  });

  it("should reconnect and resend once after an unclean close", async () => {
    relay.reconnectTimer = () => timer(50);
    const spy = subscribeSpyTo(
      relay.count({ kinds: [1] }, "count1", { retries: { count: 1, delay: 50 }, timeout: false }),
      {
        expectErrors: true,
      },
    );
    await expect(server).toReceiveMessage(["COUNT", "count1", { kinds: [1] }]);

    server.close({ wasClean: false, code: 1006, reason: "relay crashed" });
    await server.closed;
    server = new WS("wss://test", { jsonProtocol: true });
    await server.connected;
    await expect(server).toReceiveMessage(["COUNT", "count1", { kinds: [1] }]);
    server.send(["COUNT", "count1", { count: 8 }]);

    expect(spy.getValues()).toEqual([{ count: 8 }]);
    expect(server.messages.filter((message: any) => message[0] === "COUNT")).toHaveLength(1);
  });

  it("should let retries false override reconnect and prevent a resend", async () => {
    relay.reconnectTimer = () => timer(50);
    const spy = subscribeSpyTo(
      relay.count({ kinds: [1] }, "count1", { retries: false, reconnect: { count: 3, delay: 0 }, timeout: false }),
      { expectErrors: true },
    );
    await expect(server).toReceiveMessage(["COUNT", "count1", { kinds: [1] }]);

    server.error({ wasClean: false, code: 1006, reason: "relay crashed" });
    await spy.onError();

    expect(server.messages.filter((message: any) => message[0] === "COUNT")).toHaveLength(1);
  });

  it("should not retry terminal malformed COUNT or CLOSED responses", async () => {
    const malformed = subscribeSpyTo(relay.count({ kinds: [1] }, "malformed", { retries: 3, timeout: false }), {
      expectErrors: true,
    });
    await expect(server).toReceiveMessage(["COUNT", "malformed", { kinds: [1] }]);
    server.send(["COUNT", "malformed", { count: -1 }]);
    await malformed.onError();

    const closed = subscribeSpyTo(relay.count({ kinds: [1] }, "closed", { retries: 3, timeout: false }), {
      expectErrors: true,
    });
    await expect(server).toReceiveMessage(["COUNT", "closed", { kinds: [1] }]);
    server.send(["CLOSED", "closed", "error: refused"]);
    await closed.onError();

    expect(malformed.getError()).toBeInstanceOf(RelayCountResponseError);
    expect(closed.getError()).toBeInstanceOf(RelayClosedError);
    expect(server.messages.filter((message: any) => message[0] === "COUNT")).toHaveLength(2);
  });

  it("should expire the whole-request deadline while waiting in retry backoff", async () => {
    relay.reconnectTimer = () => timer(0);
    const spy = subscribeSpyTo(
      relay.count({ kinds: [1] }, "count1", { retries: { count: 1, delay: 100 }, timeout: 25 }),
      { expectErrors: true },
    );
    await expect(server).toReceiveMessage(["COUNT", "count1", { kinds: [1] }]);

    server.close({ wasClean: false, code: 1006, reason: "relay crashed" });
    await spy.onError();

    expect(spy.getError()).toBeInstanceOf(RelayCountTimeoutError);
    expect(server.messages.filter((message: any) => message[0] === "COUNT")).toHaveLength(1);
  });

  it("should keep concurrent COUNT retry budgets independent", async () => {
    relay.reconnectTimer = () => timer(50);
    const noRetry = subscribeSpyTo(relay.count({ kinds: [1] }, "a", { retries: false, timeout: false }), {
      expectErrors: true,
    });
    const retryOnce = subscribeSpyTo(
      relay.count({ kinds: [2] }, "b", { retries: { count: 1, delay: 50 }, timeout: false }),
      {
        expectErrors: true,
      },
    );
    await expect(server).toReceiveMessage(["COUNT", "a", { kinds: [1] }]);
    await expect(server).toReceiveMessage(["COUNT", "b", { kinds: [2] }]);
    const initialFrames = server.messages.slice();

    server.close({ wasClean: false, code: 1006, reason: "relay crashed" });
    await noRetry.onError();
    await server.closed;
    server = new WS("wss://test", { jsonProtocol: true });
    await server.connected;
    await expect(server).toReceiveMessage(["COUNT", "b", { kinds: [2] }]);
    server.send(["COUNT", "b", { count: 2 }]);

    expect(retryOnce.getValues()).toEqual([{ count: 2 }]);
    expect(initialFrames.filter((message: any) => message[0] === "COUNT" && message[1] === "a")).toHaveLength(1);
    expect(initialFrames.filter((message: any) => message[0] === "COUNT" && message[1] === "b")).toHaveLength(1);
    expect(server.messages.filter((message: any) => message[0] === "COUNT" && message[1] === "a")).toHaveLength(0);
    expect(server.messages.filter((message: any) => message[0] === "COUNT" && message[1] === "b")).toHaveLength(1);
  });

  it("should not send multiple COUNT messages for multiple subscriptions", async () => {
    const sub = relay.count([{ kinds: [1] }], "count1");
    const subscriptions = [sub.subscribe(), sub.subscribe(), sub.subscribe(), sub.subscribe()];

    // Wait for connection
    await server.connected;

    // Consume all messages
    while (server.messagesToConsume.pendingItems.length > 0) await server.nextMessage;

    // Wait for all messages to be sent
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(server.messages).toEqual([["COUNT", "count1", { kinds: [1] }]]);
    subscriptions.forEach((subscription) => subscription.unsubscribe());
  });

  it("should wait when relay isn't ready", async () => {
    // @ts-expect-error
    relay._ready$.next(false);

    const spy = subscribeSpyTo(relay.count([{ kinds: [1] }], "count1"));

    // Wait 10ms to ensure the relay didn't receive anything
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(server.messages.length).toBe(0);

    // @ts-expect-error
    relay._ready$.next(true);

    await expect(server).toReceiveMessage(["COUNT", "count1", { kinds: [1] }]);
    spy.unsubscribe();
  });

  it("should handle multiple filters", async () => {
    const spy = subscribeSpyTo(relay.count([{ kinds: [1] }, { kinds: [2] }], "count1"));
    await server.connected;

    // Send COUNT response
    server.send(["COUNT", "count1", { count: 7 }]);

    expect(spy.getValues()).toEqual([{ count: 7 }]);
  });
});

describe("operation-scoped COUNT auth (13-04)", () => {
  it("RAUTH-02: a fresh COUNT is sent immediately while an earlier, unrelated REQ is auth-blocked", async () => {
    const reqSpy = subscribeSpyTo(relay[RELAY_REQ_LIFECYCLE]([{ kinds: [1] }], { id: "a", authTimeout: 30 }), {
      expectErrors: true,
    });
    await expect(server).toReceiveMessage(["REQ", "a", { kinds: [1] }]);

    // "a" is told auth is required — the old pre-block would have made a fresh COUNT wait behind this
    server.send(["CLOSED", "a", "auth-required: need to authenticate"]);

    const countSpy = subscribeSpyTo(relay.count([{ kinds: [1] }], "count1"));

    // The COUNT must be sent immediately, before any AUTH frame is ever sent
    await expect(server).toReceiveMessage(["COUNT", "count1", { kinds: [1] }]);
    expect(server.messages.some((m: any) => m[0] === "AUTH")).toBe(false);

    reqSpy.unsubscribe();
    countSpy.unsubscribe();
  });

  it("RAUTH-01: invokes onAuthRequired with the full operation-local context", async () => {
    const onAuthRequired = vi.fn().mockResolvedValue(undefined);
    const spy = subscribeSpyTo(relay.count([{ kinds: [1] }], "count1", { onAuthRequired, authTimeout: 50 }), {
      expectErrors: true,
    });

    await expect(server).toReceiveMessage(["COUNT", "count1", { kinds: [1] }]);
    server.send(["AUTH", "challenge-xyz"]);
    server.send(["CLOSED", "count1", "auth-required: need to authenticate"]);

    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(onAuthRequired).toHaveBeenCalledTimes(1);
    expect(onAuthRequired).toHaveBeenCalledWith({
      relay,
      url: relay.url,
      challenge: "challenge-xyz",
      request: { verb: "COUNT", id: "count1", filters: [{ kinds: [1] }] },
      requirement: true,
      missingPubkeys: null,
      reason: "auth-required: need to authenticate",
      signal: expect.any(AbortSignal),
    });

    spy.unsubscribe();
  });

  it("RAUTH-03: retries exactly once by default and resends the COUNT after the handler authenticates", async () => {
    const user = new FakeUser();
    const onAuthRequired = vi.fn(async () => {
      await relay.authenticate(user);
    });

    const spy = subscribeSpyTo(relay.count([{ kinds: [1] }], "count1", { onAuthRequired }));

    await expect(server).toReceiveMessage(["COUNT", "count1", { kinds: [1] }]);
    server.send(["AUTH", "challenge-1"]);
    server.send(["CLOSED", "count1", "auth-required: need to authenticate"]);

    const authMsg = (await server.nextMessage) as [string, NostrEvent];
    expect(authMsg[0]).toBe("AUTH");
    server.send(["OK", authMsg[1].id, true, ""]);

    await expect(server).toReceiveMessage(["COUNT", "count1", { kinds: [1] }]);

    server.send(["COUNT", "count1", { count: 3 }]);

    await spy.onComplete();

    const countFrames = server.messages.filter((m: any) => m[0] === "COUNT" && m[1] === "count1");
    expect(countFrames).toHaveLength(2);
    expect(onAuthRequired).toHaveBeenCalledTimes(1);
    expect(spy.getValues()).toEqual([{ count: 3 }]);
  });

  it("RAUTH-03: authRetries:2 allows three COUNT frames total", async () => {
    const user = new FakeUser();
    const onAuthRequired = vi.fn(async () => {
      if (!relay.isAuthenticated(user.pubkey)) await relay.authenticate(user);
    });

    const spy = subscribeSpyTo(relay.count([{ kinds: [1] }], "count1", { onAuthRequired, authRetries: 2 }));

    await expect(server).toReceiveMessage(["COUNT", "count1", { kinds: [1] }]);
    server.send(["AUTH", "challenge-1"]);
    server.send(["CLOSED", "count1", "auth-required: need to authenticate"]);

    const authMsg = (await server.nextMessage) as [string, NostrEvent];
    server.send(["OK", authMsg[1].id, true, ""]);

    await expect(server).toReceiveMessage(["COUNT", "count1", { kinds: [1] }]);

    // The relay demands auth again on the second attempt (already-authenticated user, no new AUTH round trip)
    server.send(["CLOSED", "count1", "auth-required: need to authenticate"]);

    await expect(server).toReceiveMessage(["COUNT", "count1", { kinds: [1] }]);

    server.send(["COUNT", "count1", { count: 9 }]);

    await spy.onComplete();

    const countFrames = server.messages.filter((m: any) => m[0] === "COUNT" && m[1] === "count1");
    expect(countFrames).toHaveLength(3);
    expect(onAuthRequired).toHaveBeenCalledTimes(2);
    expect(spy.getValues()).toEqual([{ count: 9 }]);
  });

  it("RAUTH-03: authRetries:0 exhausts immediately without invoking the handler or retrying", async () => {
    const onAuthRequired = vi.fn();
    const spy = subscribeSpyTo(relay.count([{ kinds: [1] }], "count1", { onAuthRequired, authRetries: 0 }), {
      expectErrors: true,
    });

    await expect(server).toReceiveMessage(["COUNT", "count1", { kinds: [1] }]);
    server.send(["CLOSED", "count1", "auth-required: need to authenticate"]);

    await spy.onError();

    expect(spy.getError()).toBeInstanceOf(AuthRequiredError);
    expect(onAuthRequired).not.toHaveBeenCalled();

    const countFrames = server.messages.filter((m: any) => m[0] === "COUNT" && m[1] === "count1");
    expect(countFrames).toHaveLength(1);
  });

  it("RAUTH-04: a short authTimeout errors with AuthTimeoutError when the requirement is never satisfied", async () => {
    const onAuthRequired = vi.fn();
    const spy = subscribeSpyTo(relay.count([{ kinds: [1] }], "count1", { onAuthRequired, authTimeout: 30 }), {
      expectErrors: true,
    });

    await expect(server).toReceiveMessage(["COUNT", "count1", { kinds: [1] }]);
    server.send(["CLOSED", "count1", "auth-required: need to authenticate"]);

    await spy.onError();

    expect(spy.getError()).toBeInstanceOf(AuthTimeoutError);
    expect(onAuthRequired).toHaveBeenCalledTimes(1);
  });

  it("RAUTH-04: a rejecting handler errors with AuthHandlerError carrying the rejection as cause", async () => {
    const cause = new Error("nope");
    const onAuthRequired = vi.fn().mockRejectedValue(cause);
    const spy = subscribeSpyTo(relay.count([{ kinds: [1] }], "count1", { onAuthRequired }), { expectErrors: true });

    await expect(server).toReceiveMessage(["COUNT", "count1", { kinds: [1] }]);
    server.send(["CLOSED", "count1", "auth-required: need to authenticate"]);

    await spy.onError();

    expect(spy.getError()).toBeInstanceOf(AuthHandlerError);
    expect((spy.getError() as AuthHandlerError).cause).toBe(cause);
  });

  it("RAUTH-06: waitForAuth:false never invokes the handler and errors with AuthRequiredError", async () => {
    const onAuthRequired = vi.fn();
    const spy = subscribeSpyTo(relay.count([{ kinds: [1] }], "count1", { waitForAuth: false, onAuthRequired }), {
      expectErrors: true,
    });

    await expect(server).toReceiveMessage(["COUNT", "count1", { kinds: [1] }]);
    server.send(["CLOSED", "count1", "auth-required: need to authenticate"]);

    await spy.onError();

    expect(spy.getError()).toBeInstanceOf(AuthRequiredError);
    expect(onAuthRequired).not.toHaveBeenCalled();
  });

  it("D-02/D-03: a non-auth CLOSED prefix still throws RelayClosedError immediately, without invoking the handler", async () => {
    const onAuthRequired = vi.fn();
    const spy = subscribeSpyTo(relay.count([{ kinds: [1] }], "count1", { onAuthRequired }), { expectErrors: true });

    await expect(server).toReceiveMessage(["COUNT", "count1", { kinds: [1] }]);
    server.send(["CLOSED", "count1", "restricted: not allowed"]);

    await spy.onError();

    expect(spy.getError()).toBeInstanceOf(RelayClosedError);
    expect(spy.getError()).not.toBeInstanceOf(AuthRequiredError);
    expect(onAuthRequired).not.toHaveBeenCalled();
  });

  it("D-15: count()'s 10s clock is suspended across the auth phase", async () => {
    // D-20 mandates real timers and no mocked time advance, and count()'s 10s budget is not
    // user-configurable (unlike request()'s opts.timeout), so a literal >10s real-time wait would
    // be the only other way to observe this. Instead, spy on the real global setTimeout and assert
    // the operation-clock timer is re-armed with (approximately) its full original budget after the
    // auth phase closes, rather than the auth-wait duration having been deducted from it — this is
    // "real ordering" (genuine setTimeout calls made by suspendableTimeout), not a mocked advance,
    // and fails RED against a reverted bare `timeout({first: 10_000, ...})` implementation, which
    // arms exactly once for the operation's whole lifetime and never re-arms around an auth phase.
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");

    const onAuthRequired = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      relay.authenticationResponse$.next({ ok: true, from: "wss://test" });
    });

    const spy = subscribeSpyTo(relay.count([{ kinds: [1] }], "count1", { onAuthRequired, authTimeout: false }));

    await expect(server).toReceiveMessage(["COUNT", "count1", { kinds: [1] }]);
    server.send(["CLOSED", "count1", "auth-required: need to authenticate"]);

    await expect(server).toReceiveMessage(["COUNT", "count1", { kinds: [1] }]);
    server.send(["COUNT", "count1", { count: 5 }]);

    await spy.onComplete();

    // The COUNT succeeded despite the auth interruption, rather than producing a COUNT-timeout error
    expect(spy.getValues()).toEqual([{ count: 5 }]);
    expect(spy.receivedError()).toBe(false);

    // The 10s clock was armed (before the auth phase) and re-armed (after it closed) with
    // essentially its full original budget, not `10_000 - the ~30ms auth wait`
    const fullBudgetArms = setTimeoutSpy.mock.calls.filter(([, delay]) => typeof delay === "number" && delay > 9000);
    expect(fullBudgetArms.length).toBeGreaterThanOrEqual(2);

    setTimeoutSpy.mockRestore();
  });
});

describe("operation-scoped COUNT auth gap closure (13-10, CR-03)", () => {
  it("T-13-10-01 (COUNT leg of RESEARCH gap 1): a persistently auth-requiring relay receives exactly authRetries + 1 COUNT frames, then a terminal AuthRequiredError, with the default retries left in place", async () => {
    // Synchronous handler — this is exactly what CR-03 dropped: driving the shared operator's
    // resubscribe from inside the very CLOSED dispatch that delivered auth-required. Against pre-Task-1
    // count(), the resend reached the wire (the verifier observed 2 COUNT frames) but joined a listen
    // chain that was already tearing down, so a genuine reply was never observed.
    const onAuthRequired = vi.fn(() => {
      relay.authenticationResponse$.next({ ok: true, from: relay.url });
    });

    const spy = subscribeSpyTo(relay.count([{ kinds: [1] }], "count1", { onAuthRequired, authTimeout: 50 }), {
      expectErrors: true,
    });

    // First COUNT
    await expect(server).toReceiveMessage(["COUNT", "count1", { kinds: [1] }]);
    server.send(["CLOSED", "count1", "auth-required: need to authenticate"]);

    // Second (and last) COUNT — authRetries defaults to 1, so authRetries + 1 = 2 total sends
    await expect(server).toReceiveMessage(["COUNT", "count1", { kinds: [1] }]);
    server.send(["CLOSED", "count1", "auth-required: need to authenticate"]);

    await spy.onError();
    expect(spy.getError()).toBeInstanceOf(AuthRequiredError);

    // Non-vacuity: count() has no separate outer retry/backoff layer of its own (unlike req()'s
    // customConnectionRetryOperator or publish()'s customRetryOperator), so this wait exists purely to
    // prove the assertion below cannot pass vacuously just because a hypothetical extra resend hadn't
    // fired yet — not a real backoff window count() has to skip.
    await new Promise((resolve) => setTimeout(resolve, 200));

    const countFrames = server.messages.filter((m: any) => m[0] === "COUNT" && m[1] === "count1");
    expect(countFrames).toHaveLength(2);
    expect(onAuthRequired).toHaveBeenCalledTimes(1);
  });

  it("CR-03: a synchronously-resolving auth phase produces a real COUNT resend whose reply is observed", async () => {
    // waitForAuth: [] is an already-satisfied requirement (empty array), so per D-11 the shared
    // operator's wait resolves synchronously the instant the (synchronous, non-Promise-returning)
    // handler returns — driving the resubscribe from inside the very CLOSED-message dispatch that
    // delivered auth-required. This is the exact reentrancy CR-03 describes.
    const onAuthRequired = vi.fn();

    const spy = subscribeSpyTo(relay.count([{ kinds: [1] }], "count1", { onAuthRequired, waitForAuth: [] }));

    await expect(server).toReceiveMessage(["COUNT", "count1", { kinds: [1] }]);
    server.send(["CLOSED", "count1", "auth-required: need to authenticate"]);

    // The resend must actually reach the wire — against pre-Task-1 count() the verifier observed the
    // second COUNT frame reaching the wire too (["COUNT","COUNT","CLOSE","CLOSE"]), so frame count alone
    // is not acceptance; the point is whether the reply below is ever actually observed.
    await expect(server).toReceiveMessage(["COUNT", "count1", { kinds: [1] }]);
    expect(spy.receivedComplete()).toBe(false);

    // The delay is the point — it is what the verifier used to demonstrate a genuine reply is never
    // observed against the pre-fix code (a real COUNT reply sent 50ms later never reached the
    // subscriber, which had already completed with zero values).
    await new Promise((resolve) => setTimeout(resolve, 50));
    server.send(["COUNT", "count1", { count: 7 }]);

    await spy.onComplete();

    expect(spy.getValues()).toEqual([{ count: 7 }]);
    expect(onAuthRequired).toHaveBeenCalledTimes(1);

    // Neither the refused attempt nor the successful one needs a client CLOSE.
    const closeFrames = server.messages.filter((m: any) => m[0] === "CLOSE" && m[1] === "count1");
    expect(closeFrames).toHaveLength(0);
  });
});

describe("close", () => {
  it("should close the socket", async () => {
    subscribeSpyTo(relay.req([{ kinds: [1] }]));
    await server.connected;

    relay.close();
    await server.closed;
    expect(relay.connected).toBe(false);
  });

  it("should complete the internal ready$ source so the watchTower cannot re-arm reconnect", async () => {
    const sub = subscribeSpyTo(relay.req([{ kinds: [1] }]));
    await server.connected;
    expect(relay.ready).toBe(true);

    relay.close();
    sub.unsubscribe();

    // close() is terminal: ready must be flipped false (trips the startReconnectTimer guard)
    // and the source completed so nothing can keep it resolvable
    expect(relay.ready).toBe(false);
    expect((relay as any)._ready$.isStopped).toBe(true);
  });

  it("should cancel a pending reconnect timer so it cannot fire after close", async () => {
    vi.useFakeTimers();
    // Long backoff like the real exponential reconnect timer (capped at 5 minutes)
    relay.reconnectTimer = () => timer(300_000);

    const sub = subscribeSpyTo(relay.req([{ kinds: [1] }], { id: "sub1" }), { expectErrors: true });

    // Simulate an unclean disconnect -> arms the reconnect timer and flips ready false
    server.error({ reason: "relay crashed", code: 1006, wasClean: false });
    await Promise.resolve();
    expect(relay.ready).toBe(false);

    // Full shutdown: unsubscribe consumers and close the relay
    sub.unsubscribe();
    relay.close();
    await Promise.resolve();

    // The reconnect timer must have been cancelled: advancing past the backoff
    // should NOT flip the relay back to ready (a surviving timer would keep the
    // event loop alive and reconnect after the consumer asked to shut down).
    vi.advanceTimersByTime(300_000);
    await Promise.resolve();
    expect(relay.ready).toBe(false);
  });

  it("should cancel the keepAlive reset timer armed at refcount-zero so it cannot hold the event loop open", async () => {
    vi.useFakeTimers();
    relay.keepAlive = 30_000; // override the beforeEach default of 0

    // Track pending timers by their delay so we can isolate the keepAlive timer
    // from unrelated mock-socket timers (which use small delays). RxJS's `timer()`
    // schedules through setInterval, so we wrap that (not setTimeout).
    const faked = globalThis.setInterval;
    const fakedClear = globalThis.clearInterval;
    const pending = new Map<any, number>();
    // @ts-expect-error wrap the faked interval to record delays
    globalThis.setInterval = (fn: any, ms?: any, ...args: any[]) => {
      const id = faked(fn, ms, ...args);
      pending.set(id, ms);
      return id;
    };
    // @ts-expect-error wrap the faked clear to drop tracked timers
    globalThis.clearInterval = (id: any) => {
      pending.delete(id);
      return fakedClear(id);
    };

    try {
      const sub = subscribeSpyTo(relay.req([{ kinds: [1] }], { id: "sub1" }));
      await vi.advanceTimersByTimeAsync(0);

      // refcount -> 0 arms timer(keepAlive) inside the watchTower's share()
      sub.unsubscribe();
      const armed = [...pending.values()].filter((ms) => ms === 30_000).length;
      expect(armed).toBeGreaterThan(0); // sanity: the keepAlive timer was actually armed

      // close() must cancel it so the process can exit without waiting out keepAlive
      relay.close();
      const surviving = [...pending.values()].filter((ms) => ms === 30_000).length;
      expect(surviving).toBe(0);
    } finally {
      globalThis.setInterval = faked;
      globalThis.clearInterval = fakedClear;
    }
  });
});

describe("negentropy", () => {
  beforeEach(() => {
    // Mock relay to support NIP-77
    vi.spyOn(relay, "getSupported").mockResolvedValue([1, 77]);
  });

  it("should throw error if relay does not support NIP-77", async () => {
    vi.spyOn(relay, "getSupported").mockResolvedValue([1, 2, 3]);

    const store: NostrEvent[] = [];
    const filter = { kinds: [1] };
    const spy = subscribeSpyTo(relay.negentropy(store, filter), { expectErrors: true });
    await spy.onError();
    expect(spy.getError()).toEqual(expect.objectContaining({ message: "Relay does not support NIP-77" }));
  });

  it("should send NEG-OPEN when starting sync", async () => {
    const store: NostrEvent[] = [];
    const filter = { kinds: [1] };
    const spy = subscribeSpyTo(relay.negentropy(store, filter), { expectErrors: true });

    // Wait for connection and NEG-OPEN message
    await server.connected;
    const negOpenMsg = (await server.nextMessage) as any[];
    expect(negOpenMsg[0]).toBe("NEG-OPEN");
    expect(negOpenMsg[2]).toEqual(filter);
    expect(typeof negOpenMsg[1]).toBe("string"); // negId

    // Send error to end the test
    server.send(["NEG-ERR", negOpenMsg[1], "test done"]);
    await spy.onError();
  });

  it("should handle NEG-ERR messages by throwing an error", async () => {
    const store: NostrEvent[] = [];
    const filter = { kinds: [1] };
    const spy = subscribeSpyTo(relay.negentropy(store, filter), { expectErrors: true });

    await server.connected;
    const negOpenMsg = (await server.nextMessage) as any[];
    const negId = negOpenMsg[1] as string;

    // Send error response
    server.send(["NEG-ERR", negId, "Something went wrong"]);

    await spy.onError();
    expect(spy.getError()).toEqual(expect.objectContaining({ message: "Something went wrong" }));

    // NEG-CLOSE should still be sent
    await expect(server).toReceiveMessage(["NEG-CLOSE", negId]);
  });

  it("should support abort signal to cancel sync", async () => {
    const store: NostrEvent[] = [];
    const filter = { kinds: [1] };
    const controller = new AbortController();

    // Abort immediately before starting sync
    controller.abort();

    const spy = subscribeSpyTo(relay.negentropy(store, filter, { signal: controller.signal }), { expectErrors: true });
    await spy.onComplete();
    expect(spy.getValues()).toEqual([]);
  });
});

describe("sync", () => {
  beforeEach(() => {
    // Mock relay to support NIP-77
    vi.spyOn(relay, "getSupported").mockResolvedValue([1, 77]);
  });

  it("should return an observable that completes when sync is complete", async () => {
    const store: NostrEvent[] = [];
    const filter = { kinds: [1] };

    const spy = subscribeSpyTo(relay.sync(store, filter), { expectErrors: true });

    await server.connected;
    const negOpenMsg = (await server.nextMessage) as any[];
    const negId = negOpenMsg[1] as string;

    // Send error to trigger completion
    server.send(["NEG-ERR", negId, "test complete"]);

    // Wait for error (which triggers observable to error out)
    await spy.onError();

    // Verify observable completed (with error in this case)
    expect(spy.receivedError()).toBe(true);
    expect(spy.getError()?.message).toBe("test complete");
  });

  it("should handle errors during sync", async () => {
    const store: NostrEvent[] = [];
    const filter = { kinds: [1] };

    const spy = subscribeSpyTo(relay.sync(store, filter), { expectErrors: true });

    await server.connected;
    const negOpenMsg = (await server.nextMessage) as any[];
    const negId = negOpenMsg[1] as string;

    // Send error
    server.send(["NEG-ERR", negId, "Sync failed"]);

    // Wait for error
    await spy.onError();

    // Verify observable errored
    expect(spy.receivedError()).toBe(true);
    expect(spy.getError()?.message).toBe("Sync failed");
  });

  it("should send NEG-CLOSE when observable is unsubscribed", async () => {
    const store: NostrEvent[] = [];
    const filter = { kinds: [1] };

    const spy = subscribeSpyTo(relay.sync(store, filter), { expectErrors: true });

    await server.connected;
    const negOpenMsg = (await server.nextMessage) as any[];
    const negId = negOpenMsg[1] as string;

    // Unsubscribe before completion - this should trigger NEG-CLOSE
    spy.unsubscribe();

    // Wait and verify NEG-CLOSE was sent
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(server.messages.some((m) => m[0] === "NEG-CLOSE" && m[1] === negId)).toBe(true);
  });

  it("should complete observable when relay disconnect during sync", async () => {
    const store: NostrEvent[] = [];
    const filter = { kinds: [1] };

    const spy = subscribeSpyTo(relay.sync(store, filter), { expectErrors: true });

    await server.connected;
    await server.nextMessage; // NEG-OPEN

    // Close connection during sync
    server.close({ wasClean: false, code: 1006, reason: "Connection lost" });

    // Should error the observable
    await spy.onError();
    expect(spy.receivedError()).toBe(true);
  });

  it("sync reconnects an unclean negotiation with a fresh id", async () => {
    const close = { wasClean: false, code: 1006, reason: "relay crashed" };
    const ids: string[] = [];
    let attempts = 0;
    vi.spyOn(relay, "negentropy").mockImplementation((_store, _filter, opts) =>
      defer(() => {
        ids.push(opts?.id ?? "missing");
        attempts += 1;
        return attempts === 1 ? throwError(() => close) : of({ have: [], need: [] });
      }),
    );

    const spy = subscribeSpyTo(relay.sync([], {}, SyncDirection.RECEIVE, { reconnect: { count: 1, delay: 0 } }), {
      expectErrors: true,
    });
    await spy.onComplete();

    expect(attempts).toBe(2);
    expect(ids).toHaveLength(2);
    expect(ids[0]).not.toBe("missing");
    expect(ids[1]).not.toBe(ids[0]);
  });

  it("sync does not reconnect relay verdict failures", async () => {
    let attempts = 0;
    vi.spyOn(relay, "negentropy").mockImplementation(() =>
      defer(() => {
        attempts += 1;
        return throwError(() => new RelayClosedError("restricted: denied"));
      }),
    );

    const spy = subscribeSpyTo(relay.sync([], {}, SyncDirection.RECEIVE, { reconnect: 3 }), { expectErrors: true });
    await spy.onError();

    expect(attempts).toBe(1);
    expect(spy.getError()).toBeInstanceOf(RelayClosedError);
  });

  it("sync gives the negotiation and each transfer their own consecutive auth budget", async () => {
    let negotiationSubscriptions = 0;
    let eventSubscriptions = 0;
    const onAuthRequired = vi.fn(() => {
      relay.authentications$.next({
        [mockEvent.pubkey]: { event: mockEvent as any, response: { ok: true, from: relay.url } },
      });
    });
    vi.spyOn(relay, "negentropy").mockImplementation(() =>
      defer(() => {
        negotiationSubscriptions += 1;
        return negotiationSubscriptions === 1
          ? throwError(() => new AuthRequiredError("auth-required: negotiate"))
          : of({ have: [mockEvent.id], need: [] });
      }),
    );
    vi.spyOn(relay, "event").mockImplementation(() =>
      defer(() => {
        eventSubscriptions += 1;
        return eventSubscriptions === 1
          ? throwError(() => new AuthRequiredError("auth-required: event"))
          : of({ ok: true, from: relay.url });
      }),
    );

    const spy = subscribeSpyTo(
      relay.sync([mockEvent], {}, SyncDirection.SEND, { authRetries: 1, onAuthRequired, authTimeout: false }),
    );
    await spy.onComplete();

    expect(negotiationSubscriptions).toBe(2);
    expect(eventSubscriptions).toBe(2);
    expect(onAuthRequired).toHaveBeenCalledTimes(2);
    expect(spy.getValues().map((message) => message.type)).toEqual(["sent"]);
  });

  it("sync runs one auth phase for concurrent transfers refused together", async () => {
    const user = new FakeUser();
    const events = [user.note("a"), user.note("b"), user.note("c")];
    let authenticated = false;
    const onAuthRequired = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      authenticated = true;
      relay.authentications$.next({
        [user.pubkey]: { event: events[0] as any, response: { ok: true, from: relay.url } },
      });
    });
    vi.spyOn(relay, "negentropy").mockImplementation(() => of({ have: events.map((e) => e.id), need: [] }));
    vi.spyOn(relay, "event").mockImplementation(() =>
      defer(() =>
        authenticated
          ? of({ ok: true, from: relay.url })
          : throwError(() => new AuthRequiredError("auth-required: protected")),
      ),
    );

    const spy = subscribeSpyTo(relay.sync(events, {}, SyncDirection.SEND, { onAuthRequired, concurrency: 3 }));
    await spy.onComplete();

    expect(onAuthRequired).toHaveBeenCalledTimes(1);
    expect(spy.getValues().map((message) => message.type)).toEqual(["sent", "sent", "sent"]);
  });

  it("sync still ends with AuthRequiredError when the relay never accepts auth", async () => {
    const user = new FakeUser();
    const events = [user.note("a"), user.note("b"), user.note("c")];
    const onAuthRequired = vi.fn(() => {
      relay.authentications$.next({
        [user.pubkey]: { event: events[0] as any, response: { ok: true, from: relay.url } },
      });
    });
    vi.spyOn(relay, "negentropy").mockImplementation(() => of({ have: events.map((e) => e.id), need: [] }));
    vi.spyOn(relay, "event").mockImplementation(() =>
      defer(() => throwError(() => new AuthRequiredError("auth-required: protected"))),
    );

    const spy = subscribeSpyTo(relay.sync(events, {}, SyncDirection.SEND, { onAuthRequired, concurrency: 3 }), {
      expectErrors: true,
    });
    await spy.onError();

    expect(spy.getError()).toBeInstanceOf(AuthRequiredError);
    expect(onAuthRequired).toHaveBeenCalledTimes(1);
  });

  it("sync cancel signal tears down the active negotiation", async () => {
    const controller = new AbortController();
    const teardown = vi.fn();
    vi.spyOn(relay, "negentropy").mockReturnValue(NEVER.pipe(finalize(teardown)));

    const spy = subscribeSpyTo(relay.sync([], {}, SyncDirection.RECEIVE, { signal: controller.signal }), {
      expectErrors: true,
    });
    controller.abort();
    await spy.onComplete();

    expect(teardown).toHaveBeenCalledOnce();
    expect(spy.getValues()).toEqual([]);
  });
});

describe("sync negotiation auth migration (13-06 superseded by Phase 24)", () => {
  beforeEach(() => {
    // Mock relay to support NIP-77
    vi.spyOn(relay, "getSupported").mockResolvedValue([1, 77]);
  });

  /**
   * Drives one full round trip of the real NIP-77 protocol against the mock server: builds a fresh
   * server-side `Negentropy` storage from `serverIds`, reconciles it against the client's NEG-OPEN
   * initial message, and sends the response as a NEG-MSG. With both sides holding fewer than 32 items
   * this always resolves the negotiation in a single round trip (see `lib/negentropy.ts`'s
   * `splitRange` — small ranges go straight to an IdList frame), so `reconcile(have, need)` on the
   * client fires exactly once with genuine have/need arrays. No existing test in this suite drives a
   * completed negotiation; RAUTH-08 needs one to reach sync()'s internal event()/req() calls.
   */
  async function serverRespondToNegOpen(negOpenMsg: any[], serverIds: string[]) {
    const serverStorage = new NegentropyStorageVector();
    for (const id of serverIds) serverStorage.insert(0, id);
    serverStorage.seal();
    const serverNe = new Negentropy(serverStorage);
    const [responseMsg] = await serverNe.reconcile<string>(negOpenMsg[3]);
    server.send(["NEG-MSG", negOpenMsg[1], responseMsg]);
  }

  it("RAUTH-02: after an earlier REQ received auth-required, a fresh sync negotiation sends NEG-OPEN immediately", async () => {
    // Keep watchTower's connection alive independent of the auth-blocked REQ below: once that REQ's own
    // auth phase begins, its inner observable completes and unsubscribes from watchTower, and without
    // another subscriber holding the connection open this fixture's keepAlive=0 would drop it (and
    // resetState() would clear the flag) before negentropy() ever gets a chance to observe it — which
    // would make even the old pre-blocked negentropy() falsely "pass" for the wrong reason.
    subscribeSpyTo(relay.req([{ kinds: [1] }], { id: "keepalive" }));
    await server.nextMessage; // drain the keepalive REQ frame

    // An earlier REQ is told auth is required — the old pre-block would have made a fresh negentropy
    // negotiation wait behind this flag. Non-vacuity: this assertion was observed RED (no NEG-OPEN
    // ever arrives) against the pre-task negentropy()'s ambient waitForAuth() wrapper.
    subscribeSpyTo(relay[RELAY_REQ_LIFECYCLE]([{ kinds: [1] }], { id: "sub1", authTimeout: 30 }), {
      expectErrors: true,
    });
    await expect(server).toReceiveMessage(["REQ", "sub1", { kinds: [1] }]);
    server.send(["CLOSED", "sub1", "auth-required: need to authenticate"]);

    const spy = subscribeSpyTo(relay.sync([], { kinds: [1] }, SyncDirection.RECEIVE, { authTimeout: 30 }), {
      expectErrors: true,
    });

    // The negotiation must send NEG-OPEN immediately, before any AUTH frame is ever sent
    const negOpenMsg = (await server.nextMessage) as any[];
    expect(negOpenMsg[0]).toBe("NEG-OPEN");
    expect(server.messages.some((m: any) => Array.isArray(m) && m[0] === "AUTH")).toBe(false);

    server.send(["NEG-ERR", negOpenMsg[1], "test done"]);
    await spy.onError();
  });

  it("RAUTH-01/RAUTH-03: invokes onAuthRequired for sync negotiation and resends after authentication", async () => {
    // Simulates out-of-band authentication landing on this connection (this suite's established
    // convention, e.g. 13-02-SUMMARY.md) rather than a live relay.authenticate() round trip —
    // negentropy() never subscribes watchTower, so a real AUTH challenge is never observed by
    // relay.challenge here.
    const onAuthRequired = vi.fn(() => {
      relay.authenticationResponse$.next({ ok: true, from: "wss://test" });
    });
    const spy = subscribeSpyTo(relay.sync([], { kinds: [1] }, SyncDirection.RECEIVE, { onAuthRequired }), {
      expectErrors: true,
    });

    const negOpen1 = (await server.nextMessage) as any[];
    expect(negOpen1[0]).toBe("NEG-OPEN");
    server.send(["NEG-ERR", negOpen1[1], "auth-required: need to authenticate"]);

    // negentropySync's own per-attempt cleanup sends NEG-CLOSE as soon as the NEG-ERR rejects it
    await expect(server).toReceiveMessage(["NEG-CLOSE", negOpen1[1]]);

    const negOpen2 = (await server.nextMessage) as any[];
    expect(negOpen2[0]).toBe("NEG-OPEN");

    expect(onAuthRequired).toHaveBeenCalledTimes(1);
    expect(onAuthRequired).toHaveBeenCalledWith(
      expect.objectContaining({
        request: { verb: "NEG-OPEN", id: negOpen1[1], filter: { kinds: [1] } },
        reason: "auth-required: need to authenticate",
      }),
    );

    server.send(["NEG-ERR", negOpen2[1], "test done"]);
    await spy.onError();
  });

  it("RAUTH-03: a relay that keeps rejecting receives exactly authRetries + 1 NEG-OPEN frames (default authRetries:1)", async () => {
    const onAuthRequired = vi.fn(() => {
      relay.authenticationResponse$.next({ ok: true, from: "wss://test" });
    });
    const spy = subscribeSpyTo(relay.sync([], { kinds: [1] }, SyncDirection.RECEIVE, { onAuthRequired }), {
      expectErrors: true,
    });

    const negOpen1 = (await server.nextMessage) as any[];
    server.send(["NEG-ERR", negOpen1[1], "auth-required: need to authenticate"]);
    await expect(server).toReceiveMessage(["NEG-CLOSE", negOpen1[1]]);

    const negOpen2 = (await server.nextMessage) as any[];
    // The relay keeps rejecting even though the connection is now marked authenticated —
    // consecutive count reaches authRetries (1), so this second signal is terminal without a third
    // NEG-OPEN.
    server.send(["NEG-ERR", negOpen2[1], "auth-required: need to authenticate"]);

    await spy.onError();
    expect(spy.getError()).toBeInstanceOf(AuthRequiredError);
    expect(onAuthRequired).toHaveBeenCalledTimes(1);

    const negOpenFrames = server.messages.filter((m: any) => Array.isArray(m) && m[0] === "NEG-OPEN");
    expect(negOpenFrames).toHaveLength(2);
  });

  it("RAUTH-03: authRetries:0 exhausts immediately without invoking the handler or retrying", async () => {
    const onAuthRequired = vi.fn();
    const spy = subscribeSpyTo(
      relay.sync([], { kinds: [1] }, SyncDirection.RECEIVE, { onAuthRequired, authRetries: 0 }),
      { expectErrors: true },
    );

    const negOpen = (await server.nextMessage) as any[];
    server.send(["NEG-ERR", negOpen[1], "auth-required: need to authenticate"]);

    await spy.onError();
    expect(spy.getError()).toBeInstanceOf(AuthRequiredError);
    expect(onAuthRequired).not.toHaveBeenCalled();

    const negOpenFrames = server.messages.filter((m: any) => Array.isArray(m) && m[0] === "NEG-OPEN");
    expect(negOpenFrames).toHaveLength(1);
  });

  it("RAUTH-04: a short authTimeout rejects the negotiation with AuthTimeoutError", async () => {
    const onAuthRequired = vi.fn();
    const spy = subscribeSpyTo(
      relay.sync([], { kinds: [1] }, SyncDirection.RECEIVE, { onAuthRequired, authTimeout: 30 }),
      { expectErrors: true },
    );

    const negOpen = (await server.nextMessage) as any[];
    server.send(["NEG-ERR", negOpen[1], "auth-required: need to authenticate"]);

    await spy.onError();
    expect(spy.getError()).toBeInstanceOf(AuthTimeoutError);
    expect(onAuthRequired).toHaveBeenCalledTimes(1);
  });

  it("RAUTH-04: a rejecting handler rejects the negotiation with AuthHandlerError carrying the rejection as cause", async () => {
    const cause = new Error("nope");
    const onAuthRequired = vi.fn().mockRejectedValue(cause);
    const spy = subscribeSpyTo(relay.sync([], { kinds: [1] }, SyncDirection.RECEIVE, { onAuthRequired }), {
      expectErrors: true,
    });

    const negOpen = (await server.nextMessage) as any[];
    server.send(["NEG-ERR", negOpen[1], "auth-required: need to authenticate"]);

    await spy.onError();
    expect(spy.getError()).toBeInstanceOf(AuthHandlerError);
    expect((spy.getError() as AuthHandlerError).cause).toBe(cause);
  });

  it("RAUTH-06: waitForAuth:false rejects immediately with AuthRequiredError without invoking the handler", async () => {
    const onAuthRequired = vi.fn();
    const spy = subscribeSpyTo(
      relay.sync([], { kinds: [1] }, SyncDirection.RECEIVE, { onAuthRequired, waitForAuth: false }),
      { expectErrors: true },
    );

    const negOpen = (await server.nextMessage) as any[];
    server.send(["NEG-ERR", negOpen[1], "auth-required: need to authenticate"]);

    await spy.onError();
    expect(spy.getError()).toBeInstanceOf(AuthRequiredError);
    expect(onAuthRequired).not.toHaveBeenCalled();
  });

  it("Abort: aborting the caller's signal while a sync auth phase is pending completes", async () => {
    const controller = new AbortController();
    const onAuthRequired = vi.fn(); // never authenticates — the abort, not the handler, must resolve this
    const spy = subscribeSpyTo(
      relay.sync([], { kinds: [1] }, SyncDirection.RECEIVE, {
        onAuthRequired,
        authTimeout: false,
        signal: controller.signal,
      }),
      { expectErrors: true },
    );

    const negOpen = (await server.nextMessage) as any[];
    server.send(["NEG-ERR", negOpen[1], "auth-required: need to authenticate"]);

    // Give the auth phase a moment to start (handler invoked, now waiting on authSatisfied$)
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(onAuthRequired).toHaveBeenCalledTimes(1);

    controller.abort();

    await spy.onComplete();
  });

  it("RAUTH-08: sync()'s internal SEND direction invokes the caller's onAuthRequired", async () => {
    const onAuthRequired = vi.fn();

    const spy = subscribeSpyTo(
      relay.sync([mockEvent], { kinds: [1] }, SyncDirection.SEND, { onAuthRequired, authTimeout: 30 }),
      { expectErrors: true },
    );

    const negOpen = (await server.nextMessage) as any[];
    expect(negOpen[0]).toBe("NEG-OPEN");

    // The server's storage is empty, so the client's one local event is a "have" — the negotiation
    // completes in one round trip and sync() dispatches it as an internal EVENT send.
    await serverRespondToNegOpen(negOpen, []);

    let eventMsg = (await server.nextMessage) as any[];
    while (eventMsg[0] !== "EVENT") eventMsg = (await server.nextMessage) as any[];
    expect(eventMsg).toEqual(["EVENT", mockEvent]);
    server.send(["OK", mockEvent.id, false, "auth-required: need to authenticate"]);

    // This must fail RED against a sync() whose internal event() call passes no options — the caller's
    // handler would then be invoked only for the negentropy negotiation, never for the SEND-direction
    // EVENT. The shared sync coordinator treats terminal auth exhaustion as an operation error, so
    // waiting for sync() to error
    // is sufficient synchronization (no arbitrary sleep needed).
    await spy.onError();

    expect(onAuthRequired).toHaveBeenCalledWith(
      expect.objectContaining({ request: { verb: "EVENT", event: mockEvent } }),
    );
  });

  it("RAUTH-08: sync()'s internal RECEIVE-direction req() call invokes the caller's onAuthRequired", async () => {
    const onAuthRequired = vi.fn();

    const spy = subscribeSpyTo(
      relay.sync([], { kinds: [1] }, SyncDirection.RECEIVE, { onAuthRequired, authTimeout: 30 }),
      { expectErrors: true },
    );

    const negOpen = (await server.nextMessage) as any[];
    expect(negOpen[0]).toBe("NEG-OPEN");

    // The server's storage has one event the client is missing — the negotiation completes in one
    // round trip and sync() dispatches an internal REQ to fetch it.
    await serverRespondToNegOpen(negOpen, [mockEvent.id]);

    let reqMsg = (await server.nextMessage) as any[];
    while (reqMsg[0] !== "REQ") reqMsg = (await server.nextMessage) as any[];
    expect(reqMsg[0]).toBe("REQ");
    server.send(["CLOSED", reqMsg[1], "auth-required: need to authenticate"]);

    // This must fail RED against a sync() whose internal req() call passes no options — the caller's
    // handler would then be invoked only for the negentropy negotiation, never for the RECEIVE-direction
    // REQ. The internal req()'s auth phase times out (authTimeout: 30, nothing authenticates), which
    // propagates as a genuine error through sync() — waiting for it observes the handler invocation
    // without leaving a dangling timer behind.
    await spy.onError();

    expect(onAuthRequired).toHaveBeenCalledWith(
      expect.objectContaining({ request: { verb: "REQ", id: reqMsg[1], filters: [{ ids: [mockEvent.id] }] } }),
    );
  });
});

describe("message$", () => {
  it("should emit each relay message only once when sequential operations reuse the connection", async () => {
    // Keep the internal watcher alive between operations (the beforeEach sets keepAlive=0)
    relay.keepAlive = 30_000;

    const seen: any[] = [];
    relay.message$.subscribe((m) => seen.push(m));

    // First operation: publish an event
    const pub = relay.publish(mockEvent, { retries: false });
    await expect(server).toReceiveMessage(["EVENT", mockEvent]);
    server.send(["OK", mockEvent.id, true, ""]);
    await pub;

    // Second operation: a REQ that rejoins the connection within the keepAlive window
    subscribeSpyTo(relay.req([{ kinds: [1] }], { id: "sub1" }));
    await expect(server).toReceiveMessage(["REQ", "sub1", { kinds: [1] }]);
    server.send(["EOSE", "sub1"]);

    // Third operation: another publish stacking one more potential watcher
    const pub2 = relay.publish({ ...mockEvent, id: "second-id" }, { retries: false });
    await expect(server).toReceiveMessage(["EVENT", { ...mockEvent, id: "second-id" }]);
    server.send(["OK", "second-id", true, ""]);
    await pub2;

    // Each message should have been processed exactly once
    expect(seen.filter((m) => m[0] === "EOSE")).toHaveLength(1);
    expect(seen.filter((m) => m[0] === "OK" && m[1] === mockEvent.id)).toHaveLength(1);
    expect(seen.filter((m) => m[0] === "OK" && m[1] === "second-id")).toHaveLength(1);
  });
});

describe(":auth sub-namespace (14-04)", () => {
  // Every test runs inside withDebugCapture so the global logger enable-state and output sink
  // are restored even if an assertion throws — a test that passes alone but not in the full
  // file is the leaked-enable-state signature this convention prevents (RESEARCH Pitfall 4).

  it("D-13: an auth line is visible under the broad all-relays glob", async () => {
    const allRelaysGlob = "applesauce:Relay:*";

    await withDebugCapture(allRelaysGlob, async (lines) => {
      subscribeSpyTo(relay.req([{ kinds: [1] }], { id: "sub-broad" }));
      await server.connected;
      server.send(["AUTH", "challenge-broad-glob"]);
      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(lines().some((l) => l.includes("challenge-broad-glob"))).toBe(true);
    });
  });

  it("DEBUG-01: capture restores prior namespace patterns and sink after a rejected body", async () => {
    const originalPatterns = getLoggerNamespaces();
    const originalSink = getLoggerSink();
    const priorSink = vi.fn();

    enableLoggerNamespaces("preexisting:*");
    setLoggerSink(priorSink);

    try {
      await expect(
        withDebugCapture("applesauce:Relay:*", async () => {
          throw new Error("capture body failed");
        }),
      ).rejects.toThrow("capture body failed");

      expect(getLoggerNamespaces()).toBe("preexisting:*");
      expect(getLoggerSink()).toBe(priorSink);
    } finally {
      enableLoggerNamespaces(originalPatterns);
      setLoggerSink(originalSink);
    }
  });

  it("D-13: the per-relay glob no longer sweeps up that relay's auth lines (the cost of auth-first ordering)", async () => {
    const perRelayGlob = `${(relay as any).log.namespace as string}*`;

    await withDebugCapture(perRelayGlob, async (lines) => {
      subscribeSpyTo(relay.req([{ kinds: [1] }], { id: "sub-per-relay" }));
      await server.connected;
      server.send(["AUTH", "challenge-per-relay-glob"]);
      // Proves the capture is live rather than simply empty.
      (relay as any).log("ordinary non-auth relay line");
      await new Promise((resolve) => setTimeout(resolve, 10));

      const captured = lines();
      expect(captured.some((l) => l.includes("ordinary non-auth relay line"))).toBe(true);
      expect(captured.some((l) => l.includes("challenge-per-relay-glob"))).toBe(false);
    });
  });

  it("D-13: the auth line is still visible under the narrow auth glob, while an ordinary non-auth relay line in the same window is not", async () => {
    const authNamespace = (relay as any).authLog.namespace as string;

    await withDebugCapture(authNamespace, async (lines) => {
      subscribeSpyTo(relay.req([{ kinds: [1] }], { id: "sub-narrow" }));
      await server.connected;
      server.send(["AUTH", "challenge-narrow-glob"]);
      // An ordinary base-namespace line, emitted in the same capture window, to prove the narrow
      // auth glob filters it out rather than the base logger simply staying silent.
      (relay as any).log("ordinary non-auth relay line");
      await new Promise((resolve) => setTimeout(resolve, 10));

      const captured = lines();
      expect(captured.some((l) => l.includes("challenge-narrow-glob"))).toBe(true);
      expect(captured.some((l) => l.includes("ordinary non-auth relay line"))).toBe(false);
    });
  });

  it("D-04/D-06: the bucketed auth-required line is gone, replaced by a line describing the actual refused REQ", async () => {
    const authNamespace = (relay as any).authLog.namespace as string;

    await withDebugCapture(authNamespace, async (lines) => {
      subscribeSpyTo(relay.req([{ kinds: [1, 7] }], { id: "sub-refusal-line" }), { expectErrors: true });
      await expect(server).toReceiveMessage(["REQ", "sub-refusal-line", { kinds: [1, 7] }]);
      server.send(["CLOSED", "sub-refusal-line", "auth-required: need to authenticate"]);
      await new Promise((resolve) => setTimeout(resolve, 10));

      const captured = lines();
      // The old fixed bucketed text is gone.
      expect(captured.some((l) => l.includes("Auth required for REQ"))).toBe(false);
      // A line describing the actual refused REQ (its id prefix and its kinds) is present.
      expect(captured.some((l) => l.includes("sub-refu"))).toBe(true);
      expect(captured.some((l) => l.includes("kinds=[1,7]"))).toBe(true);
    });
  });

  it("D-12: resetState stays silent on a reconnect that had nothing to invalidate", async () => {
    const authNamespace = (relay as any).authLog.namespace as string;
    relay.reconnectTimer = () => timer(0);

    await withDebugCapture(authNamespace, async (lines) => {
      const spy = subscribeSpyTo(relay.req([{ kinds: [1] }], { id: "sub-silent-reset" }), { expectErrors: true });
      await server.connected;

      // Never authenticated — disconnect and let the relay reconnect.
      server.close({ wasClean: false, code: 1006, reason: "relay crashed" });
      await server.closed;
      await expect(server.connected).resolves.toBeDefined();
      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(lines().some((l) => l.toLowerCase().includes("invalidat"))).toBe(false);

      // Cleanup mirrors the file's existing reconnect-test convention (e.g. "should reconnect
      // when the websocket errors and reconnect is enabled") — prevents a dangling reconnected
      // subscription from bleeding into a later test.
      spy.unsubscribe();
      await server.closed;
    });
  });

  it("D-12: resetState names the invalidated auth state when a reconnect had something to invalidate", async () => {
    const authNamespace = (relay as any).authLog.namespace as string;
    const pubkey = "3bf0c63fcb93463407af97a5e5ee64fa883d107ef9e558472c4eb9aaaefa459d";
    // No auto-reconnect here (reconnectTimer left at its default, un-overridden pace) — the close$
    // handler's own resetState() call is the only one that can fire within the assertion window.
    const spy = subscribeSpyTo(relay.req([{ kinds: [1] }], { id: "sub-loud-reset" }), { expectErrors: true });
    await server.connected;

    // One authenticated pubkey and a held challenge, set directly on the public subjects the
    // real NIP-42 flow would otherwise populate.
    relay.authentications$.next({ [pubkey]: { event: mockEvent as any, response: { ok: true, from: "wss://test" } } });
    relay.challenge$.next("held-challenge-value");

    await withDebugCapture(authNamespace, async (lines) => {
      server.close({ wasClean: false, code: 1006, reason: "relay crashed" });
      await server.closed;
      await new Promise((resolve) => setTimeout(resolve, 10));

      const invalidationLines = lines().filter((l) => l.toLowerCase().includes("invalidat"));
      expect(invalidationLines).toHaveLength(1);
      expect(invalidationLines[0]).toContain("1");
      expect(invalidationLines[0].toLowerCase()).toContain("challenge");
    });

    // Cleanup mirrors the file's existing reconnect-test convention — prevents the armed reconnect
    // timer from bleeding a stray connection attempt into a later test.
    spy.unsubscribe();
  });

  it("WR-02: a queued-but-never-answered AUTH attempt is not an authenticated pubkey, so resetState stays silent even with a held challenge", async () => {
    const authNamespace = (relay as any).authLog.namespace as string;
    const neverAuthedPubkey = "never00000000000000000000000000000000000000000000000000000000";

    const spy = subscribeSpyTo(relay.req([{ kinds: [1] }], { id: "sub-wr02-reset" }), { expectErrors: true });
    await server.connected;

    // response: null is what auth() writes when an AUTH is queued -- a miscount would report 1 and log.
    relay.authentications$.next({ [neverAuthedPubkey]: { event: mockEvent as any, response: null } });
    relay.challenge$.next("wr02-held-challenge");

    await withDebugCapture(authNamespace, async (lines) => {
      server.close({ wasClean: false, code: 1006, reason: "relay crashed" });
      await server.closed;
      await new Promise((resolve) => setTimeout(resolve, 10));

      const invalidationLines = lines().filter((l) => l.toLowerCase().includes("invalidat"));
      expect(invalidationLines).toHaveLength(0);
    });

    spy.unsubscribe();
  });

  it("WR-01: event()'s auth-required refusal is logged on every refusal, not just the first on a connection", async () => {
    const authNamespace = (relay as any).authLog.namespace as string;

    await withDebugCapture(authNamespace, async (lines) => {
      // Deliberately no wait between the first response and the second event() call -- mirrors
      // RAUTH-02's convention: this fixture's keepAlive=0 would otherwise drop the connection within a
      // few ms of nothing being subscribed, and firstSub staying subscribed (authTimeout: false parks
      // it pending, RAUTH-04) is what keeps the connection alive across both refusals.
      const firstSub = relay.event(mockEvent, "EVENT").subscribe({ error: () => undefined });
      await expect(server).toReceiveMessage(["EVENT", mockEvent]);
      server.send(["OK", mockEvent.id, false, "auth-required: need to authenticate"]);

      const secondEvent = { ...mockEvent, id: "wr01-second-event-id" };
      const secondSub = relay.event(secondEvent, "EVENT").subscribe({ error: () => undefined });
      await expect(server).toReceiveMessage(["EVENT", secondEvent]);
      server.send(["OK", secondEvent.id, false, "auth-required: need to authenticate"]);

      await new Promise((resolve) => setTimeout(resolve, 10));

      // The old `!this.receivedAuthRequiredForEvent.value` guard made this fire only for the first
      // EVENT refused on a connection -- publishing two events to an auth-gated relay would then only
      // produce one "Relay refused EVENT" line, and an operator couldn't tell which event it belonged to.
      const refusalLines = lines().filter(
        (l) => l.includes("Relay refused EVENT") && l.includes("authentication required"),
      );
      expect(refusalLines).toHaveLength(2);
      expect(refusalLines.some((l) => l.includes(mockEvent.id.slice(0, 8)))).toBe(true);
      expect(refusalLines.some((l) => l.includes(secondEvent.id.slice(0, 8)))).toBe(true);

      firstSub.unsubscribe();
      secondSub.unsubscribe();
    });
  });

  it("WR-03: the AUTH-sent line reflects a write that actually reached the socket, not one merely queued behind a not-ready gate", async () => {
    const authNamespace = (relay as any).authLog.namespace as string;
    const user = new FakeUser();
    // A high keepAlive means the socket doesn't get torn down by watchers' resetOnRefCountZero when
    // watchTower briefly stops being subscribed (switchMap(ready => ready ? watchers : NEVER)) while
    // _ready$ is forced false below -- an active req() subscription's own direct socket subscription
    // (independent of watchTower) is what actually keeps the connection open regardless, but this
    // removes any doubt.
    relay.keepAlive = 10_000;

    // Keeps the connection open (server.connected only resolves once something subscribes) and gives
    // this test a live REQ/CLOSED/EVENT path unrelated to the AUTH send being tested. Consume its own
    // REQ frame so it isn't mistaken for the AUTH frame below.
    const spy = subscribeSpyTo(relay.req([{ kinds: [1] }], { id: "sub-wr03" }), { expectErrors: true });
    await expect(server).toReceiveMessage(["REQ", "sub-wr03", { kinds: [1] }]);

    await withDebugCapture(authNamespace, async (lines) => {
      // Force the not-ready gate directly -- isolates the exact WR-03 mechanism (event()'s actual
      // socket write deferred behind waitForReady) from resetState()/reconnect timing, which would
      // also clear the challenge (auth(), unlike authenticate(), does not require one anyway).
      (relay as any)._ready$.next(false);

      const authEvent = { ...mockEvent, pubkey: user.pubkey, id: "wr03-auth-event-id" };
      const authPromise = relay.auth(authEvent as any);

      // Nothing has reached the socket yet, so the line must not have fired either. Before the fix,
      // auth() logged this line eagerly, before event() or waitForReady ever ran.
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(lines().some((l) => l.includes("Sending AUTH event for pubkey"))).toBe(false);
      expect(server.messages.some((m: any) => Array.isArray(m) && m[0] === "AUTH")).toBe(false);

      // Release the gate -- the actual write can now happen.
      (relay as any)._ready$.next(true);

      const authMsg = (await server.nextMessage) as [string, NostrEvent];
      expect(authMsg[0]).toBe("AUTH");
      server.send(["OK", authMsg[1].id, true, ""]);
      await authPromise;

      expect(lines().some((l) => l.includes("Sending AUTH event for pubkey") && l.includes(user.pubkey))).toBe(true);
    });

    spy.unsubscribe();
  });
});

const document: RelayInformation = { name: "Example Relay" };

describe("fetchInformationDocument", () => {
  beforeEach(() => vi.mocked(Relay.fetchInformationDocument).mockRestore());

  it("fetches NIP-11 JSON over HTTP with a ten-second timeout", async () => {
    const fetch = vi.fn().mockResolvedValue({ json: async () => document });
    vi.stubGlobal("fetch", fetch);

    expect(await Relay.fetchInformationDocument("wss://relay.example.com")).toEqual(document);
    expect(fetch).toHaveBeenCalledWith(
      "https://relay.example.com/",
      expect.objectContaining({ headers: { Accept: "application/nostr+json" }, signal: expect.any(AbortSignal) }),
    );
  });

  it("returns null when fetching fails", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    expect(await Relay.fetchInformationDocument("wss://relay.example.com")).toBeNull();
  });
});

describe("NIP-11 information cache", () => {
  it("uses the default 24-hour TTL and shares documents between pools", async () => {
    const cache = new Keyv<RelayInformation>();
    const set = vi.spyOn(cache, "set");
    const fetch = vi.spyOn(Relay, "fetchInformationDocument").mockResolvedValue(document);
    const first = new RelayPool({ informationCache: cache });
    const second = new RelayPool({ informationCache: cache });

    expect(await first.relay("wss://relay.example.com").getInformation()).toEqual(document);
    expect(await second.relay("wss://relay.example.com/").getInformation()).toEqual(document);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(set).toHaveBeenCalledWith("wss://relay.example.com/", document, DEFAULT_INFORMATION_CACHE_MS);
  });

  it("refetches after the configured TTL expires", async () => {
    let now = 1_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const cache = new Keyv<RelayInformation>();
    const fetch = vi.spyOn(Relay, "fetchInformationDocument").mockResolvedValue(document);
    const options = { informationCache: cache, informationCacheMs: 100 };

    await new RelayPool(options).relay("wss://relay.example.com").getInformation();
    now += 101;
    await new RelayPool(options).relay("wss://relay.example.com").getInformation();

    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("does not cache failed fetches", async () => {
    const cache = new Keyv<RelayInformation>();
    const fetch = vi.spyOn(Relay, "fetchInformationDocument").mockResolvedValueOnce(null).mockResolvedValue(document);
    const options = { informationCache: cache };

    expect(await new RelayPool(options).relay("wss://relay.example.com").getInformation()).toBeNull();
    expect(await new RelayPool(options).relay("wss://relay.example.com").getInformation()).toEqual(document);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("fetches when cache reads or writes fail", async () => {
    const cache = {
      get: vi.fn().mockRejectedValue(new Error("read failed")),
      set: vi.fn().mockRejectedValue(new Error("write failed")),
    };
    vi.spyOn(Relay, "fetchInformationDocument").mockResolvedValue(document);

    expect(await new Relay("wss://relay.example.com", { informationCache: cache }).getInformation()).toEqual(document);
    expect(cache.set).toHaveBeenCalledWith("wss://relay.example.com/", document, DEFAULT_INFORMATION_CACHE_MS);
  });
});

describe("NIP-91 AND tag filters", () => {
  const user = new FakeUser();

  it("preserves the existing OR constraint on a limited REQ", async () => {
    subscribeSpyTo(relay.req({ limit: 1, "&t": ["meme", "cat"], "#t": ["black"] }, { id: "sub1" }));

    await expect(server).toReceiveMessage(["REQ", "sub1", { limit: 1, "&t": ["meme", "cat"], "#t": ["black"] }]);
  });

  it("should not change filters without AND tags", async () => {
    subscribeSpyTo(relay.req({ kinds: [1], "#t": ["meme"] }, { id: "sub1" }));

    await expect(server).toReceiveMessage(["REQ", "sub1", { kinds: [1], "#t": ["meme"] }]);
  });

  it("should drop events that do not match the AND tags", async () => {
    const both = user.note("both", {
      tags: [
        ["t", "meme"],
        ["t", "cat"],
      ],
    });
    const one = user.note("one", { tags: [["t", "meme"]] });

    const spy = subscribeSpyTo(relay.req({ kinds: [1], "&t": ["meme", "cat"] }, { id: "sub1" }));
    await server.connected;
    await expect(server).toReceiveMessage(["REQ", "sub1", { kinds: [1], "&t": ["meme", "cat"], "#t": ["meme"] }]);

    // A relay without NIP-91 returns every event matching the OR tags
    server.send(["EVENT", "sub1", one]);
    server.send(["EVENT", "sub1", both]);
    server.send(["EOSE", "sub1"]);

    const ids = spy.getValues().flatMap((message) => (message.type === "EVENT" ? [message.event.id] : []));
    expect(ids).toEqual([both.id]);
    expect(spy.getValues().some((message) => message.type === "EOSE")).toBe(true);
  });

  it("should keep events matching another filter without AND tags", async () => {
    const one = user.note("one", { tags: [["t", "meme"]] });
    const article = user.event({ kind: 30023, tags: [["t", "meme"]] });

    const spy = subscribeSpyTo(relay.req([{ kinds: [1] }, { kinds: [30023], "&t": ["meme", "cat"] }], { id: "sub1" }));
    await server.connected;
    await expect(server).toReceiveMessage([
      "REQ",
      "sub1",
      { kinds: [1] },
      { kinds: [30023], "&t": ["meme", "cat"], "#t": ["meme"] },
    ]);

    server.send(["EVENT", "sub1", one]);
    server.send(["EVENT", "sub1", article]);
    server.send(["EOSE", "sub1"]);

    // The note matches the plain filter, the article only matches the AND filter's OR superset
    const ids = spy.getValues().flatMap((message) => (message.type === "EVENT" ? [message.event.id] : []));
    expect(ids).toEqual([one.id]);
  });

  it("keeps search results separate until all branches reach EOSE", async () => {
    const spy = subscribeSpyTo(relay.req([{ search: "bitcoin" }, { "&t": ["a", "b"] }], { id: "mixed" }));
    await server.connected;
    const [, searchId, search] = (await server.nextMessage) as any[];
    const [, tagId, tags] = (await server.nextMessage) as any[];
    expect(search).toEqual({ search: "bitcoin" });
    expect(tags).toEqual({ "&t": ["a", "b"], "#t": ["a"] });

    const partial = user.note("bitcoin", { tags: [["t", "a"]] });
    const both = user.note("bitcoin", {
      tags: [
        ["t", "a"],
        ["t", "b"],
      ],
    });
    server.send(["EVENT", tagId, partial]);
    server.send(["EOSE", tagId]);
    expect(spy.getValues().map((m) => m.type)).toEqual(["OPEN"]);

    server.send(["EVENT", searchId, partial]);
    server.send(["EVENT", searchId, both]);
    server.send(["EVENT", tagId, both]);
    server.send(["EOSE", searchId]);
    expect(spy.getValues().map((m) => m.type)).toEqual(["OPEN", "EVENT", "EVENT", "EOSE"]);
    expect(spy.getValues().every((m) => m.id === "mixed")).toBe(true);
    spy.unsubscribe();
    expect(await server.nextMessage).toEqual(["CLOSE", searchId]);
    expect(await server.nextMessage).toEqual(["CLOSE", tagId]);
  });

  it("should send AND tag values as OR tag values in NEG-OPEN", async () => {
    const spy = subscribeSpyTo(relay.negentropy([], { "&t": ["meme"] }), { expectErrors: true });
    await server.connected;

    const open = (await server.nextMessage) as any[];
    expect(open[0]).toBe("NEG-OPEN");
    expect(open[2]).toEqual({ "&t": ["meme"], "#t": ["meme"] });

    server.send(["NEG-ERR", open[1], "test done"]);
    await spy.onError();
  });

  it("should not send AND tags when requesting sync events by id", async () => {
    vi.spyOn(relay, "negentropy").mockReturnValue(of({ have: [], need: [mockEvent.id] }));
    const req = vi.spyOn(relay, "req").mockReturnValue(of({ type: "EOSE" as const, from: relay.url, id: "sync" }));

    const spy = subscribeSpyTo(
      relay.sync([], { kinds: [1], "&t": ["meme"] }, SyncDirection.RECEIVE, { receiveFilter: true }),
    );
    await spy.onComplete();

    expect(req.mock.calls[0][0]).toEqual({ kinds: [1], ids: [mockEvent.id] });
  });

  it("should send AND tag values as OR tag values in COUNT", async () => {
    subscribeSpyTo(relay.count({ "&t": ["meme"] }, "count1"), { expectErrors: true });

    await expect(server).toReceiveMessage(["COUNT", "count1", { "&t": ["meme"], "#t": ["meme"] }]);
  });
});
