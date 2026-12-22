import { Subject } from "rxjs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { distinctTimeout } from "../distinct-timeout.js";

describe("distinctTimeout", () => {
  afterEach(() => vi.useRealTimers());

  it("allows each key again when its own timeout expires", () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const source = new Subject<string>();
    const received: string[] = [];
    source.pipe(distinctTimeout((value) => value, 10)).subscribe((value) => received.push(value));

    source.next("a");
    vi.advanceTimersByTime(5);
    source.next("b");
    vi.advanceTimersByTime(4);
    source.next("a");
    expect(received).toEqual(["a", "b"]);

    vi.advanceTimersByTime(1);
    source.next("a");
    source.next("b");
    expect(received).toEqual(["a", "b", "a"]);

    vi.advanceTimersByTime(5);
    source.next("a");
    source.next("b");
    source.complete();
    expect(received).toEqual(["a", "b", "a", "b"]);
  });
});
