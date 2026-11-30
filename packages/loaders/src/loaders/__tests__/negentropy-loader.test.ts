import { lastValueFrom, of, Subject, throwError, toArray } from "rxjs";
import { describe, expect, it, vi } from "vitest";
import { FakeUser } from "../../__tests__/fake-user.js";
import { negentropyLoader$ } from "../negentropy-loader.js";
import type { SyncAuthContext, SyncResult } from "../sync-loader.js";

const relay = "wss://negentropy.test/";
const filter = { kinds: [1] };
const note = new FakeUser().note("sync");

describe("negentropyLoader$", () => {
  it("lazily starts a new sync per subscription with the relay batch limit and auth options", async () => {
    const sync = vi.fn(() => of<SyncResult>({ type: "received", from: relay, event: note }));
    const options = { waitForAuth: false };
    const events$ = negentropyLoader$(sync, relay, filter, { methodOptions: options, maxLimit: 10 }).pipe(toArray());

    expect(sync).not.toHaveBeenCalled();
    expect(await lastValueFrom(events$)).toEqual([note]);
    expect(await lastValueFrom(events$)).toEqual([note]);
    expect(sync).toHaveBeenCalledTimes(2);
    expect(sync).toHaveBeenCalledWith(relay, filter, {
      waitForAuth: false,
      batchSize: 10,
      onAuthRequired: expect.any(Function),
    });
    expect(options).toEqual({ waitForAuth: false });
  });

  it("monitors all activity but only emits received events", async () => {
    vi.useFakeTimers();
    try {
      const messages = new Subject<SyncResult>();
      const received = vi.fn();
      const failed = vi.fn();
      const subscription = negentropyLoader$(() => messages, relay, filter, { timeout: 100 }).subscribe({
        next: received,
        error: failed,
      });
      await vi.advanceTimersByTimeAsync(90);
      messages.next({ type: "sent", from: relay, event: note, response: {} });
      await vi.advanceTimersByTimeAsync(90);
      expect(failed).not.toHaveBeenCalled();
      expect(received).not.toHaveBeenCalled();
      messages.next({ type: "received", from: relay, event: note });
      expect(received).toHaveBeenCalledExactlyOnceWith(note);
      await vi.advanceTimersByTimeAsync(100);
      expect(failed).toHaveBeenCalledOnce();
      expect(messages.observed).toBe(false);
      subscription.unsubscribe();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("completes empty reconciliation and forwards failures for orchestration to handle", async () => {
    expect(await lastValueFrom(negentropyLoader$(() => of(), relay, filter).pipe(toArray()))).toEqual([]);
    const error = new Error("sync failed");
    await expect(lastValueFrom(negentropyLoader$(() => throwError(() => error), relay, filter))).rejects.toBe(error);
  });

  it("tears down synchronization when cancelled", () => {
    const messages = new Subject<SyncResult>();
    const subscription = negentropyLoader$(() => messages, relay, filter).subscribe();
    expect(messages.observed).toBe(true);
    subscription.unsubscribe();
    expect(messages.observed).toBe(false);
  });

  it("suspends standalone progress during auth and cleans up a late handler settlement", async () => {
    vi.useFakeTimers();
    try {
      let finishAuth!: () => void;
      const pendingAuth = new Promise<void>((resolve) => {
        finishAuth = resolve;
      });
      const handler = vi.fn(() => pendingAuth);
      const messages = new Subject<SyncResult>();
      const failed = vi.fn();
      const context: SyncAuthContext = {
        relay: { url: relay, authenticate: vi.fn(), auth: vi.fn() },
        url: relay,
        challenge: null,
        requirement: true,
        missingPubkeys: null,
        reason: "auth-required",
      };
      const subscription = negentropyLoader$(
        (_relay, _filter, options) => {
          options!.onAuthRequired!(context);
          return messages;
        },
        relay,
        filter,
        { timeout: 100, methodOptions: { onAuthRequired: handler } },
      ).subscribe({ error: failed });

      await vi.advanceTimersByTimeAsync(200);
      expect(failed).not.toHaveBeenCalled();
      expect(handler).toHaveBeenCalledExactlyOnceWith(context);

      subscription.unsubscribe();
      finishAuth();
      await Promise.resolve();
      expect(messages.observed).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
