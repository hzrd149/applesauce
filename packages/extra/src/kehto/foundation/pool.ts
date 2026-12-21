import type { RelayPoolLike } from "@kehto/shell";
import type { Filter, NostrEvent } from "applesauce-core/helpers";
import { concatMap, filter, firstValueFrom, fromEvent, NEVER, Observable, of, takeUntil } from "rxjs";
import type { EventStore } from "applesauce-core";
import { mapEventsToStore } from "applesauce-core/observable";
import type { RelayPool } from "applesauce-relay";

/** Store and transport dependencies for napplet relay traffic */
export interface KehtoPoolContext {
  /** The shared event store */
  eventStore: EventStore;
  /** The relay pool for network traffic */
  pool: RelayPool;
  /** The wait for relay responses in milliseconds (default 4000) */
  timeout?: number;
}

/**
 * Streams shared-store matches and emits "EOSE" when relay requests settle or time out
 * @note EOSE can follow failed requests and does not end the live stream
 */
export function subscribeThroughStore(
  context: KehtoPoolContext,
  relays: string[],
  filters: Filter[],
): Observable<NostrEvent | "EOSE"> {
  const { pool, eventStore } = context;

  return new Observable<NostrEvent | "EOSE">((subscriber) => {
    let hasEmittedEose = false;
    const emitEose = () => {
      if (hasEmittedEose) return;
      hasEmittedEose = true;
      subscriber.next("EOSE");
    };

    // The store emits what it already has and every new match, including events other napplets loaded
    const storeSubscription = eventStore.filters(filters).subscribe((event) => subscriber.next(event));

    const settled = new Set<string>();
    const timer = setTimeout(emitEose, relays.length ? (context.timeout ?? 4000) : 0);
    // Raw req() exposes per-relay EOSE, which RelayPool.subscription() hides
    const relaySubscription = pool.req(relays, filters).subscribe({
      next: (message) => {
        if (message.type === "EVENT") {
          eventStore.add(message.event, message.from);
        } else if (message.type !== "OPEN") {
          settled.add(message.from);
          if (settled.size >= relays.length) emitEose();
        }
      },
      error: () => emitEose(),
    });

    return () => {
      clearTimeout(timer);
      storeSubscription.unsubscribe();
      relaySubscription.unsubscribe();
    };
  });
}

/** Options for {@link queryThroughStore} */
export interface QueryThroughStoreOptions {
  /** The maximum number of events returned (default 500) */
  limit?: number;
  /** The wait for relays to send their stored events in milliseconds, overriding the context timeout */
  timeout?: number;
  /** The signal that stops waiting for relays */
  signal?: AbortSignal;
}

/**
 * Loads filters from relays into the store, then returns the newest matches from the store
 * @throws if the signal aborts before relays answer
 */
export async function queryThroughStore(
  context: KehtoPoolContext,
  relays: string[],
  filters: Filter[],
  { limit = 500, timeout = context.timeout, signal }: QueryThroughStoreOptions = {},
) {
  signal?.throwIfAborted();
  const eose$ = subscribeThroughStore({ ...context, timeout }, relays, filters).pipe(
    filter((item) => item === "EOSE"),
    takeUntil(signal ? fromEvent(signal, "abort") : NEVER),
  );
  await firstValueFrom(eose$, { defaultValue: undefined });
  signal?.throwIfAborted();

  const events = [...context.eventStore.getByFilters(filters)];
  return events.sort((a, b) => b.created_at - a.created_at).slice(0, limit);
}

/**
 * Publishes an event to relays through the store
 * @throws if publishing fails or no relay accepts the event
 */
export async function publishThroughStore(context: KehtoPoolContext, relays: string[], event: NostrEvent) {
  context.eventStore.add(event);
  const results = await context.pool.publish(relays, event);

  if (!results.some((result) => result.ok)) {
    throw new Error(results[0]?.message ?? "No relay accepted the event");
  }

  return results;
}

/** Creates a store-backed kehto {@link RelayPoolLike} so every napplet shares the event store and relay connections */
export function createKehtoRelayPool(
  context: KehtoPoolContext,
  decrypt: (event: NostrEvent) => Observable<NostrEvent> = (event) => of(event),
): RelayPoolLike {
  return {
    // Serialize delivery so EOSE follows every event received before it.
    subscription: (relays, filters: Filter[]) =>
      subscribeThroughStore(context, relays, filters).pipe(
        concatMap((item) => (item === "EOSE" ? of(item) : decrypt(item))),
      ),
    // Adding to the store applies the app's configured verifier and dedupes, so napplets only see verified store instances.
    request: (relays, filters: Filter[]) =>
      context.pool.request(relays, filters).pipe(
        mapEventsToStore(context.eventStore),
        concatMap((event) => decrypt(event)),
      ),
    publish: async (relays, event: NostrEvent) => {
      await publishThroughStore(context, relays, event);
    },
  };
}
