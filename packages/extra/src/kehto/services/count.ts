import type { EventStore } from "applesauce-core";
import type { RelayPool } from "applesauce-relay";
import type { Observable } from "rxjs";
import type { CountServiceOptions } from "@kehto/services";
import type { Filter } from "applesauce-core/helpers";
import {
  combineLatest,
  defaultIfEmpty,
  defer,
  firstValueFrom,
  fromEvent,
  lastValueFrom,
  map,
  merge,
  NEVER,
  of,
  switchMap,
  take,
  takeUntil,
  timeout,
  timer,
} from "rxjs";
import { relaySelection$, selectReadRelays } from "../foundation/relays.js";
import type { KehtoRelaySelectionOptions } from "../types.js";
import { configured$, errorMessage } from "../helpers.js";

/** Options for {@link createCountOptions} */
export interface KehtoCountOptions {
  /** The shared event store with host loaders configured */
  eventStore: EventStore;
  /** The relay pool used for napplet traffic */
  pool: RelayPool;
  /** The active public key used for server or relay discovery */
  pubkey?: string | Observable<string | undefined>;
  /** The total request budget including settings and relay responses in milliseconds (default 4000) */
  timeout?: number;
  /** The relays used when user relay lists are unavailable */
  fallbackRelays?: string[] | Observable<string[]>;
  /** The limits for selecting authors' outbox relays */
  relaySelection?: KehtoRelaySelectionOptions;
}

/** Creates {@link CountServiceOptions} that plan and send NIP-45 COUNT requests through the relay pool */
export function createCountOptions(config: KehtoCountOptions): CountServiceOptions {
  const requestTimeout = config.timeout ?? 4000;

  /** Selects the authors' outboxes, or the user's inboxes and fallback relays, for the filters */
  function relaysFor$(filters: Filter[]) {
    return combineLatest([
      configured$(config.pubkey, undefined),
      configured$(config.fallbackRelays, []),
      relaySelection$(config.pool, config.relaySelection),
    ]).pipe(
      take(1),
      map(([pubkey, fallbackRelays, selection]) =>
        selectReadRelays(config.eventStore, filters, pubkey, fallbackRelays, selection),
      ),
    );
  }

  return {
    planCount: async ({ filters }) => ({
      relays: await firstValueFrom(relaysFor$(filters as Filter[]).pipe(timeout({ first: requestTimeout }))),
    }),
    count: async ({ filters, relays: plannedRelays, signal }) => {
      try {
        if (!filters.length || filters.some((filter) => Object.keys(filter).length === 0))
          return { ok: false, error: "empty filters are too broad to count" };

        if (!Number.isFinite(requestTimeout) || requestTimeout <= 0 || requestTimeout > 2_147_483_647)
          return { ok: false, error: "count timeout must be positive and at most 2147483647 ms" };

        // Kehto passes the planned relays, which a permission-enabled runtime has approved
        const relays$ = plannedRelays ? of([...plannedRelays]) : relaysFor$(filters as Filter[]);
        const aborted$ = signal ? fromEvent(signal as AbortSignal, "abort") : NEVER;
        const outcomes = await lastValueFrom(
          relays$.pipe(
            switchMap((relays) => defer(() => config.pool.count(relays, filters as Filter[]))),
            // Complete with the latest partial snapshot even when settings or another relay never settle.
            takeUntil(merge(timer(requestTimeout), aborted$)),
            defaultIfEmpty(undefined),
          ),
        );
        if (signal?.aborted) return { ok: false, error: "policy-denied" };

        // Report the largest count, since each relay only sees the events it stores
        let largestCount: { relay: string; count: number; approximate?: boolean } | undefined;
        for (const [relay, outcome] of Object.entries(outcomes ?? {})) {
          if (
            outcome.ok &&
            Number.isSafeInteger(outcome.value.count) &&
            outcome.value.count >= 0 &&
            (outcome.value.approximate === undefined || typeof outcome.value.approximate === "boolean") &&
            (!largestCount || outcome.value.count > largestCount.count)
          ) {
            largestCount = { relay, count: outcome.value.count, approximate: outcome.value.approximate };
          }
        }

        if (!largestCount) return { ok: false, error: "no relay answered the count" };

        return {
          ok: true,
          count: largestCount.count,
          approximate: largestCount.approximate ?? false,
          relays: [largestCount.relay],
        };
      } catch (err) {
        return { ok: false, error: errorMessage(err, "count failed") };
      }
    },
    // Empty filters ask every relay to count everything
    isFilterSupported: (filter) => Object.keys(filter).length > 0 || "empty filters are too broad to count",
  };
}
