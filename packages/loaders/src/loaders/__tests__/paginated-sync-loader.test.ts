import type { Filter } from "applesauce-core/helpers/filter";
import { lastValueFrom, NEVER, of, Subject, throwError, toArray } from "rxjs";
import { describe, expect, it, vi } from "vitest";
import { FakeUser } from "../../__tests__/fake-user.js";
import { paginatedSyncLoader$ } from "../paginated-sync-loader.js";

const user = new FakeUser();
const relay = "wss://pagination.test/";
const filter: Filter = { kinds: [1] };

describe("paginatedSyncLoader$", () => {
  it("is lazy and starts fresh for each subscription", async () => {
    const note = user.note("singleton", { created_at: 100 });
    const request = vi.fn(() => of(note));
    const events$ = paginatedSyncLoader$(request, relay, filter).pipe(toArray());

    expect(request).not.toHaveBeenCalled();
    expect(await lastValueFrom(events$)).toEqual([note]);
    expect(await lastValueFrom(events$)).toEqual([note]);
    expect(request).toHaveBeenCalledTimes(6);
  });

  it("recovers split seconds while suppressing inclusive overlap", async () => {
    const notes = [110, 110, 100, 100, 90].map((created_at, index) => user.note(String(index), { created_at }));
    const request = vi
      .fn()
      .mockReturnValueOnce(of(...notes.slice(0, 3)))
      .mockReturnValueOnce(of(...notes.slice(2)))
      .mockReturnValueOnce(of(notes[4]))
      .mockReturnValue(of());
    const incomplete = vi.fn();
    const received = await lastValueFrom(
      paginatedSyncLoader$(request, relay, filter, { limit: 3, onIncomplete: incomplete }).pipe(toArray()),
    );

    expect(received).toEqual(notes);
    expect(incomplete).not.toHaveBeenCalled();
    expect(request.mock.calls[1][1][0].until).toBe(100);
  });

  it("detects the original 65-event saturated second and continues older history", async () => {
    const notes = Array.from({ length: 65 }, (_, index) => user.note(String(index), { created_at: 100 }));
    const older = user.note("older", { created_at: 90 });
    const request = vi.fn((_relay: string, [block]: Filter[]) =>
      of(
        ...[...notes, older]
          .filter((event) => block.until === undefined || event.created_at <= block.until)
          .slice(0, 64),
      ),
    );
    const incomplete = vi.fn();
    const received = await lastValueFrom(
      paginatedSyncLoader$(request, relay, filter, { limit: 64, onIncomplete: incomplete }).pipe(toArray()),
    );

    expect(received).toEqual([...notes.slice(0, 64), older]);
    expect(incomplete).toHaveBeenCalledExactlyOnceWith(100);
    expect(request).toHaveBeenCalledTimes(5);
  });

  it("counts duplicate frames toward a full response", async () => {
    const note = user.note("duplicate", { created_at: 100 });
    const request = vi
      .fn()
      .mockReturnValueOnce(of(note, note))
      .mockReturnValueOnce(of(note, note))
      .mockReturnValueOnce(of());
    const incomplete = vi.fn();
    const received = await lastValueFrom(
      paginatedSyncLoader$(request, relay, filter, { limit: 2, onIncomplete: incomplete }).pipe(toArray()),
    );

    expect(received).toEqual([note]);
    expect(incomplete).toHaveBeenCalledExactlyOnceWith(100);
  });

  it("completes an empty read and forwards request failures", async () => {
    expect(await lastValueFrom(paginatedSyncLoader$(() => of(), relay, filter).pipe(toArray()))).toEqual([]);
    const error = new Error("request failed");
    await expect(lastValueFrom(paginatedSyncLoader$(() => throwError(() => error), relay, filter))).rejects.toBe(error);
  });

  it("clamps requested pages using maxLimit from options", async () => {
    const note = user.note("short", { created_at: 100 });
    const request = vi.fn(() => of(note));
    const received = await lastValueFrom(
      paginatedSyncLoader$(request, relay, filter, { limit: 100, maxLimit: 2 }).pipe(toArray()),
    );

    expect(received).toEqual([note]);
    expect(request).toHaveBeenNthCalledWith(
      1,
      relay,
      [{ ...filter, limit: 2 }],
      expect.objectContaining({ onAuthRequired: expect.any(Function) }),
    );
  });

  it.each([undefined, 100])("scans the entire date range despite a silent cap (advertised: %s)", async (maxLimit) => {
    const notes = [120, 110, 100, 90, 80, 70].map((created_at) => user.note(String(created_at), { created_at }));
    const request = vi.fn((_relay: string, [block]: Filter[]) =>
      of(...notes.filter((event) => event.created_at <= block.until! && event.created_at >= block.since!).slice(0, 2)),
    );
    const received = await lastValueFrom(
      paginatedSyncLoader$(request, relay, { ...filter, since: 80, until: 110 }, { maxLimit }).pipe(toArray()),
    );

    expect(received).toEqual(notes.slice(1, 5));
    expect(request.mock.calls.map(([, [block]]) => block.until)).toEqual([110, 100, 90, 80]);
    expect(request.mock.calls.every(([, [block]]) => block.since === 80)).toBe(true);
  });

  it("continues when the relay lowers its cap between pages", async () => {
    const notes = [110, 100, 90, 80, 70].map((created_at) => user.note(String(created_at), { created_at }));
    const request = vi.fn((_relay: string, [block]: Filter[]) => {
      const cap = block.until === undefined ? 3 : 1;
      return of(...notes.filter((event) => block.until === undefined || event.created_at <= block.until).slice(0, cap));
    });
    const received = await lastValueFrom(paginatedSyncLoader$(request, relay, filter).pipe(toArray()));

    expect(received).toEqual(notes);
    expect(request.mock.calls.map(([, [block]]) => block.until)).toEqual([undefined, 90, 89, 80, 79, 70, 69]);
  });

  it("times out and tears down a stalled page without an orchestrator", async () => {
    vi.useFakeTimers();
    try {
      const page = new Subject<never>();
      const failed = vi.fn();
      paginatedSyncLoader$(() => page, relay, filter, { timeout: 100 }).subscribe({ error: failed });
      await vi.advanceTimersByTimeAsync(100);

      expect(failed).toHaveBeenCalledOnce();
      expect(page.observed).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels an active page without issuing the next request", () => {
    const page = new Subject<never>();
    const request = vi.fn().mockReturnValueOnce(page).mockReturnValue(NEVER);
    const subscription = paginatedSyncLoader$(request, relay, filter).subscribe();
    expect(page.observed).toBe(true);
    subscription.unsubscribe();
    expect(page.observed).toBe(false);
    page.complete();
    expect(request).toHaveBeenCalledTimes(1);
  });
});
