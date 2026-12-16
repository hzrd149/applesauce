import { logger as baseLogger, type Debugger } from "applesauce-core";
import { EventTemplate, NostrEvent } from "applesauce-core/helpers/event";
import { Filter } from "applesauce-core/helpers/filter";
import { addSeenRelay } from "applesauce-core/helpers/relays";
import { mapEventsToStore } from "applesauce-core/observable";
import { nanoid } from "nanoid";
import { createSyncExecution, type SyncExecution } from "../helpers/internal/sync-execution.js";
import {
  type RelayListChange,
  shareSyncRun,
  SyncRunStatus,
  type SyncRunMessage,
} from "../helpers/internal/sync-run.js";
import { negentropyLoader$ } from "./negentropy-loader.js";
import { paginatedSyncLoader$ } from "./paginated-sync-loader.js";
import {
  asapScheduler,
  catchError,
  concat,
  concatMap,
  connect,
  defaultIfEmpty,
  defer,
  EMPTY,
  filter as rxFilter,
  finalize,
  forkJoin,
  from,
  identity,
  isObservable,
  map,
  merge,
  mergeMap,
  Observable,
  of,
  type OperatorFunction,
  subscribeOn,
  switchMap,
  take,
  takeUntil,
  tap,
  timeout as rxTimeout,
} from "rxjs";

/**
 * What authentication to wait for when a relay requires NIP-42 auth for reading. `true` waits for any authenticated
 * user, a pubkey (or array of pubkeys) waits until those specific users are authenticated, `false` disables waiting.
 * Structurally matches applesauce-relay's `AuthRequirement`.
 */
export type SyncAuthRequirement = boolean | string | string[];

/**
 * The minimal relay interface a {@link SyncAuthHandler} needs to authenticate: `url`, `authenticate` and
 * `auth`. This structurally matches applesauce-relay's `Relay`, the concrete type behind its
 * `RelayAuthContext.relay` — a real `Relay` satisfies this interface without any adaptation.
 */
export interface SyncAuthRelay {
  /** The relay's URL */
  url: string;
  /** Authenticate with the relay using a signer */
  authenticate(
    signer: { signEvent: (event: EventTemplate) => NostrEvent | Promise<NostrEvent> },
    opts?: { signal?: AbortSignal },
  ): Promise<unknown>;
  /** Send an already-signed AUTH event directly */
  auth(event: NostrEvent): Promise<unknown>;
}

/**
 * The context passed to a {@link SyncAuthHandler} when a relay signals that authentication is required.
 * This structurally matches applesauce-relay's `RelayAuthContext` (RAUTH-01), narrowed to the fields a
 * sync-loader-level handler actually needs. One-way assignability: a handler written against this type
 * accepts a real `Relay` for `relay` (a `Relay` satisfies {@link SyncAuthRelay}), but a handler written
 * against applesauce-relay's full `RelayAuthContext` is NOT assignable to a {@link SyncAuthHandler} —
 * `RelayAuthContext.relay` is a concrete `Relay`, which is not assignable backwards to the narrower
 * `SyncAuthRelay` some other caller of that wider handler type might expect.
 */
export type SyncAuthContext = {
  /** The relay that requires authentication */
  relay: SyncAuthRelay;
  /** The URL of the relay */
  url: string;
  /** The current NIP-42 AUTH challenge string, or null if none has been received yet */
  challenge: string | null;
  /** The auth requirement configured for the operation that triggered this auth phase */
  requirement: SyncAuthRequirement;
  /** The pubkeys that are not yet authenticated for `requirement`, or null when `requirement` is `true` */
  missingPubkeys: string[] | null;
  /** The machine-readable reason string reported by the relay */
  reason: string;
  /** Aborted when this auth phase ends, so a handler can stop unwanted AUTH work */
  signal?: AbortSignal;
};

/**
 * A caller-supplied callback invoked when a relay signals that authentication is required. This
 * structurally matches applesauce-relay's `RelayAuthHandler` (D-06).
 */
export type SyncAuthHandler = (context: SyncAuthContext) => void | Promise<void>;

/**
 * NOTE: these `name` strings are load-bearing wire between packages. They are coupled to
 * Relay's terminal authentication errors have pinned `.name` values declared in
 * `packages/relay/src/relay.ts`. D-06 deliberately forbids importing those classes here, so this loader
 * duck-types against the exact strings instead — a rename in `relay.ts` must update this set in the same
 * change.
 */
const RELAY_AUTH_ERROR_NAMES = new Set([
  "AuthRequiredError",
  "AuthHandlerError",
  "AuthTimeoutError",
  "RelayAuthChallengeTimeoutError",
  "RelayAuthChallengeChangedError",
  "RelayAuthChallengeStaleError",
]);

/** The method a relay was loaded with */
export type SyncRelayMethod = "negentropy" | "request";

/** The lifecycle state of a single relay; request completion is best-effort, not proof of exhaustive retrieval */
export type SyncRelayState = "pending" | "checking" | "loading" | "complete" | "incomplete" | "error" | "skipped";

/** The status of a single relay during a sync load */
export type SyncRelayStatus = {
  /** The relay's URL */
  relay: string;
  /** The relay's lifecycle state; incomplete means a timestamp boundary could not be exhausted */
  state: SyncRelayState;
  /** Whether the relay supports NIP-77 negentropy sync (undefined until checked) */
  negentropy?: boolean;
  /** The method used to load events from the relay (undefined until loading starts) */
  method?: SyncRelayMethod;
  /** The number of events received from this relay */
  count: number;
  /** The first boundary that could not be exhausted, retained while older history continues loading */
  incomplete?: {
    /** The reason exhaustive retrieval could not be established */
    reason: "boundary";
    /** The Unix second that may contain additional matching events */
    timestamp: number;
  };
  /** The negentropy failure that triggered a request fallback, retained after completion */
  fallbackReason?: Error;
  /** The error that occurred while loading from this relay */
  error?: Error;
};

/** A full snapshot with immediate lifecycle changes and progress updates throttled to 250 ms */
export type SyncLoaderStatus = {
  /** Per-relay status keyed by relay url */
  relays: Record<string, SyncRelayStatus>;
  /** The number of unique events loaded so far across all relays (after store deduplication) */
  loaded: number;
  /** Whether every relay has finished, including incomplete, errored and skipped relays; not a completeness guarantee */
  done: boolean;
};

/** The pair of observables returned when a sync loader is called */
export type SyncLoaderResult = {
  /** A full snapshot with immediate lifecycle changes and progress updates throttled to 250 ms; completes when done */
  status$: Observable<SyncLoaderStatus>;
  /** The deduplicated events streamed from all relays. Completes when the load is done */
  events$: Observable<NostrEvent>;
};

/** Per-relay options threaded through the request and sync methods */
export type SyncMethodOptions = {
  waitForAuth?: SyncAuthRequirement;
  /** Called when the relay signals that authentication is required for this operation */
  onAuthRequired?: SyncAuthHandler;
  /** The maximum time (in milliseconds) to wait for a single auth phase, or `false` to wait indefinitely */
  authTimeout?: number | false;
  /** The number of consecutive auth-required cycles to tolerate before giving up */
  authRetries?: number;
  /** The max number of missing event ids a negentropy sync requests in a single REQ */
  batchSize?: number;
  /** Extra fields for a negentropy sync's missing-event REQs; see {@link SyncLoadRequest.receiveFilter} */
  receiveFilter?: true | Filter | ((filter: Filter) => Filter);
};

/** A method that makes a one-shot REQ to a single relay and completes on EOSE */
export type SyncRequestMethod = (relay: string, filters: Filter[], opts?: SyncMethodOptions) => Observable<NostrEvent>;

/** A method that returns the list of NIPs a single relay supports (used to detect NIP-77) */
export type SyncSupportedMethod = (relay: string) => Promise<number[] | null> | Observable<number[] | null>;

/** A method that returns the NIP-11 `max_limit` of a single relay, the most events it returns for one REQ */
export type SyncMaxLimitMethod = (
  relay: string,
) => Promise<number | null | undefined> | Observable<number | null | undefined>;

/** Dependency-free structural mirror of relay sync outcomes. */
export type SyncResult =
  | { type: "received"; from: string; event: NostrEvent }
  | { type: "sent"; from: string; event: NostrEvent; response: unknown }
  | { type: "send-failed"; from: string; event: NostrEvent; error: unknown; response?: unknown }
  | { type: "relay-failed"; from: string; error: unknown };

/** A method that runs a NIP-77 negentropy sync against a single relay, receiving missing events, and completes
 * when the sync is done */
export type SyncSyncMethod = (relay: string, filter: Filter, opts?: SyncMethodOptions) => Observable<SyncResult>;

/** The minimal relay interface the sync loader needs (structurally satisfied by applesauce-relay's `Relay`) */
export interface SyncLoaderRelay {
  request(filters: Filter | Filter[], opts?: SyncMethodOptions): Observable<NostrEvent>;
  getSupported(): Promise<number[] | null>;
  getLimitations?(): Promise<{ max_limit?: number } | null | undefined>;
  sync(store: unknown, filter: Filter, direction?: unknown, opts?: SyncMethodOptions): Observable<SyncResult>;
}

/** The minimal pool interface the sync loader needs (structurally satisfied by applesauce-relay's `RelayPool`) */
export interface SyncLoaderPool {
  relay(url: string): SyncLoaderRelay;
  /** Removes relays the pool currently considers unhealthy (applesauce-relay's `RelayPool.filterRelays`) */
  filterRelays?(relays: string[]): string[];
}

type EventStoreInput = Parameters<typeof mapEventsToStore>[0];

/** The per-relay functional methods the sync loader uses internally */
export type SyncLoaderMethods = {
  request: SyncRequestMethod;
  getSupported: SyncSupportedMethod;
  /** Fits page and batch sizes under a relay's reported result cap */
  getMaxLimit?: SyncMaxLimitMethod;
  sync: SyncSyncMethod;
  /** Removes relays that should be skipped, they are reported with a "skipped" state */
  filterRelays?: (relays: string[]) => string[];
};

/** A tracker that records relay failures and successes (structurally satisfied by applesauce-relay's `RelayLiveness`) */
export interface SyncLivenessTracker {
  /** Records a relay that failed before making progress */
  recordFailure(relay: string): void;
  /** Records a relay that completed */
  recordSuccess(relay: string): void;
}

/** Options for creating a sync loader */
export type SyncLoaderOptions = {
  /** The event store used to deduplicate events and as the local store for negentropy sync */
  eventStore: EventStoreInput;
  /** A logger to extend */
  logger?: Debugger;
  /** A tracker that records relays that fail before making progress and relays that complete */
  liveness?: SyncLivenessTracker;
} & ({ pool: SyncLoaderPool } | SyncLoaderMethods);

/** A request to load a set of events from a set of relays */
export type SyncLoadRequest = {
  /**
   * The relays to load from, or an observable of relay lists that starts added relays and stops removed ones
   * @note an observable keeps the load open until it completes
   */
  relays: string[] | Observable<string[]>;
  /** The filter describing the set of events to load (NIP-77 reconciles a single filter) */
  filter: Filter;
  /** The page size for paginated REQ loading on relays without NIP-77 (default 500) */
  limit?: number;
  /**
   * Extra fields for the REQs a negentropy sync uses to fetch missing events, which are otherwise `{ ids }` only.
   * Use it for relays that only serve protected events to filters naming their `authors` or `#p`; `true` copies `filter`.
   */
  receiveFilter?: true | Filter | ((filter: Filter) => Filter);
  /**
   * The max time in ms a single relay may take to make progress before it is errored: the time to the first
   * event, and the time between events. This bounds offline or unresponsive relays so the loader always
   * completes. A negentropy sync that times out falls back to a paginated request. Pass `false` to disable.
   * @default 30000
   */
  timeout?: number | false;
  /** The max number of relays to load from concurrently (default 10) */
  concurrency?: number;
  /**
   * What authentication to wait for when a relay requires NIP-42 auth for reading. A relay that responds with
   * `auth-required` waits for authentication and retries both the negentropy sync and the paginated request. `true`
   * (the default) waits for any authenticated user, a pubkey (or array of pubkeys) waits until those specific users
   * are authenticated, and `false` disables waiting so an auth-required relay errors instead.
   * @default true
   */
  waitForAuth?: SyncAuthRequirement;
  /** Called when a relay signals that authentication is required, for both the negentropy sync and the
   * paginated request path identically (RAUTH-08) */
  onAuthRequired?: SyncAuthHandler;
  /**
   * The maximum time (in milliseconds) to wait for a single auth phase (handler execution plus the
   * subsequent authentication wait), owned by the relay layer. Pass `false` to wait indefinitely for
   * external auth state.
   * @default 30000
   */
  authTimeout?: number | false;
  /**
   * The number of consecutive auth-required cycles to tolerate before giving up, owned by the relay layer.
   * @default 1
   */
  authRetries?: number;
};

/**
 * A loader that loads a set of events from multiple relays using NIP-77 sync or paginated requests
 * @throws if the timeout is non-finite or exceeds 2147483647 milliseconds
 */
export type SyncLoader = (request: SyncLoadRequest) => SyncLoaderResult;

/** Resolves the per-relay functional methods from either a relay pool or the manually provided methods */
function resolveMethods(options: SyncLoaderOptions): SyncLoaderMethods {
  if ("pool" in options) {
    const { pool, eventStore } = options;
    return {
      request: (relay, filters, opts) => pool.relay(relay).request(filters, opts),
      getSupported: (relay) => pool.relay(relay).getSupported(),
      getMaxLimit: async (relay) => (await pool.relay(relay).getLimitations?.())?.max_limit,
      filterRelays: pool.filterRelays && ((relays) => pool.filterRelays!(relays)),
      // The event store doubles as the local store the relay reconciles against. The relay defaults to
      // receiving missing events; sending is intentionally left to a higher layer
      sync: (relay, filter, opts) => pool.relay(relay).sync(eventStore, filter, undefined, opts),
    };
  }

  return {
    request: options.request,
    getSupported: options.getSupported,
    getMaxLimit: options.getMaxLimit,
    sync: options.sync,
    filterRelays: options.filterRelays,
  };
}

/** Checks whether an error is one of the relay's terminal authentication errors */
function isAuthError(error: any): boolean {
  return !!error?.name && RELAY_AUTH_ERROR_NAMES.has(error.name);
}

/** Normalizes a thrown value into an Error */
function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

/**
 * Converts a sync timeout into milliseconds, with 0 meaning disabled
 * @throws if the timeout is non-finite or exceeds 2147483647 milliseconds
 */
function parseTimeout(timeout: number | false): number {
  const timeoutMs = timeout === false ? 0 : timeout;
  if (!Number.isFinite(timeoutMs) || timeoutMs > 2_147_483_647)
    throw new RangeError("Sync timeout must be finite and at most 2147483647 milliseconds");

  return timeoutMs;
}

/** Resolves a Promise or Observable method result into its first value, giving up after the timeout */
function firstResult$<T>(load: () => Promise<T> | Observable<T>, timeoutMs: number): Observable<T> {
  return defer(() => {
    const result = load();
    return isObservable(result) ? result.pipe(take(1)) : from(Promise.resolve(result));
  }).pipe(timeoutMs > 0 ? rxTimeout({ first: timeoutMs }) : identity);
}

/** The capabilities of a relay that decide how it is loaded */
type RelayCapabilities = {
  /** Whether the relay supports NIP-77 negentropy sync */
  negentropy: boolean;
  /** The relay's NIP-11 max_limit, undefined when missing or invalid */
  maxLimit?: number;
};

/** Probes a relay for NIP-77 support and its NIP-11 max_limit, treating failed lookups as unknown */
function probeRelay$(url: string, methods: SyncLoaderMethods, timeoutMs: number): Observable<RelayCapabilities> {
  const { getSupported, getMaxLimit } = methods;

  // Don't let an unresponsive support check hang the relay; assume no NIP-77 on timeout
  const supported$ = firstResult$(() => getSupported(url), timeoutMs).pipe(catchError(() => of(null)));

  const maxLimit$ = getMaxLimit
    ? firstResult$(() => getMaxLimit(url), timeoutMs).pipe(
        map((value) => (typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined)),
        catchError(() => of(undefined)),
        defaultIfEmpty(undefined),
      )
    : of(undefined);

  return forkJoin([supported$, maxLimit$]).pipe(
    map(([nips, maxLimit]) => ({ negentropy: !!nips?.includes(77), maxLimit })),
  );
}

/** The dependencies shared by every relay loaded in a single sync run */
type RelayLoadContext = {
  methods: SyncLoaderMethods;
  eventStore: EventStoreInput;
  liveness?: SyncLivenessTracker;
  run: SyncRunStatus;
  log: Debugger;
  filter: Filter;
  limit: number;
  timeout: number | false;
  timeoutMs: number;
  methodOptions: SyncMethodOptions;
};

/** The state of a single relay's load, shared by its strategies */
type RelayLoad = {
  entry: SyncRelayStatus;
  execution: SyncExecution;
  maxLimit?: number;
  requestLog: Debugger;
};

/**
 * Adds a relay's events to the store, counts the store-accepted events (expired/invalid/deleted events are dropped),
 * and only surfaces events no other relay surfaced yet
 */
function storeRelayEvents(ctx: RelayLoadContext, entry: SyncRelayStatus): OperatorFunction<NostrEvent, SyncRunMessage> {
  return (events$) =>
    events$.pipe(
      mapEventsToStore(ctx.eventStore),
      mergeMap((event) => {
        // Record the relay on every delivered event. Events a negentropy sync found on both sides are
        // never delivered, so Relay.sync marks those itself
        addSeenRelay(event, entry.relay);

        const isNew = ctx.run.recordEvent(entry, event);
        return isNew ? of<SyncRunMessage>({ event }) : EMPTY;
      }),
    );
}

/** Pages through a relay's history with REQs, recording the first timestamp boundary that could not be exhausted */
function requestRelay$(ctx: RelayLoadContext, load: RelayLoad, firstTimeout?: number): Observable<SyncRunMessage> {
  const { entry, execution, maxLimit, requestLog } = load;

  const events$ = paginatedSyncLoader$(ctx.methods.request, entry.relay, ctx.filter, {
    execution,
    firstTimeout,
    limit: ctx.limit,
    maxLimit,
    log: requestLog,
    onIncomplete: (timestamp) => {
      entry.incomplete ??= { reason: "boundary", timestamp };
    },
  });

  return events$.pipe(storeRelayEvents(ctx, entry));
}

/** Syncs a relay with NIP-77, falling back to paginated requests on any failure that is not an auth failure */
function syncRelay$(ctx: RelayLoadContext, load: RelayLoad, firstTimeout: number): Observable<SyncRunMessage> {
  const { entry, execution, maxLimit } = load;
  const url = entry.relay;

  const events$ = negentropyLoader$(ctx.methods.sync, url, ctx.filter, { execution, firstTimeout, maxLimit });

  return events$.pipe(
    storeRelayEvents(ctx, entry),
    catchError((error) => {
      // Authentication failures apply to both strategies, so do not retry through pagination.
      if (isAuthError(error)) {
        ctx.log("Negentropy sync auth-required for %s, not falling back to request: %s", url, error?.message ?? error);
        throw error;
      }

      // Re-arm the fallback's stall clock before its request observable is constructed.
      execution.close();
      ctx.log("Negentropy sync failed for %s, falling back to request: %s", url, error?.message ?? error);

      // Surface the fallback as its own status change before streaming the request's events
      const fallbackStatus$ = ctx.run.status(() => {
        entry.method = "request";
        entry.fallbackReason = toError(error);
        // Reset the count so it reflects the fallback request, not the partial sync
        entry.count = 0;
      });

      return concat(fallbackStatus$, requestRelay$(ctx, load));
    }),
  );
}

/** Probes a relay's capabilities and then loads it with negentropy sync or paginated requests */
function loadRelayEvents$(ctx: RelayLoadContext, entry: SyncRelayStatus, execution: SyncExecution) {
  const url = entry.relay;
  // Derive loggers once per relay, outside re-enterable strategy selection callbacks.
  const requestLog = ctx.log.extend(url).extend("request").extend("backward").extend(nanoid(8));

  return defer(() => {
    // Capability discovery consumes the initial progress budget.
    const startedAt = Date.now();

    return probeRelay$(url, ctx.methods, ctx.timeoutMs).pipe(
      switchMap(({ negentropy, maxLimit }) => {
        const firstTimeout = Math.max(0, ctx.timeoutMs - (Date.now() - startedAt));
        const load: RelayLoad = { entry, execution, maxLimit, requestLog };

        const loadingStatus$ = ctx.run.status(() => {
          entry.negentropy = negentropy;
          entry.method = negentropy ? "negentropy" : "request";
          entry.state = "loading";
          ctx.log("Loading from %s via %s", url, entry.method);
        });

        const events$ = negentropy ? syncRelay$(ctx, load, firstTimeout) : requestRelay$(ctx, load, firstTimeout);
        return concat(loadingStatus$, events$);
      }),
    );
  });
}

/** Loads a single relay through its lifecycle, reporting a failure as an error status instead of failing the run */
function loadRelay$(ctx: RelayLoadContext, entry: SyncRelayStatus): Observable<SyncRunMessage> {
  const url = entry.relay;
  const execution = createSyncExecution(url, ctx.timeout, ctx.methodOptions);

  const checkingStatus$ = ctx.run.status(() => {
    entry.state = "checking";
  });

  // Preserve detected pagination gaps; successful requests are still only best-effort.
  const finishedStatus$ = ctx.run.status(() => {
    entry.state = entry.incomplete ? "incomplete" : "complete";
    ctx.liveness?.recordSuccess(url);
  });

  return concat(checkingStatus$, loadRelayEvents$(ctx, entry, execution), finishedStatus$).pipe(
    catchError((error) =>
      ctx.run.status(() => {
        ctx.log("Relay %s failed: %s", url, error?.message ?? error);
        entry.state = "error";
        entry.error = toError(error);

        // A relay that never made progress is unreachable, auth walls are a policy outcome not a failure
        if (entry.count === 0 && !isAuthError(error)) ctx.liveness?.recordFailure(url);
      }),
    ),
    // The shared context belongs to this relay run, including when timeouts are disabled.
    finalize(execution.close),
  );
}

/** Normalizes a static or observable relay list into a stream of lists, ending quietly if the list fails */
function relayLists$(relays: SyncLoadRequest["relays"], log: Debugger): Observable<string[]> {
  if (!isObservable(relays)) return of(relays);

  return relays.pipe(
    catchError((error) => {
      log("Relay list failed: %s", error?.message ?? error);
      return EMPTY;
    }),
  );
}

/** Checks whether a relay list change should surface a status snapshot */
function isVisibleChange(change: RelayListChange): boolean {
  return change.first || change.added.length > 0 || change.removed.length > 0 || change.skipped > 0;
}

/**
 * Loads the relays of each relay list as they join, with a concurrency cap so a large relay set does not open every
 * connection at once, and stops a relay when it leaves the list
 */
function loadRelayLists$(
  ctx: RelayLoadContext,
  relays: SyncLoadRequest["relays"],
  concurrency: number,
): Observable<SyncRunMessage> {
  const { run, methods } = ctx;

  return relayLists$(relays, ctx.log).pipe(
    map((list) => run.applyList(list, methods.filterRelays)),
    connect((changes$) => {
      // Surface a status when the relays change, or when the first list makes the load known
      const changeStatus$ = changes$.pipe(
        rxFilter(isVisibleChange),
        concatMap(() => run.status()),
      );

      const relayLoads$ = changes$.pipe(
        mergeMap((change) => change.added.map((url) => run.getRelay(url)!)),
        mergeMap(
          (entry) => {
            const removed$ = changes$.pipe(rxFilter((change) => change.removed.includes(entry.relay)));

            // Skip a relay that was removed (or replaced) while it waited for a free slot
            return defer(() => (run.isCurrent(entry) ? loadRelay$(ctx, entry) : EMPTY)).pipe(takeUntil(removed$));
          },
          Math.max(1, concurrency),
        ),
      );

      return merge(changeStatus$, relayLoads$);
    }),
  );
}

/**
 * Creates a {@link SyncLoader} that loads a set of events from multiple relays, some of which may
 * support NIP-77 negentropy sync and some of which may not.
 *
 * For each relay it probes for NIP-77 support and then either:
 * - runs an efficient negentropy sync, falling back to a paginated request if the sync fails, or
 * - runs a paginated REQ with inclusive boundary retries, reporting incomplete coverage for blocked seconds.
 *
 * Calling the loader returns a `status$` observable (immediate lifecycle snapshots and progress updates throttled to 250 ms) and an `events$`
 * observable (the deduplicated events). Both complete when every relay has finished and an observable relay list has
 * completed. Subscribing to either
 * observable starts a single shared run that writes received events to the store (deduplicated like the other
 * loaders). A `status$` subscriber that joins after the run started replays the latest status snapshot.
 *
 * @example
 * const loader = createSyncLoader({ eventStore, pool });
 * const { status$, events$ } = loader({ relays, filter: { kinds: [1], authors: [pubkey] } });
 * events$.subscribe((event) => console.log(event));
 * status$.subscribe((status) => console.log(status));
 *
 * // Relays from an observable start loading as they are discovered
 * loader({ relays: user.outboxes$.pipe(defined()), filter });
 */
export function createSyncLoader(options: SyncLoaderOptions): SyncLoader {
  const methods = resolveMethods(options);
  const { eventStore, liveness } = options;
  const baseLog = (options.logger ?? baseLogger).extend("sync-loader");

  return ({
    relays,
    filter,
    limit = 500,
    timeout = 30_000,
    concurrency = 10,
    waitForAuth,
    onAuthRequired,
    authTimeout,
    authRetries,
    receiveFilter,
  }: SyncLoadRequest): SyncLoaderResult => {
    const log = baseLog.extend(nanoid(4));

    // Validate eagerly and use the same budget for capability discovery and strategy startup.
    const timeoutMs = parseTimeout(timeout);

    // Both strategies receive the same relay-local authentication options through their shared execution context.
    const methodOptions: SyncMethodOptions = { waitForAuth, onAuthRequired, authTimeout, authRetries, receiveFilter };

    // Build the combined work as a single lazy stream of events and status snapshots, with fresh state per run
    const work$ = new Observable<SyncRunMessage>((subscriber) => {
      const run = new SyncRunStatus((status) => subscriber.next({ status }));
      const ctx: RelayLoadContext = {
        methods,
        eventStore,
        liveness,
        run,
        log,
        filter,
        limit,
        timeout,
        timeoutMs,
        methodOptions,
      };

      const load$ = loadRelayLists$(ctx, relays, concurrency);

      // A dynamic load emits an initial status before it knows its relays, and a final one if no list arrived
      const stream$ = isObservable(relays)
        ? merge(
            run.status(),
            concat(
              load$,
              defer(() => run.finishListing()),
            ),
          )
        : load$;

      const sub = stream$
        .pipe(
          tap((message) => {
            // Lifecycle snapshots already include any pending progress.
            if ("status" in message) run.clearProgress();
          }),
        )
        .subscribe(subscriber);

      return () => {
        run.clearProgress();
        sub.unsubscribe();
      };
    }).pipe(
      // Delay the run until after same-tick subscriptions to status$ and events$ have attached
      subscribeOn(asapScheduler),
    );

    return shareSyncRun(work$);
  };
}
