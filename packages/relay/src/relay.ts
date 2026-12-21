import { logger, type SyncPair } from "applesauce-core";
import { addSeenRelay } from "applesauce-core/helpers/relays";
import { kinds, KnownEvent, NostrEvent } from "applesauce-core/helpers/event";
import {
  compileFilter,
  compileFilters,
  Filter,
  hasAndTags,
  isNeverMatchingFilter,
} from "applesauce-core/helpers/filter";
import { ensureHttpURL, normalizeURL } from "applesauce-core/helpers/url";
import { mapEventsToStore } from "applesauce-core/observable";
import { nanoid } from "nanoid";
import { makeAuthEvent } from "nostr-tools/nip42";
import {
  asapScheduler,
  BehaviorSubject,
  catchError,
  combineLatest,
  concat,
  defer,
  defaultIfEmpty,
  distinctUntilChanged,
  EMPTY,
  endWith,
  filter,
  finalize,
  firstValueFrom,
  from,
  identity,
  ignoreElements,
  isObservable,
  last,
  lastValueFrom,
  map,
  merge,
  mergeAll,
  mergeMap,
  MonoTypeOperatorFunction,
  NEVER,
  Observable,
  of,
  repeat,
  RepeatConfig,
  ReplaySubject,
  retry,
  RetryConfig,
  scheduled,
  share,
  shareReplay,
  startWith,
  Subject,
  Subscription,
  switchMap,
  take,
  takeUntil,
  takeWhile,
  tap,
  throwError,
  timeout,
  timer,
} from "rxjs";
import { webSocket, WebSocketSubject, WebSocketSubjectConfig } from "rxjs/webSocket";

import { buildStorageFromFilter, buildStorageVector, loadSyncPairs, negentropySync } from "./negentropy.js";
import { fromAbortSignal } from "./helpers/abort.js";
import { describeWireRequest, truncateForLog } from "./helpers/auth-log.js";
import { parseRelayCountResponse, RelayCountResponseError } from "./helpers/count.js";
import { RELAY_REQ_LIFECYCLE } from "./internal.js";
import { ReqsSubject } from "./lib/reqs-subject.js";
import { SocketRouter } from "./lib/socket-router.js";
import {
  AuthPhaseGate,
  authSuspendableLifetime,
  authRetry,
  SharedAuthPhases,
  suspendableTimeout,
  type ProgressPredicate,
} from "./operators/auth-retry.js";
import { completeWhen } from "./operators/complete-when.js";
import {
  AuthRequirement,
  AuthSigner,
  FilterInput,
  NegentropyReadStore,
  NegentropyOptions,
  NegentropyRound,
  NegentropySyncStore,
  PublishOptions,
  RelayAuthContext,
  RelayAuthenticateOptions,
  RelayAuthOptions,
  RelayAuthWireRequest,
  RelayAuthState,
  PublishResponse,
  RelayCountOptions,
  RelayCountResponse,
  RelayInformation,
  RelayReqClosedMessage,
  RelayReqEoseMessage,
  RelayReqEventMessage,
  RelayReqMessage,
  RelayReqOpenMessage,
  RelayReqOptions,
  RelayRequestCompleteOperator,
  RelayRequestOptions,
  RelayRequestResponse,
  RelayStatus,
  RelaySubscriptionOptions,
  RelaySubscriptionResponse,
  RelaySyncOptions,
  SyncReceiveFilter,
  SyncMessage,
} from "./types.js";

const AUTH_REQUIRED_PREFIX = "auth-required:";

/** Default reconnect/retry config for request, subscription, and publish. linear backoff */
const DEFAULT_RETRY_CONFIG: RetryConfig = {
  count: 3,
  delay: (_err, count) => timer(count * 1000),
  resetOnSuccess: true,
};

function normalizeRetryConfig(config?: number | RetryConfig): RetryConfig {
  if (typeof config === "number") return { ...DEFAULT_RETRY_CONFIG, count: config };
  return { ...DEFAULT_RETRY_CONFIG, ...(config ?? {}) };
}

/** Flags for the negentropy sync type */
export enum SyncDirection {
  RECEIVE = 1 << 0,
  SEND = 1 << 1,
  BOTH = SEND | RECEIVE,
}

/** Base error thrown when a relay closes a REQ or COUNT with a CLOSED message */
export class RelayClosedError extends Error {
  constructor(public readonly reason: string) {
    super(reason);
    this.name = "RelayClosedError";
  }
}

/** Thrown when the relay closes a subscription with an auth-required: prefix */
export class AuthRequiredError extends RelayClosedError {
  constructor(reason: string) {
    super(reason);
    this.name = "AuthRequiredError";
  }
}

/**
 * NOTE: the `.name` values of `AuthHandlerError` and `AuthTimeoutError` are load-bearing wire between
 * packages. `packages/loaders/src/loaders/sync-loader.ts` deliberately does NOT import these classes
 * (D-06 keeps `applesauce-loaders` free of an `applesauce-relay` dependency) and instead duck-types
 * against these exact strings. Renaming either class requires updating that check in the same change.
 */

/** Thrown when a caller-supplied `onAuthRequired` handler rejects or throws (D-17) */
export class AuthHandlerError extends RelayClosedError {
  constructor(reason: string, cause: unknown) {
    super(reason);
    this.name = "AuthHandlerError";
    // ES2022 target: Error.cause carries the handler's original rejection
    this.cause = cause;
  }
}

/** Thrown when a single auth phase (handler execution plus the subsequent wait) exceeds `authTimeout` (D-17) */
export class AuthTimeoutError extends RelayClosedError {
  constructor(reason: string) {
    super(reason);
    this.name = "AuthTimeoutError";
  }
}

/** The whole authenticate operation expired before it could return a relay verdict. */
export class RelayAuthChallengeTimeoutError extends Error {
  constructor(public readonly url: string) {
    super(`Timed out waiting to authenticate with ${url}`);
    this.name = "RelayAuthChallengeTimeoutError";
  }
}

/** The relay challenge changed too many times while AUTH candidates were being signed. */
export class RelayAuthChallengeChangedError extends Error {
  constructor(public readonly url: string) {
    super(`Authentication challenge changed too many times for ${url}`);
    this.name = "RelayAuthChallengeChangedError";
  }
}

/** An AUTH event was withheld because the connection or challenge changed before it could be sent */
export class RelayAuthChallengeStaleError extends Error {
  constructor(public readonly url: string) {
    super(`Authentication challenge for ${url} changed before AUTH could be sent`);
    this.name = "RelayAuthChallengeStaleError";
  }
}

/** A genuine negative OK verdict returned by a relay for an EVENT or AUTH frame. */
export class RelayEventVerdictError extends Error {
  constructor(public readonly reason: string) {
    super(reason);
    this.name = "RelayEventVerdictError";
  }
}

/** The fixed reply bound for one written EVENT or AUTH attempt expired. */
export class RelayEventTimeoutError extends Error {
  constructor(public readonly url: string) {
    super(`Timed out waiting for OK response from ${url}`);
    this.name = "RelayEventTimeoutError";
  }
}

export class RelayCountTimeoutError extends Error {
  constructor(public readonly url: string) {
    super(`Timed out waiting for COUNT response from ${url}`);
    this.name = "RelayCountTimeoutError";
  }
}

/** A relay in a group request sent no EVENT or EOSE before the first-response timeout */
export class RelayFirstResponseTimeoutError extends Error {
  constructor(public readonly url: string) {
    super(`Timed out waiting for a first response from ${url}`);
    this.name = "RelayFirstResponseTimeoutError";
  }
}

/** A WebSocket error event converted to an Error with the relay URL and reason */
export class RelayConnectionError extends Error {
  constructor(
    public readonly url: string,
    cause?: unknown,
  ) {
    super(`Connection to ${url} failed${describeSocketError(cause)}`, { cause });
    this.name = "RelayConnectionError";
  }
}

/** Returns ": reason" from a WebSocket error event, or an empty string when the event has no reason */
function describeSocketError(event: unknown): string {
  if (typeof event !== "object" || event === null) return "";
  const reason =
    ("message" in event && typeof event.message === "string" && event.message) ||
    ("error" in event && event.error instanceof Error && event.error.message) ||
    "";
  return reason ? `: ${reason}` : "";
}

/** The socket closed while an operation was waiting on it; keeps the close code, reason, and wasClean flag */
export class RelayConnectionClosedError extends RelayConnectionError {
  readonly code: number;
  readonly reason: string;
  readonly wasClean: boolean;

  constructor(url: string, close: Pick<CloseEvent, "code" | "reason" | "wasClean">) {
    super(url, close);
    this.name = "RelayConnectionClosedError";
    this.code = close.code;
    this.reason = close.reason ?? "";
    this.wasClean = close.wasClean;

    const reasonSuffix = this.reason ? `: ${this.reason}` : "";
    this.message = `Connection to ${url} closed (${this.code}${reasonSuffix})`;
  }
}

/** Whether a value has the shape of a WebSocket CloseEvent */
function isCloseEventLike(value: unknown): value is Pick<CloseEvent, "code" | "reason" | "wasClean"> {
  return (
    typeof value === "object" &&
    value !== null &&
    "wasClean" in value &&
    typeof value.wasClean === "boolean" &&
    "code" in value &&
    typeof value.code === "number"
  );
}

/** Converts WebSocket error and close events (which stringify as "[object Event]") to a RelayConnectionError */
function toConnectionError(error: unknown, url: string): unknown {
  if (error instanceof Error) return error;

  // Close events keep code, reason, and wasClean so retry predicates can still read them
  if (isCloseEventLike(error)) return new RelayConnectionClosedError(url, error);

  if (typeof error === "object" && error !== null && "type" in error && error.type === "error")
    return new RelayConnectionError(url, error);

  return error;
}

/** Whether an error represents a transport failure for which reconnecting can make progress. */
function isReconnectableTransportError(error: unknown): error is CloseEvent | RelayConnectionError {
  // A clean close was intentional, so reconnecting cannot make progress
  if (error instanceof RelayConnectionClosedError) return !error.wasClean;
  if (error instanceof RelayConnectionError) return true;

  return (
    typeof error === "object" &&
    error !== null &&
    "wasClean" in error &&
    error.wasClean === false &&
    "code" in error &&
    typeof error.code === "number"
  );
}

/** Builds the REQ filter for a batch of missing ids, keeping the caller's selector fields but never a limit */
function buildReceiveFilter(syncFilter: Filter, receiveFilter: SyncReceiveFilter | undefined, ids: string[]): Filter {
  let selectors: Filter = {};
  if (receiveFilter === true) selectors = syncFilter;
  else if (typeof receiveFilter === "function") selectors = receiveFilter(syncFilter);
  else if (receiveFilter) selectors = receiveFilter;

  // A limit would cap the batch below its id count, and the batch's own ids always win
  const { limit: _limit, ids: _ids, ...fields } = selectors;

  return { ...fields, ids };
}

function buildWireFilter(filter: Filter): Filter {
  let wireFilter = filter;
  for (const key of Object.keys(filter)) {
    if (!key.startsWith("&")) continue;
    const required = filter[key as `&${string}`];
    const orKey = `#${key.slice(1)}` as `#${string}`;
    if (!required?.length || filter[orKey]?.length) continue;

    // Every full match contains the first required value, including on legacy relays.
    if (wireFilter === filter) wireFilter = { ...filter };
    wireFilter[orKey] = [required[0]];
  }
  return wireFilter;
}

/** Publish retries are deliberately limited to typed reply timeouts and reconnectable transport failures. */
function isRetryablePublishError(error: unknown): boolean {
  return error instanceof RelayEventTimeoutError || isReconnectableTransportError(error);
}

/** NIP-01 machine-readable prefixes that indicate an error condition on CLOSED/OK messages */
const CLOSED_ERROR_PREFIXES = new Map<string, new (reason: string) => RelayClosedError>([
  ["auth-required", AuthRequiredError],
  ["unsupported", RelayClosedError],
  ["error", RelayClosedError],
  ["blocked", RelayClosedError],
  ["restricted", RelayClosedError],
  ["rate-limited", RelayClosedError],
  ["pow", RelayClosedError],
  ["invalid", RelayClosedError],
  ["duplicate", RelayClosedError],
  ["mute", RelayClosedError],
]);

/**
 * Parse a NIP-01 machine-readable CLOSED reason string into a typed error.
 * Returns null if the reason has no recognized prefix — the relay closed gracefully
 * and the observable should complete rather than error.
 */
function parseClosedError(reason: string): RelayClosedError | null {
  const ErrorClass = CLOSED_ERROR_PREFIXES.get(reason.split(":")[0]);
  if (ErrorClass) return new ErrorClass(reason);
  return null;
}

/**
 * The single REQ progress predicate (CR-01/WR-01): `req()`'s synthetic `OPEN` message is a bookkeeping
 * value this call site generates for itself, not progress from the relay — only `EVENT`/`EOSE`/`CLOSED`
 * are. Defined exactly once and exported so `group.ts` (plan 13-11) reuses it rather than redeclaring its
 * own copy. Passed as the required `isProgress`/`firstWhen` argument at every `authRetry`/
 * `suspendableTimeout` call site that consumes a `RelayReqMessage` stream.
 */
export function isReqProgress(message: RelayReqMessage): boolean {
  return message.type !== "OPEN";
}

/** Whether an error terminates a whole operation rather than just one of its parts */
function isTerminalAuthError(error: unknown): boolean {
  return error instanceof AuthRequiredError || error instanceof AuthHandlerError || error instanceof AuthTimeoutError;
}

/** Alternates two arrays so a bounded scheduler starts work from both before either can saturate it */
function interleave<T>(a: T[], b: T[]): T[] {
  const result: T[] = [];
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (i < a.length) result.push(a[i]);
    if (i < b.length) result.push(b[i]);
  }
  return result;
}

/** Splits an array into consecutive batches of at most `size` items */
function chunk<T>(items: T[], size: number): T[][] {
  const batches: T[][] = [];
  for (let i = 0; i < items.length; i += size) batches.push(items.slice(i, i + size));
  return batches;
}

/** A dummy filter that will return empty results */
const PING_FILTER: Filter = {
  ids: ["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"],
  limit: 0,
};

export type RelayOptions = {
  /** Optional Keyv-compatible cache for NIP-11 information documents */
  informationCache?: RelayInformationCache;
  /** Lifetime of cached NIP-11 documents in milliseconds (default: 24 hours) */
  informationCacheMs?: number;
  /** Custom WebSocket implementation */
  WebSocket?: WebSocketSubjectConfig<any>["WebSocketCtor"];
  /** How long to wait for an OK message from the relay (default 10s) */
  eventTimeout?: number;
  /** How long to wait for a publish to complete (default 30s) */
  publishTimeout?: number;
  /** Whole logical COUNT request timeout (default 10s) */
  countTimeout?: number;
  /** How long to keep the connection alive after nothing is subscribed (default 30s) */
  keepAlive?: number;
  /** Maximum retained notices as a finite non-negative integer (default 100, 0 disables history) */
  noticeLimit?: number;
  /** Enable/disable ping functionality (default false) */
  enablePing?: boolean;
  /** How often to send pings in milliseconds (default 29000) */
  pingFrequency?: number;
  /** How long to wait for EOSE response in milliseconds (default 20000) */
  pingTimeout?: number;
  /** Policy for handling unresponsive connections (default: reconnect) */
  onUnresponsive?: (info: {
    url: string;
    lastMessageAt: number;
    now: number;
    attempts: number;
  }) => "reconnect" | "close" | "ignore";
  /** Default retry count or config for subscription() connection errors (default: 3) */
  subscriptionReconnect?: number | RetryConfig;
  /** Default retry count or config for request() connection errors (default: 3) */
  requestReconnect?: number | RetryConfig;
  /** Default retry config for publish() method */
  publishRetry?: RetryConfig;
};

/** A Keyv-compatible cache for NIP-11 information documents */
export interface RelayInformationCache {
  /** Gets a cached document by normalized relay URL */
  get(key: string): Promise<RelayInformation | undefined>;
  /** Stores a document with a relative lifetime in milliseconds */
  set(key: string, value: RelayInformation, ttl: number): Promise<unknown>;
}

/** Default lifetime for cached NIP-11 documents (24 hours) */
export const DEFAULT_INFORMATION_CACHE_MS = 86_400_000;

export class Relay {
  protected log: typeof logger = logger.extend("Relay");
  /** D-13/D-20: the relay's NIP-42 lines, re-derived in the constructor as `Relay:auth:<url>`. */
  protected authLog: typeof logger = this.log.extend("auth");
  protected socket: WebSocketSubject<any>;
  /** Routes subscription and OK replies to their listeners by id */
  protected router: SocketRouter;

  /** Internal subject that tracks the ready state of the relay */
  protected _ready$ = new BehaviorSubject(true);

  /** Whether the relay is ready for subscriptions or event publishing. setting this to false will cause all .req and .event observables to hang until the relay is ready */
  ready$ = this._ready$.asObservable();

  /** A method that returns an Observable that emits when the relay should reconnect */
  reconnectTimer: (error: CloseEvent | Error, attempts: number) => Observable<number>;

  /** How many times the relay has tried to reconnect */
  attempts$ = new BehaviorSubject(0);
  /** Whether the relay is connected */
  connected$ = new BehaviorSubject(false);
  /** The authentication challenge string from the relay */
  challenge$ = new BehaviorSubject<string | null>(null);
  /** All AUTH attempts on this connection keyed by pubkey (NIP-42 supports multiple authenticated users per connection) */
  authentications$ = new BehaviorSubject<Record<string, RelayAuthState>>({});
  /** In-memory identities prevent deterministic event IDs from aliasing separate logical attempts. */
  private authAttemptTokens = new Map<string, symbol>();
  private latestAuthAttempt: symbol | null = null;
  /** Incremented whenever a socket closes so queued AUTH work can tell it belongs to an older connection */
  private connectionGeneration = 0;
  /** Duplicate wire IDs are serialized because an OK frame cannot distinguish concurrent identical events. */
  private authEventQueues = new Map<string, Promise<void>>();
  /** The pubkeys that are currently authenticated on the connection, ordered oldest to most recent */
  authenticatedPubkeys$: Observable<string[]>;
  /** Boolean authentication state (true if at least one pubkey is authenticated) */
  authenticated$: Observable<boolean>;
  /**
   * The pubkey of the most recently authenticated user, or null if not authenticated
   * @deprecated use {@link authenticatedPubkeys$} instead
   */
  authenticatedAs$: Observable<string | null>;
  /**
   * The last authentication event sent to the relay
   * @deprecated use {@link authentications$} instead
   */
  authentication$ = new BehaviorSubject<KnownEvent<kinds.ClientAuth> | null>(null);
  /**
   * The response to the last AUTH message sent to the relay
   * @deprecated use {@link authentications$} instead
   */
  authenticationResponse$ = new BehaviorSubject<PublishResponse | null>(null);
  /** The retained notices from the current relay connection, ordered oldest to newest */
  notices$ = new BehaviorSubject<string[]>([]);
  /** The constructor-configured maximum number of retained notices */
  readonly noticeLimit: number;
  /** The last connection error */
  error$ = new BehaviorSubject<Error | null>(null);

  /**
   * A passive observable of all messages from the relay
   * @note Subscribing to this will not connect to the relay
   */
  message$: Observable<any>;
  /**
   * A passive observable of NOTICE messages from the relay
   * @note Subscribing to this will not connect to the relay
   */
  notice$: Observable<string>;

  /** Timestamp of the last message received from the relay */
  private lastMessageReceivedAt = 0;

  /** Observable of the timestamp when last message was received */
  private _lastMessageAt$ = new BehaviorSubject<number>(0);
  lastMessageAt$ = this._lastMessageAt$.asObservable();

  /** Observable of relay status (connection, authentication, and ready state) */
  status$: Observable<RelayStatus>;

  /** An observable that emits the NIP-11 information document for the relay */
  information$: Observable<RelayInformation | null>;
  protected _nip11: RelayInformation | null = null;

  /** An observable that emits the icon URL for the relay, or the favicon.ico URL for the relay */
  icon$: Observable<string | undefined>;

  /** An observable that emits the NIP-11 name of the relay, or its URL until the information document loads */
  name$: Observable<string>;

  /** An observable that emits the limitations for the relay */
  limitations$: Observable<RelayInformation["limitation"] | null>;

  /** An array of supported NIPs from the NIP-11 information document */
  supported$: Observable<number[] | null>;

  /** An observable that emits when underlying websocket is opened */
  open$ = new Subject<Event>();

  /** An observable that emits when underlying websocket is closed */
  close$ = new Subject<CloseEvent>();

  /** An observable that emits when underlying websocket is closing due to unsubscribe or complete */
  closing$ = new Subject<void>();

  /** Tracks active req() operations by subscription ID */
  reqs$ = new ReqsSubject();

  // sync state
  get ready() {
    return this._ready$.value;
  }
  get connected() {
    return this.connected$.value;
  }
  get challenge() {
    return this.challenge$.value;
  }
  get notices() {
    return this.notices$.value;
  }
  get authenticated() {
    return this.authenticatedPubkeys.length > 0 || this.authenticationResponse?.ok === true;
  }
  get authentications() {
    return this.authentications$.value;
  }
  get authenticatedPubkeys() {
    return Object.entries(this.authentications$.value)
      .filter(([, state]) => state.response?.ok === true)
      .map(([pubkey]) => pubkey);
  }
  /** @deprecated use {@link authentications} instead */
  get authentication() {
    return this.authentication$.value;
  }
  /** @deprecated use {@link authenticatedPubkeys} instead */
  get authenticatedAs() {
    const pubkeys = this.authenticatedPubkeys;
    if (pubkeys.length > 0) return pubkeys[pubkeys.length - 1];
    return this.authenticated ? (this.authentication?.pubkey ?? null) : null;
  }
  /** @deprecated use {@link authentications} instead */
  get authenticationResponse() {
    return this.authenticationResponse$.value;
  }
  get information() {
    return this._nip11;
  }
  get lastMessageAt() {
    return this._lastMessageAt$.value;
  }
  get reqs() {
    return this.reqs$.value;
  }

  /** How long to wait for an OK message from the relay (default 10s) */
  eventTimeout = 10_000;
  /** How long to wait for a publish to complete (default 30s) */
  publishTimeout = 30_000;
  /** Whole logical COUNT request timeout (default 10s) */
  countTimeout = 10_000;

  /** How long to keep the connection alive after nothing is subscribed (default 30s) */
  keepAlive = 30_000;

  /** Enable/disable ping functionality (default false) */
  enablePing = false;
  /** How often to send pings in milliseconds (default 29000) */
  pingFrequency = 29_000;
  /** How long to wait for EOSE response in milliseconds (default 20000) */
  pingTimeout = 20_000;

  /** Default retry config for subscription() connection errors */
  subscriptionReconnect: RetryConfig;
  /** Default retry config for request() connection errors */
  requestReconnect: RetryConfig;
  /** Default retry config for publish() method */
  publishRetry: RetryConfig;

  /** Policy hook for unresponsive connections */
  protected onUnresponsive?: RelayOptions["onUnresponsive"];

  protected resetState() {
    // D-12/WR-02: read BEFORE the guarded clears below run, so the counts describe what is about to be
    // dropped rather than what has already been cleared. Makes the expected re-auth-per-reconnect
    // cycle legible as its own line instead of appearing as an unexplained disconnect. Uses
    // authenticatedPubkeys (filters on response?.ok === true), not a bare count of every entry in the
    // map: auth() inserts an entry with response: null the instant an AUTH is queued, so a bare
    // Object.keys(...).length also counts never-answered and rejected attempts as "authenticated
    // pubkeys" being dropped — a false positive in a line whose only job is to explain the re-auth cycle.
    const authenticatedCount = this.authenticatedPubkeys.length;
    const challengeHeld = this.challenge$.value !== null;
    // Count alone gates the line: a held challenge with nothing authenticated has no re-auth to explain.
    if (authenticatedCount > 0) {
      this.authLog(
        `Invalidating auth state on reset: dropping ${authenticatedCount} authenticated pubkey${authenticatedCount === 1 ? "" : "s"}${challengeHeld ? ", and the held challenge" : ""}`,
      );
    }

    // NOTE: only update the values if they need to be changed, otherwise this will cause an infinite loop
    if (this.challenge$.value !== null) this.challenge$.next(null);
    if (Object.keys(this.authentications$.value).length > 0) this.authentications$.next({});
    if (this.authenticationResponse$.value) this.authenticationResponse$.next(null);
    if (this.authentication$.value !== null) this.authentication$.next(null);
    if (this.notices$.value.length > 0) this.notices$.next([]);
  }

  /** An internal observable that is responsible for watching all messages and updating state, subscribing to it will trigger a connection to the relay */
  protected watchTower: Observable<never>;

  /** Long-lived state-watcher subscriptions created in the constructor (open/close/auth) */
  protected internalSubscriptions = new Subscription();

  /** The currently armed reconnect timer subscription, if any */
  protected reconnectSubscription: Subscription | null = null;

  /**
   * Fires when the relay is closed. Used to cancel the watchTower's keepAlive reset timer.
   * A ReplaySubject so a reset timer armed after close() is torn down immediately.
   */
  protected destroy$ = new ReplaySubject<void>(1);

  /**
   * Creates a relay connection with the given settings
   * @throws {RangeError} If noticeLimit is not a finite non-negative integer
   */
  constructor(
    public url: string,
    opts?: RelayOptions,
  ) {
    this.noticeLimit = opts?.noticeLimit ?? 100;
    if (!Number.isFinite(this.noticeLimit) || !Number.isInteger(this.noticeLimit) || this.noticeLimit < 0)
      throw new RangeError("noticeLimit must be a finite non-negative integer");

    // Derive off the still-url-less this.log for `Relay:auth:<url>` — must precede the line below.
    this.authLog = this.log.extend("auth").extend(url);
    this.log = this.log.extend(url);

    // Set common options
    if (opts?.eventTimeout !== undefined) this.eventTimeout = opts.eventTimeout;
    if (opts?.publishTimeout !== undefined) this.publishTimeout = opts.publishTimeout;
    if (opts?.countTimeout !== undefined) this.countTimeout = opts.countTimeout;
    if (opts?.keepAlive !== undefined) this.keepAlive = opts.keepAlive;
    if (opts?.enablePing !== undefined) this.enablePing = opts.enablePing;
    if (opts?.pingFrequency !== undefined) this.pingFrequency = opts.pingFrequency;
    if (opts?.pingTimeout !== undefined) this.pingTimeout = opts.pingTimeout;
    if (opts?.onUnresponsive !== undefined) this.onUnresponsive = opts.onUnresponsive;

    // Set retry configs
    this.subscriptionReconnect = normalizeRetryConfig(opts?.subscriptionReconnect);
    this.requestReconnect = normalizeRetryConfig(opts?.requestReconnect);
    this.publishRetry = { ...DEFAULT_RETRY_CONFIG, ...(opts?.publishRetry ?? {}) };

    // Create an observable of successfully authenticated pubkeys
    this.authenticatedPubkeys$ = this.authentications$.pipe(
      map((auths) =>
        Object.entries(auths)
          .filter(([, state]) => state.response?.ok === true)
          .map(([pubkey]) => pubkey),
      ),
    );

    // Create an observable that tracks boolean authentication state
    // NOTE: also watch the deprecated authenticationResponse$ subject so writing to it directly keeps working
    this.authenticated$ = combineLatest([this.authenticatedPubkeys$, this.authenticationResponse$]).pipe(
      map(([pubkeys, response]) => pubkeys.length > 0 || response?.ok === true),
      distinctUntilChanged(),
    );

    // Create an observable that returns the most recently authenticated pubkey, or null otherwise
    this.authenticatedAs$ = combineLatest([this.authenticatedPubkeys$, this.authenticated$, this.authentication$]).pipe(
      map(([pubkeys, authenticated, authEvent]) => {
        if (pubkeys.length > 0) return pubkeys[pubkeys.length - 1];
        return authenticated && authEvent ? authEvent.pubkey : null;
      }),
    );

    /** Use the static method to create a new reconnect method for this relay */
    this.reconnectTimer = Relay.createReconnectTimer(url);

    // Subscribe to open and close events
    this.internalSubscriptions.add(
      this.open$.subscribe(() => {
        this.log("Connected");
        this.connected$.next(true);
        this.attempts$.next(0);
        this.error$.next(null);

        // Reset to clean state
        this.resetState();
      }),
    );
    this.internalSubscriptions.add(
      this.close$.subscribe((event) => {
        if (this.connected$.value) this.log("Disconnected");
        else this.log("Failed to connect");

        // Changed the connected state to false
        if (this.connected$.value) this.connected$.next(false);

        // Any AUTH still queued for the closed socket must not reach the next one
        this.connectionGeneration += 1;

        // Reset the state
        this.resetState();

        // Start the reconnect timer if the connection was not closed cleanly
        if (!event.wasClean) this.startReconnectTimer(event);
      }),
    );

    this.socket = webSocket({
      url,
      openObserver: this.open$,
      closeObserver: this.close$,
      closingObserver: this.closing$,
      WebSocketCtor: opts?.WebSocket,
    });
    this.router = new SocketRouter(this.socket);

    // Create an observable to fetch the NIP-11 information document
    this.information$ = defer(async () => {
      this.log("Fetching NIP-11 information document");
      const cache = opts?.informationCache;
      const cacheMs = opts?.informationCacheMs ?? DEFAULT_INFORMATION_CACHE_MS;
      const key = normalizeURL(this.url);

      if (cache && cacheMs > 0) {
        try {
          const cached = await cache.get(key);
          if (cached) return cached;
        } catch {
          // Continue with a network request when the cache is unavailable.
        }
      }

      const info = await Relay.fetchInformationDocument(this.url);
      if (info && cache && cacheMs > 0) {
        try {
          await cache.set(key, info, cacheMs);
        } catch {
          // Return the fetched document even when the cache cannot write it.
        }
      }
      return info;
    }).pipe(
      // if the fetch fails, return null
      catchError(() => of(null)),
      // update the internal state
      tap((info) => (this._nip11 = info)),
      // cache the result
      shareReplay(1),
    );
    this.limitations$ = this.information$.pipe(map((info) => (info ? info.limitation : null)));
    this.supported$ = this.information$.pipe(
      map((info) =>
        info && Array.isArray(info.supported_nips) ? info.supported_nips.filter((n) => typeof n === "number") : null,
      ),
    );
    this.icon$ = this.information$.pipe(
      map((info) => info?.icon || new URL("/favicon.ico", ensureHttpURL(this.url)).toString()),
    );

    // Show the URL without the protocol until the NIP-11 name loads
    const fallbackName = this.url.replace(/^wss?:\/\//, "").replace(/\/$/, "");
    this.name$ = this.information$.pipe(
      map((info) => info?.name?.trim() || fallbackName),
      startWith(fallbackName),
      distinctUntilChanged(),
    );

    // Create status$ observable by combining state observables
    this.status$ = combineLatest({
      url: of(this.url),
      connected: this.connected$,
      authenticated: this.authenticated$,
      authenticatedAs: this.authenticatedAs$,
      authenticatedPubkeys: this.authenticatedPubkeys$,
      authentications: this.authentications$,
      ready: this._ready$,
      challenge: this.challenge$.asObservable(),
    }).pipe(shareReplay(1));

    // Update the notices state
    const listenForNotice = this.socket.pipe(
      // listen for NOTICE messages
      filter((m) => Array.isArray(m) && m[0] === "NOTICE"),
      // pick the string out of the message
      map((m) => m[1]),
      // Use the public state so connection resets also clear the retained history.
      tap((notice) => {
        if (this.noticeLimit === 0) return;
        const notices = this.notices$.value;
        const start = Math.max(0, notices.length - this.noticeLimit + 1);
        this.notices$.next([...notices.slice(start), notice]);
      }),
    );

    // Update the challenge state
    const ListenForChallenge = this.socket.pipe(
      // listen for AUTH messages
      filter((message) => message[0] === "AUTH"),
      // pick the challenge string out
      map((m) => m[1]),
      // Update the challenge state
      tap((challenge) => {
        this.authLog(`Relay sent NIP-42 auth challenge: ${truncateForLog(challenge)}`);
        this.challenge$.next(challenge);
      }),
    );

    const allMessagesSubject = new Subject<any>();
    const listenForAllMessages = this.socket.pipe(
      tap((message) => {
        // Update the last message received at timestamp
        const now = Date.now();
        this.lastMessageReceivedAt = now;
        // Skip repeated timestamps so bursts of messages do not emit once per message
        if (now !== this._lastMessageAt$.value) this._lastMessageAt$.next(now);

        // Pass to the message subject
        allMessagesSubject.next(message);
      }),
    );

    // Create passive observables for messages and notices
    this.message$ = allMessagesSubject.asObservable();
    this.notice$ = this.message$.pipe(
      // listen for NOTICE messages
      filter((m) => Array.isArray(m) && m[0] === "NOTICE"),
      // pick the string out of the message
      map((m) => m[1]),
    );

    // Create ping health check observable
    const pingHealthCheck = this.connected$.pipe(
      // Switch based on connection state
      switchMap((connected) => {
        // Only run when connected and ping is enabled
        if (!connected || !this.enablePing) return NEVER;

        // Start timer that emits periodically
        return timer(this.pingFrequency, this.pingFrequency).pipe(
          // For each ping, create a dummy REQ and wait for EOSE
          mergeMap(() => {
            // Skip ping if we have received a message in the last pingFrequency milliseconds
            if (Date.now() - this.lastMessageReceivedAt < this.pingFrequency) return NEVER;

            // Generate unique ping ID for correlation
            const pingId = "ping:" + nanoid();
            this.send(["REQ", pingId, PING_FILTER]);

            // Wait for the EOSE or CLOSED response for this specific ping
            return this.message$.pipe(
              // Wait specifically for response to OUR ping
              filter((m) => Array.isArray(m) && (m[0] === "EOSE" || m[0] === "CLOSED") && m[1] === pingId),
              // Complete after first matching message received
              take(1),
              // Add timeout to detect unresponsive connections
              timeout({
                first: this.pingTimeout,
                with: () => {
                  // Determine action via policy hook (default: reconnect)
                  const now = Date.now();
                  const action =
                    this.onUnresponsive?.({
                      url: this.url,
                      lastMessageAt: this.lastMessageReceivedAt,
                      now,
                      attempts: this.attempts$.value,
                    }) ?? "reconnect";

                  const err = new Error(`Relay ping timeout after ${this.pingTimeout}ms`);

                  if (action === "reconnect") {
                    this.log("Relay connection has become unresponsive, triggering reconnect");
                    this.startReconnectTimer(err);
                  } else if (action === "close") {
                    this.log("Relay connection has become unresponsive, closing connection");
                    this.error$.next(err);
                    this.socket.complete();
                  } else {
                    // "ignore" - log but don't take action
                    this.log("Relay connection has become unresponsive (ignoring per policy)");
                  }

                  return NEVER;
                },
              }),
              // Close the ping subscription when done
              finalize(() => this.send(["CLOSE", pingId])),
            );
          }),
        );
      }),
      // Catch errors to prevent breaking the watchTower
      catchError(() => NEVER),
    );

    // A single shared watcher for the socket. Its created once (outside of the switchMap below) so
    // that re-subscribing within the keepAlive window rejoins the SAME watcher instead of creating
    // a duplicate one (which would process every relay message multiple times)
    const watchers = merge(listenForAllMessages, listenForNotice, ListenForChallenge, pingHealthCheck).pipe(
      // Never emit any values
      ignoreElements(),
      // Start the reconnect timer if the connection has an error.
      // NOTE: this must be upstream of the share so it still observes the error when all
      // subscribers have already been torn down by the same error. Completing (instead of
      // switching to NEVER) resets the share so the next subscription makes a fresh connection
      catchError((error) => {
        const converted = toConnectionError(error, this.url);
        this.startReconnectTimer(converted instanceof Error ? converted : new Error("Connection error"));
        return EMPTY;
      }),
      // Keep the connection alive for keepAlive ms after the last subscriber leaves, cancelled when the relay is closed
      share({ resetOnRefCountZero: () => timer(this.keepAlive).pipe(takeUntil(this.destroy$)) }),
    );

    // Merge all watchers
    this.watchTower = this.ready$.pipe(
      // Only start the watch tower if the relay is ready
      switchMap((ready) => (ready ? watchers : NEVER)),
      // There should only be a single watch tower
      share(),
    );
  }

  /** Set ready = false and start the reconnect timer */
  protected startReconnectTimer(error: Error | CloseEvent) {
    if (!this.ready) return;

    this._ready$.next(false);
    // Count recovery attempts here because socket errors (including constructor
    // failures) may not emit close. The ready guard deduplicates error + close
    // while recovery is pending, including reentrant error observers.
    this.attempts$.next(this.attempts$.value + 1);
    this.error$.next(error instanceof Error ? error : new Error("Connection error"));

    // Cancel any previously armed reconnect timer before arming a new one
    this.reconnectSubscription?.unsubscribe();
    this.reconnectSubscription = this.reconnectTimer(error, this.attempts$.value)
      .pipe(take(1))
      .subscribe(() => {
        this.reconnectSubscription = null;
        this._ready$.next(true);
      });
  }

  /** Whether a specific pubkey (or all of an array of pubkeys) is authenticated on the connection */
  isAuthenticated(pubkeys: string | string[]): boolean {
    const required = Array.isArray(pubkeys) ? pubkeys : [pubkeys];
    return required.every((pubkey) => this.authentications$.value[pubkey]?.response?.ok === true);
  }

  /** An observable that emits whether a specific pubkey (or all of an array of pubkeys) is authenticated */
  authenticatedFor$(pubkeys: string | string[]): Observable<boolean> {
    const required = Array.isArray(pubkeys) ? pubkeys : [pubkeys];
    return this.authentications$.pipe(
      map((auths) => required.every((pubkey) => auths[pubkey]?.response?.ok === true)),
      distinctUntilChanged(),
    );
  }

  /** Convert an auth requirement into an observable of whether it is satisfied */
  protected authSatisfied$(requirement: AuthRequirement): Observable<boolean> {
    if (typeof requirement === "boolean") return this.authenticated$;
    return this.authenticatedFor$(requirement);
  }

  /**
   * Compute the pubkeys not yet authenticated for an {@link AuthRequirement}, for {@link RelayAuthContext.missingPubkeys}.
   * `true` returns null (any authenticated user satisfies it, so no specific pubkeys are "missing").
   * A single pubkey returns an empty array when already authenticated, a one-element array otherwise.
   * An array returns only the entries `isAuthenticated` reports false for.
   */
  protected missingPubkeysFor(requirement: AuthRequirement): string[] | null {
    if (typeof requirement === "boolean") return null;
    if (typeof requirement === "string") return this.isAuthenticated(requirement) ? [] : [requirement];
    return requirement.filter((pubkey) => !this.isAuthenticated(pubkey));
  }

  /**
   * D-08: compute the pubkeys that currently satisfy an {@link AuthRequirement} — the join key an
   * operation track hangs its "now waiting for …" line off. `true` is satisfied by any authenticated
   * pubkey, so the whole current set is returned wholesale. A string or array requirement returns only
   * the required pubkeys that are already authenticated.
   */
  protected satisfiedPubkeysFor(requirement: AuthRequirement): string[] {
    if (typeof requirement === "boolean") return this.authenticatedPubkeys;
    const required = Array.isArray(requirement) ? requirement : [requirement];
    return required.filter((pubkey) => this.isAuthenticated(pubkey));
  }

  /** Assemble the {@link RelayAuthContext} passed to a caller's `onAuthRequired` handler (RAUTH-01) */
  protected buildAuthContext(
    request: RelayAuthWireRequest,
    requirement: AuthRequirement,
    reason: string,
  ): Omit<RelayAuthContext, "signal"> {
    return {
      relay: this,
      url: this.url,
      challenge: this.challenge,
      request,
      requirement,
      missingPubkeys: this.missingPubkeysFor(requirement),
      reason,
    };
  }

  /**
   * Returns the shared `authRetry` operator configured from an operation's auth options.
   * `AuthRequiredError` triggers an auth phase, and the three terminal auth errors are what it gives up with.
   */
  protected authRetryOperator<T extends unknown = unknown>(
    describeRequest: () => RelayAuthWireRequest,
    opts: RelayAuthOptions | undefined,
    gate: AuthPhaseGate,
    isProgress: ProgressPredicate<T>,
    counter?: { consecutive: number },
    phases?: SharedAuthPhases,
  ): MonoTypeOperatorFunction<T> {
    const waitForAuth = opts?.waitForAuth ?? true;
    const authTimeout = opts?.authTimeout ?? 30_000;
    const authRetries = opts?.authRetries ?? 1;

    // SEND/LISTEN INVARIANT (13-10, CR-02/CR-03): a call site piping through this operator must build its send side
    // effect and its listen chain together inside one per-attempt defer. A synchronous onAuthRequired handler drives
    // the resubscribe from inside the dispatch that delivered auth-required. The error has reset every default share()
    // on its path by then, but retry's teardown only reaches back to the nearest share(), so a send or listen chain
    // hoisted to call scope could be reused by the resend while its reply is never observed.
    return authRetry<T>({
      counter,
      phases,
      waitForAuth,
      onAuthRequired: opts?.onAuthRequired,
      authTimeout,
      authRetries,
      isProgress,
      authRequiredReason: (error) => (error instanceof AuthRequiredError ? error.reason : undefined),
      // A thunk, not a value: req()'s filters can change over the life of the subscription, so the
      // summary must describe the request as it stood when the relay refused it, not as it stands now.
      buildContext: (reason) => this.buildAuthContext(describeRequest(), waitForAuth, reason),
      authSatisfied$: (requirement) => this.authSatisfied$(requirement),
      satisfiedPubkeys: () => this.satisfiedPubkeysFor(waitForAuth),
      gate,
      log: this.authLog,
      errors: {
        exhausted: (reason) => new AuthRequiredError(reason),
        handler: (reason, cause) => new AuthHandlerError(reason, cause),
        timeout: (reason) => new AuthTimeoutError(reason),
      },
    });
  }

  /** Wait for the relay to be ready to accept connections */
  protected waitForReady<T extends unknown = unknown>(source: Observable<T>): Observable<T> {
    // Convert socket error events so callers get a readable Error. Not catchError, which tears down the source
    // before forwarding the error and would clear request state that error handlers still read
    const observable = new Observable<T>((observer) =>
      source.subscribe({
        next: (value) => observer.next(value),
        error: (error) => observer.error(toConnectionError(error, this.url)),
        complete: () => observer.complete(),
      }),
    );

    // Don't wait if the relay is already ready
    if (this.ready) return observable;
    else
      return this.ready$.pipe(
        // wait for ready to be true
        filter((ready) => ready),
        // complete after the first value so this does not repeat
        take(1),
        // switch to the observable
        switchMap(() => observable),
      );
  }

  multiplex<T>(open: () => any, close: () => any, filter: (message: any) => boolean): Observable<T> {
    return this.socket.multiplex(open, close, filter);
  }

  /** Send a message to the relay */
  send(message: any) {
    this.socket.next(message);
  }

  /**
   * Create a REQ observable that emits OPEN, EVENT, EOSE, and CLOSED messages.
   *
   * `resubscribe` only repeats after the relay sends a clean CLOSED message for this REQ.
   * `reconnect` only retries connection errors and does not retry relay CLOSED errors.
   */
  req(filters: FilterInput, opts?: RelayReqOptions): Observable<RelayReqMessage> {
    const id = opts?.id ?? nanoid();

    // CR-02: customRepeatOperator's condition callback (below) is read AFTER the auth retry boundary,
    // once the attempt chain constructed inside the defer below has fully completed — by which point no
    // attempt-scoped local survives. Each attempt writes its own outcome into this call-scoped holder, so
    // the condition callback always observes the most recently completed attempt's result.
    // A thunk (not a value) since this REQ's filters can change over the life of the subscription —
    // the wire request handed to onAuthRequired must describe the filters as they stood when the relay
    // refused them. Filters are already tracked at the send site (this.reqs$), so no new bookkeeping.
    const describeRequest = (): RelayAuthWireRequest => ({ verb: "REQ", id, filters: this.reqs$.get(id) ?? [] });

    return defer(() => {
      // Resolve function inputs per cold interaction. Factory side effects and failures therefore occur
      // on subscription, and share() resets construct fresh filter state instead of reusing stale input.
      const resolved = typeof filters === "function" ? filters(this) : filters;
      const input = (isObservable(resolved) ? resolved : merge(of(resolved), NEVER)).pipe(
        map((value) => (Array.isArray(value) ? value : [value])),
      );
      const filtersComplete = input.pipe(ignoreElements(), endWith(true));

      // CR-02: one auth attempt owns one send and one terminating listen chain, both constructed fresh
      // on every subscription to this defer — including the internal resubscription the shared auth
      // operator drives from inside its own CLOSED dispatch when a synchronous onAuthRequired handler
      // resolves the auth phase synchronously. Nothing that completes on the auth-required refusal is
      // hoisted above this defer, so a synchronous resubscribe can never rejoin a still-connected
      // share() and silently skip the resend (mirrors event()'s 13-05 send/listen split).

      // Track whether the relay already sent CLOSED so we skip the redundant client CLOSE. Attempt-scoped
      // (CR-02): a stale value carried over from a prior attempt would send a redundant CLOSE for a REQ
      // the relay already closed, or skip the CLOSE for this attempt's own still-open REQ.
      let relayClosedSub = false;

      // Create an observable that filters responses from the relay to just the ones for this REQ.
      // Per-attempt: a fresh chain, so a resend after an auth-required refusal always registers its own
      // socket filters and its own inclusive takeWhile rather than rejoining a chain that already
      // completed for the previous attempt.
      const messages: Observable<RelayReqMessage> = this.router.route("sub", id).pipe(
        filter((m) => m[0] === "EVENT" || m[0] === "CLOSED" || m[0] === "EOSE"),
        // Map NIP-01 messages to RelayReqMessage
        map<any, RelayReqMessage>((m) => {
          if (m[0] === "EVENT" && typeof m[2] === "object")
            return { type: "EVENT", from: this.url, id: m[1], event: m[2] } satisfies RelayReqEventMessage;
          if (m[0] === "CLOSED")
            return { type: "CLOSED", from: this.url, id: m[1], reason: m[2] ?? "" } satisfies RelayReqClosedMessage;
          // EOSE
          return { type: "EOSE", from: this.url, id: m[1] } satisfies RelayReqEoseMessage;
        }),
        // Throw a typed error for a prefixed CLOSED. Auth-required throws AuthRequiredError, which the high-level
        // auth operator retries. Mark relay-closed first so teardown never sends a redundant CLOSE
        map<RelayReqMessage, RelayReqMessage>((m) => {
          if (m.type === "CLOSED") {
            relayClosedSub = true;

            // Check the auth-required prefix directly so the refusal is logged before throwing
            if (m.reason.startsWith(AUTH_REQUIRED_PREFIX)) {
              this.authLog(
                `Relay refused ${describeWireRequest(describeRequest())} — authentication required: ${truncateForLog(m.reason)}`,
              );
              throw new AuthRequiredError(m.reason);
            }

            const error = parseClosedError(m.reason);
            if (error) throw error;
          }
          return m;
        }),
        // Complete the stream on an unprefixed CLOSED, emitting it last (inclusive)
        takeWhile((m) => m.type !== "CLOSED", true),
        // Singleton within this attempt only (prevents the switchMap below and the takeUntil notifier
        // from registering two separate socket filters for the same attempt)
        share(),
      );

      // Create an observable that controls sending the filters and closing the REQ. Per-attempt: this
      // send side effect always re-runs when this defer's factory runs, independent of any share()
      // reset timing — the fix for CR-02's "REQ never written to the socket at all" symptom.
      let sentParentRequest = false;
      const closeParentRequest = () => {
        if (sentParentRequest && !relayClosedSub) this.socket.next(["CLOSE", id]);
        sentParentRequest = false;
        this.reqs$.delete(id);
      };

      const control = input.pipe(
        switchMap((inputFilters) => {
          // NIP-01: a filter with an empty list matches no events, so it is never sent to the relay
          const requested = inputFilters.filter((candidate) => !isNeverMatchingFilter(candidate));

          const nativeAnd = this.information?.supported_nips?.includes(91);
          const filters = nativeAnd ? requested : requested.map(buildWireFilter);
          const open = { type: "OPEN", id, filters, from: this.url } satisfies RelayReqOpenMessage;
          relayClosedSub = false;

          // Nothing can match, so answer like a relay with no events: EOSE, then stay open for new filters.
          // The EOSE is async so every consumer sees OPEN first, as it would with a real relay
          if (requested.length === 0) {
            closeParentRequest();

            const eose = { type: "EOSE", id, from: this.url } satisfies RelayReqEoseMessage;
            return concat(scheduled([eose], asapScheduler), NEVER).pipe(startWith(open));
          }

          if (
            !nativeAnd &&
            requested.length > 1 &&
            requested.some(hasAndTags) &&
            requested.some((f) => f.search !== undefined)
          ) {
            closeParentRequest();
            return this.splitSearchRequest(requested, id).pipe(startWith(open));
          }

          sentParentRequest = true;
          this.socket.next(["REQ", id, ...filters]);
          this.reqs$.set(id, filters);

          const matcher = requested.some(hasAndTags) ? compileFilters(requested) : undefined;
          return messages.pipe(
            filter((message) => message.type !== "EVENT" || !matcher || matcher(message.event)),
            startWith(open),
          );
        }),
        takeWhile((message) => message.type !== "CLOSED", true),
        finalize(closeParentRequest),
      );

      // Start the watch tower with this attempt's observables. Deliberately NOT share()'d here (CR-02):
      // the returned pipe's own share() (below) already dedupes downstream subscribers and sits outside
      // the auth retry boundary where it belongs; a share() on this attempt-scoped observable would
      // reintroduce the same reentrancy race this restructuring removes.
      const observable = merge(this.watchTower, control).pipe(
        takeWhile((message) => message.type !== "CLOSED", true),
        // Complete when messages completes (e.g. unprefixed CLOSED = graceful relay close)
        takeUntil(messages.pipe(ignoreElements(), endWith(true))),
        // Complete the subscription when the input is completed
        takeUntil(filtersComplete),
        // mark events as from relays
        tap((message) => {
          if (message.type === "EVENT") addSeenRelay(message.event, this.url);
        }),
      );

      return this.waitForReady(observable);
    }).pipe(share());
  }

  private splitSearchRequest(filters: Filter[], id: string): Observable<RelayReqMessage> {
    // Only the relay can evaluate search. Give each search predicate its own response stream.
    const groups = filters.filter((f) => f.search !== undefined).map((f) => [f]);
    const localFilters = filters.filter((f) => f.search === undefined);
    if (localFilters.length) groups.push(localFilters);

    const ended = new Set<string>();
    const seen = new Set<string>();
    return merge(...groups.map((group) => this.req(group))).pipe(
      filter((message) => {
        if (message.type === "OPEN") return false;
        if (message.type === "EOSE") {
          if (ended.has(message.id)) return false;
          ended.add(message.id);
          return ended.size === groups.length;
        }
        if (message.type === "EVENT") {
          if (seen.has(message.event.id)) return false;
          seen.add(message.event.id);
        }
        return true;
      }),
      map((message) => ({ ...message, id })),
    );
  }

  /** Compose fresh raw REQ attempts while retaining lifecycle messages for high-level consumers. */
  [RELAY_REQ_LIFECYCLE](
    filters: FilterInput,
    opts?: RelaySubscriptionOptions,
    gate = new AuthPhaseGate(),
  ): Observable<RelayReqMessage> {
    const id = opts?.id ?? nanoid();
    const repeatAfterClosed = { value: false };
    const authCounter = { consecutive: 0 };
    const describeRequest = (): RelayAuthWireRequest => ({ verb: "REQ", id, filters: this.reqs$.get(id) ?? [] });
    const attempt = defer(() => {
      repeatAfterClosed.value = false;
      return this.req(filters, { id }).pipe(
        tap((message) => {
          repeatAfterClosed.value = message.type === "CLOSED";
        }),
      );
    });
    return attempt.pipe(
      this.authRetryOperator<RelayReqMessage>(describeRequest, opts, gate, isReqProgress, authCounter),
      this.customConnectionRetryOperator(opts?.reconnect),
      this.customRepeatOperator(opts?.resubscribe, () => repeatAfterClosed.value),
    );
  }

  /** Creates a one-shot NIP-45 COUNT request that emits a single response */
  count(requested: Filter | Filter[], id = nanoid(), opts?: RelayCountOptions): Observable<RelayCountResponse> {
    // NIP-01: a filter with an empty list matches no events, so it is never sent to the relay
    const matchable = (Array.isArray(requested) ? requested : [requested]).filter(
      (candidate) => !isNeverMatchingFilter(candidate),
    );
    if (matchable.length === 0) return of({ count: 0 });

    // NIP-91: AND tag values are also sent as OR tag values, relays without NIP-91 will count the OR superset
    const filters = matchable.map(buildWireFilter);

    // D-04: count owns both the auth operator and its own clock in this one method, unlike
    // request()/req() — nothing needs threading via AUTH_PHASE_GATE. Call-scoped: one gate spans every
    // attempt of this count() call, which is what lets suspendableTimeout suspend its clock across
    // every auth phase rather than resetting per attempt.
    const gate = new AuthPhaseGate();
    const authCounter = { consecutive: 0 };

    // A thunk describing the wire request this COUNT sent, for the shared operator's onAuthRequired context.
    const describeRequest = (): RelayAuthWireRequest => ({
      verb: "COUNT",
      id,
      filters,
    });

    // D-04/D-09: the shared auth-retry operator drives the whole read auth phase. RAUTH-02: no
    // pre-block here — the COUNT is sent immediately regardless of any other operation's auth state.
    // COUNT responses carry no bookkeeping value of their own, so every response is real progress.
    const authOperator = this.authRetryOperator<RelayCountResponse>(
      describeRequest,
      opts,
      gate,
      () => true,
      authCounter,
    );

    return defer(() => {
      // CR-03: mirrors req()'s CR-02 fix — one auth attempt owns one send and one terminating listen
      // chain, both constructed fresh on every subscription to this defer, including the internal
      // resubscription the shared auth operator drives from inside its own CLOSED dispatch when a
      // synchronous onAuthRequired handler resolves the auth phase synchronously. Nothing that
      // completes on the auth-required refusal is hoisted above this defer, so a synchronous resubscribe
      // always reaches a live listen chain instead of rejoining one that already terminated (mirrors
      // event()'s 13-05 and req()'s 13-09 send/listen splits).

      let transportClose: CloseEvent | undefined;
      const closeSubscription = this.close$.subscribe((event) => (transportClose = event));

      // Create an observable that filters responses from the relay to just the ones for this COUNT.
      // Per-attempt: a fresh chain, so a resend after an auth-required refusal always registers its own
      // socket filters and its own inclusive takeWhile rather than rejoining a chain that already
      // completed for the previous attempt.
      const messages: Observable<RelayCountResponse> = this.router.route("sub", id).pipe(
        filter((m) => m[0] === "COUNT" || m[0] === "CLOSED"),
        // Parse a COUNT response, or throw a typed error for a CLOSED. Auth-required throws AuthRequiredError, which
        // the auth operator retries; its prefix is checked directly so the refusal is logged and flagged first
        map<any, RelayCountResponse>((m) => {
          if (m[0] === "COUNT") return parseRelayCountResponse(m[2]);

          const reason = m[2] ?? "";

          if (reason.startsWith(AUTH_REQUIRED_PREFIX)) {
            this.authLog(
              `Relay refused ${describeWireRequest(describeRequest())} — authentication required: ${truncateForLog(reason)}`,
            );
            throw new AuthRequiredError(reason);
          }

          throw parseClosedError(reason) ?? new RelayClosedError(reason);
        }),
        // Singleton within this attempt only
        share(),
      );

      // Send the COUNT message and listen for response. Per-attempt: this send side effect always
      // re-runs when this defer's factory runs, independent of any share() reset timing — the fix for
      // CR-03's "resend never reaches a live listen chain" symptom.
      // NIP-45 queries do not create live subscriptions, so teardown needs no CLOSE message.
      const control = defer(() => {
        // Send the COUNT message when subscription starts
        opts?.onSent?.();
        this.socket.next(["COUNT", id, ...filters]);

        return messages;
      });

      const countObservable = merge(this.watchTower, control).pipe(
        // Complete when the socket stops delivering this COUNT's messages, since the watch tower never completes
        takeUntil(messages.pipe(ignoreElements(), endWith(true))),
      );

      return this.waitForReady(countObservable).pipe(
        // A clean socket completion before COUNT is still a failed request. Convert it before the
        // reconnect operator so callers receive a typed terminal error instead of EmptyError (or a
        // value-less successful completion), and so this application-level failure is not retried.
        defaultIfEmpty(null),
        mergeMap((response) =>
          response !== null
            ? of(response)
            : timer(0).pipe(
                mergeMap(() =>
                  throwError(() =>
                    transportClose && !transportClose.wasClean
                      ? transportClose
                      : new RelayCountResponseError("COUNT completed without a response"),
                  ),
                ),
              ),
        ),
        finalize(() => closeSubscription.unsubscribe()),
      );
    }).pipe(
      authOperator,
      this.customRetryOperator(
        opts?.retries ?? opts?.reconnect ?? true,
        this.publishRetry,
        isReconnectableTransportError,
      ),
      // Complete on the first (genuine) COUNT response (COUNT responses are single-shot)
      take(1),
      // D-01: one configurable whole-logical-request deadline spans readiness, retry and backoff.
      // countTimeout defaults to 10 seconds, suspends during auth, and expires terminally outside retry.
      opts?.timeout === false
        ? identity
        : suspendableTimeout<RelayCountResponse>(
            opts?.timeout === true ? this.countTimeout : (opts?.timeout ?? this.countTimeout),
            gate,
            {
              firstWhen: () => true,
              with: () => throwError(() => new RelayCountTimeoutError(this.url)),
            },
          ),
      share(),
    );
  }

  /** Shared readiness-aware one-frame/one-matching-OK exchange for EVENT and AUTH. */
  private eventExchange(
    event: NostrEvent,
    verb: "EVENT" | "AUTH",
    beforeSend?: () => void,
  ): Observable<PublishResponse> {
    // D-01: each subscription creates one fresh listener and one write. Readiness is outside this
    // defer, so the fixed reply clock begins only after the socket is ready and the frame is written.
    return this.waitForReady(
      defer(() => {
        const messages = this.router.route("ok", event.id).pipe(
          map((m): PublishResponse => {
            const ok = m[2] as boolean;
            const message = m[3] as string;
            return {
              ok,
              message,
              from: this.url,
              ...(ok ? {} : { error: new RelayEventVerdictError(message) }),
            };
          }),
          take(1),
          timeout({ first: this.eventTimeout, with: () => throwError(() => new RelayEventTimeoutError(this.url)) }),
          share(),
        );

        const control = defer(() => {
          // Last chance to refuse a frame that became stale while it waited for its turn or for readiness
          beforeSend?.();

          if (verb === "AUTH") this.authLog(`Sending AUTH event for pubkey ${event.pubkey}`);
          this.socket.next([verb, event]);
          return messages;
        });

        return merge(this.watchTower, control).pipe(takeUntil(messages.pipe(ignoreElements(), endWith(true))), take(1));
      }),
    );
  }

  /** Send one EVENT frame and observe its matching OK response. */
  event(event: NostrEvent): Observable<PublishResponse> {
    return this.eventExchange(event, "EVENT").pipe(
      map((response) => {
        if (!response.ok && response.message?.startsWith(AUTH_REQUIRED_PREFIX)) {
          this.authLog(
            `Relay refused ${describeWireRequest({ verb: "EVENT", event })} — authentication required: ${truncateForLog(response.message)}`,
          );
          throw new AuthRequiredError(response.message);
        }
        return response;
      }),
    );
  }

  /** Create a cancellable AUTH exchange and update authentication state only while it remains subscribed. */
  private authExchange(event: NostrEvent, cancel$: Observable<unknown> = NEVER): Observable<PublishResponse> {
    const authEvent = event as KnownEvent<kinds.ClientAuth>;
    const attempt = Symbol("AUTH attempt");
    this.authAttemptTokens.set(event.pubkey, attempt);
    this.latestAuthAttempt = attempt;

    // The connection and challenge this AUTH was created for; it must not be sent once either changes
    const generation = this.connectionGeneration;
    const challenge = this.challenge;
    const assertFresh = () => {
      const reconnected = this.connectionGeneration !== generation;
      const challengeChanged = challenge !== null && this.challenge !== challenge;
      if (!reconnected && !challengeChanged) return;

      this.authLog(
        `Withholding AUTH for ${event.pubkey}: ${reconnected ? "the connection was replaced" : "the challenge changed"} while it was queued`,
      );
      throw new RelayAuthChallengeStaleError(this.url);
    };

    // Save the authentication event (deprecated mirror of the most recent AUTH attempt)
    this.authentication$.next(authEvent);

    // Record the pending AUTH attempt keyed by pubkey (re-insert so key order reflects recency).
    // An identity the relay already accepted on this connection stays in place until a reset.
    const { [event.pubkey]: existing, ...rest } = this.authentications$.value;
    if (existing?.response?.ok !== true)
      this.authentications$.next({ ...rest, [event.pubkey]: { event: authEvent, response: null } });

    // D-10/WR-03: the "Sending AUTH event" line itself lives inside eventExchange()'s control defer (the
    // actual write side effect, guarded to the AUTH-verb path), not here — logging it here fired even
    // when a reconnect was armed and waitForReady deferred the write indefinitely, so the line was
    // sometimes not a statement of fact. The fixed AUTH route reaches that defer for every caller of
    // auth() (including one who signed their own AUTH event and called auth() directly), so nothing is
    // lost by moving it.
    let releaseTurn!: () => void;
    const turn = new Promise<void>((resolve) => (releaseTurn = resolve));
    const previous = this.authEventQueues.get(event.id) ?? Promise.resolve();
    const tail = previous.catch(() => {}).then(() => turn);
    this.authEventQueues.set(event.id, tail);
    void tail.then(() => {
      if (this.authEventQueues.get(event.id) === tail) this.authEventQueues.delete(event.id);
    });

    return from(previous.catch(() => {})).pipe(
      takeUntil(cancel$),
      switchMap(() =>
        this.eventExchange(event, "AUTH", assertFresh).pipe(
          takeUntil(cancel$),
          tap((result) => {
            // A verdict from a replaced connection says nothing about the current one
            if (this.connectionGeneration === generation) {
              if (this.shouldRecordAuthResult(event.pubkey, attempt, result))
                this.authentications$.next({
                  ...this.authentications$.value,
                  [event.pubkey]: { event: authEvent, response: result },
                });
              if (this.latestAuthAttempt === attempt) this.authenticationResponse$.next(result);
            }

            // D-09: the connection track's result line — the relay's own OK message carried verbatim (only
            // bounded) as the "why", joined to the challenge/signing/sent lines above by the full pubkey.
            this.authLog(
              `Relay ${result.ok ? "accepted" : "rejected"} AUTH for ${event.pubkey}: ${truncateForLog(result.message)}`,
            );
          }),
        ),
      ),
      finalize(() => releaseTurn()),
    );
  }

  /** Decides whether an AUTH verdict may update a pubkey's keyed state without erasing an accepted identity */
  private shouldRecordAuthResult(pubkey: string, attempt: symbol, result: PublishResponse): boolean {
    // Any acceptance on this connection is real, even when a newer attempt for the pubkey is still pending
    if (result.ok) return true;

    // A rejection must not erase an identity the relay already accepted on this connection
    const alreadyAccepted = this.authentications$.value[pubkey]?.response?.ok === true;
    if (alreadyAccepted) return false;

    // An older rejection must not overwrite the pending state of a newer attempt
    return this.authAttemptTokens.get(pubkey) === attempt;
  }

  /** Send an AUTH message. Can be called multiple times with events from different pubkeys to authenticate multiple users */
  auth(event: NostrEvent): Promise<PublishResponse> {
    return lastValueFrom(this.authExchange(event));
  }

  /** Negentropy sync event ids with the relay and an event store */
  negentropy(
    store: NegentropyReadStore | SyncPair[],
    filter: Filter,
    opts?: NegentropyOptions,
  ): Observable<NegentropyRound> {
    // NIP-01: a filter with an empty list matches no events, so there is nothing to reconcile
    if (isNeverMatchingFilter(filter)) return EMPTY;

    const id = opts?.id ?? nanoid();
    const interaction = defer(async () => {
      if ((await this.getSupported())?.includes(77) === false) throw new Error("Relay does not support NIP-77");
      return Array.isArray(store) ? buildStorageVector(store) : buildStorageFromFilter(store, filter);
    }).pipe(
      // NIP-91: AND tag values are also sent as OR tag values so relays without NIP-91 reconcile a superset
      switchMap((storage) => negentropySync(storage, this.socket, buildWireFilter(filter), { ...opts, id })),
      catchError((error) => {
        if (error instanceof Error && error.name === "NegentropyError") {
          const parsed = parseClosedError(error.message);
          if (parsed) return throwError(() => parsed);
        }
        return throwError(() => error);
      }),
    );
    return this.waitForReady(interaction).pipe(share());
  }

  /** Authenticate with bounded challenge acquisition, signing, freshness checks, and one raw AUTH verdict. */
  authenticate(signer: AuthSigner, opts?: RelayAuthenticateOptions): Promise<PublishResponse> {
    return (async () => {
      const signal = opts?.signal;
      const retries = opts?.challengeRetries ?? 1;
      if (!Number.isFinite(retries) || !Number.isInteger(retries) || retries < 0)
        throw new RangeError("challengeRetries must be a finite non-negative integer");
      if (opts?.timeout !== undefined && opts.timeout !== false && (!Number.isFinite(opts.timeout) || opts.timeout < 0))
        throw new RangeError("timeout must be false or a finite non-negative duration");
      const cancel$ = new Subject<void>();
      let abandoned = false;
      let timeoutId: ReturnType<typeof setTimeout> | undefined;
      let removeAbort = () => {};
      let rejectCancellation!: (reason: unknown) => void;
      const cancellation = new Promise<never>((_, reject) => (rejectCancellation = reject));

      const abortReason = () => {
        if (signal?.reason !== undefined) return signal.reason;
        return new DOMException("The operation was aborted", "AbortError");
      };
      const abandon = (reason: unknown, stage: "timeout" | "abort") => {
        if (abandoned) return;
        abandoned = true;
        this.authLog(`${stage === "timeout" ? "Timed out" : "Aborted"} AUTH operation`);
        rejectCancellation(reason);
        cancel$.next();
        cancel$.complete();
      };

      if (signal) {
        const onAbort = () => abandon(abortReason(), "abort");
        signal.addEventListener("abort", onAbort, { once: true });
        removeAbort = () => signal.removeEventListener("abort", onAbort);
        if (signal.aborted) onAbort();
      }
      if (opts?.timeout !== false) {
        timeoutId = setTimeout(
          () => abandon(new RelayAuthChallengeTimeoutError(this.url), "timeout"),
          opts?.timeout ?? this.publishTimeout,
        );
      }

      const bounded = <T>(value: Promise<T>): Promise<T> => Promise.race([value, cancellation]);
      const waitForChallenge = async (): Promise<string> => {
        this.authLog("Waiting for NIP-42 authentication challenge");
        return bounded(
          firstValueFrom(
            merge(
              this.challenge$.pipe(filter((challenge): challenge is string => challenge !== null)),
              this.watchTower,
            ).pipe(takeUntil(cancel$), take(1)),
          ),
        );
      };

      try {
        let changes = 0;
        while (true) {
          const challenge = await waitForChallenge();
          if (abandoned) return await cancellation;

          this.authLog(`Signing AUTH event for challenge ${truncateForLog(challenge)}, waiting on signer`);
          const event = await bounded(
            Promise.resolve().then(() => signer.signEvent(makeAuthEvent(this.url, challenge))),
          );
          if (abandoned) return await cancellation;

          if (this.challenge !== challenge) {
            changes += 1;
            this.authLog(
              `AUTH challenge changed after signing; discarding candidate and re-signing (${changes}/${retries})`,
            );
            if (changes > retries) throw new RelayAuthChallengeChangedError(this.url);
            continue;
          }

          try {
            return await bounded(lastValueFrom(this.authExchange(event, cancel$)));
          } catch (error) {
            if (!(error instanceof RelayAuthChallengeStaleError)) throw error;

            // The candidate went stale while queued or waiting for readiness, so wait for a fresh challenge
            changes += 1;
            this.authLog(`Queued AUTH candidate went stale; re-signing (${changes}/${retries})`);
            if (changes > retries) throw new RelayAuthChallengeChangedError(this.url);
          }
        }
      } finally {
        abandoned = true;
        cancel$.next();
        cancel$.complete();
        removeAbort();
        if (timeoutId !== undefined) clearTimeout(timeoutId);
      }
    })();
  }

  /**
   * Classifier-supplied retry policy shared by the high-level publish and COUNT families.
   * Each caller supplies a positive allow-list; all other failures are re-thrown immediately.
   * The call-scoped auth counter persists across transient resubscriptions, enforcing the additive
   * `1 + authRetries + retries` EVENT-write bound.
   */
  protected customRetryOperator<T extends unknown = unknown>(
    times: undefined | boolean | number | RetryConfig,
    base?: RetryConfig,
    classifier: (error: unknown) => boolean = isRetryablePublishError,
  ): MonoTypeOperatorFunction<T> {
    if (times === false || times === undefined) return identity;

    const config: RetryConfig =
      typeof times === "number" ? { ...base, count: times } : times === true ? (base ?? {}) : { ...base, ...times };

    return retry({
      ...config,
      delay: (error, count) => {
        if (!classifier(error)) return throwError(() => error);

        if (typeof config.delay === "number") return timer(config.delay);
        if (typeof config.delay === "function") return config.delay(error, count);
        return of(null);
      },
    });
  }

  /** Internal operator for retrying connection failures without retrying relay CLOSED errors */
  protected customConnectionRetryOperator<T extends unknown = unknown>(
    times: undefined | boolean | number | RetryConfig,
    base?: RetryConfig,
  ): MonoTypeOperatorFunction<T> {
    if (times === false || times === undefined) return identity;

    const config: RetryConfig =
      typeof times === "number" ? { ...base, count: times } : times === true ? (base ?? {}) : { ...base, ...times };

    return retry({
      ...config,
      delay: (error, count) => {
        if (!isReconnectableTransportError(error)) return throwError(() => error);

        if (typeof config.delay === "number") return timer(config.delay);
        if (typeof config.delay === "function") return config.delay(error, count);
        return of(null);
      },
    });
  }

  /** Internal operator for creating the repeat() operator, optionally gated by a condition */
  protected customRepeatOperator<T extends unknown = unknown>(
    times: undefined | boolean | number | RepeatConfig | undefined,
    condition?: () => boolean,
  ): MonoTypeOperatorFunction<T> {
    if (times === false || times === undefined) return identity;

    const delay = (repeatCount: number) => {
      if (condition && !condition()) return EMPTY;

      if (typeof times === "object") {
        if (typeof times.delay === "number") return timer(times.delay);
        if (typeof times.delay === "function") return times.delay(repeatCount);
      }

      return of(null);
    };

    if (times === true) return repeat({ delay });
    else if (typeof times === "number") return repeat({ count: times, delay });
    else return repeat({ ...times, delay });
  }

  /**
   * Internal operator for creating a suspendable timeout() operator whose countdown does not advance
   * while `gate` is in an auth phase (D-15) — used by `publish()` so `publishTimeout` gets its full
   * budget for the real work once the auth phase closes, rather than racing `authTimeout`. Preserves
   * the same false/true/number semantics the prior bare-timeout helper had. Do NOT "simplify" this back
   * to a bare rxjs timeout(), which cannot pause. `firstWhen` is required (CR-01/WR-01) — the sole
   * caller states what counts as progress for its own stream shape; there is no permissive default.
   */
  protected customSuspendableTimeoutOperator<T extends unknown = unknown>(
    timeout: undefined | boolean | number,
    defaultTimeout: number,
    gate: AuthPhaseGate,
    firstWhen: ProgressPredicate<T>,
  ): MonoTypeOperatorFunction<T> {
    // Do nothing if disabled
    if (timeout === false) return identity;
    // If true default to defaultTimeout
    else if (timeout === true) return suspendableTimeout<T>(defaultTimeout, gate, { firstWhen });
    // Otherwise use the timeout value or default to defaultTimeout
    else return suspendableTimeout<T>(timeout ?? defaultTimeout, gate, { firstWhen });
  }

  /** Creates a persistent REQ that retries connection errors (default 3 retries) */
  subscription(filters: FilterInput, opts?: RelaySubscriptionOptions): Observable<RelaySubscriptionResponse> {
    return this[RELAY_REQ_LIFECYCLE](filters, {
      ...opts,
      reconnect: opts?.reconnect ?? this.subscriptionReconnect,
    }).pipe(
      // Filter for EOSE messages
      filter((message) => message.type === "EOSE" || message.type === "EVENT"),
      // Extract EOSE messages
      map((message) => (message.type === "EOSE" ? "EOSE" : message.event)),
      // Single subscription
      share(),
    );
  }

  /** Makes a single request that retries connection errors and completes on EOSE */
  request(filters: FilterInput, opts?: RelayRequestOptions): Observable<RelayRequestResponse> {
    // D-15: a dedicated gate for this operation's REQ, threaded into req() via the module-private
    // symbol key so this method's own operation clock (below) can suspend across req()'s auth phase
    const gate = new AuthPhaseGate();

    const req = this[RELAY_REQ_LIFECYCLE](
      filters,
      {
        ...opts,
        reconnect: opts?.reconnect ?? this.requestReconnect,
      },
      gate,
    );

    return req.pipe(
      // Add completion condition
      opts?.complete ? completeWhen(opts?.complete) : identity,
      // The request owns one whole-operation budget. Activity never resets or disarms it, while auth
      // phases suspend it so authTimeout remains the sole clock for authentication work.
      authSuspendableLifetime(opts?.timeout ?? 30_000, gate),
      // Complete when EOSE is received
      takeWhile((message) => message.type !== "EOSE"),
      // Filter only for event messages
      filter((message) => message.type === "EVENT"),
      // Extract event messages
      map((message) => message.event),
      // Single subscription
      share(),
    );
  }

  /** Publishes an event to the relay and retries when relay errors or responds with auth-required ( default 3 retries ) */
  publish(event: NostrEvent, opts?: PublishOptions): Promise<PublishResponse> {
    // D-07/D-15: all policy state is created once for this publish call. event() remains the raw,
    // readiness-aware one-attempt primitive and knows nothing about this gate or these options.
    const gate = new AuthPhaseGate();
    const authCounter = { consecutive: 0 };
    const describeRequest = (): RelayAuthWireRequest => ({ verb: "EVENT", event });
    const attempt = defer(() => this.event(event));

    return lastValueFrom(
      attempt.pipe(
        this.authRetryOperator<PublishResponse>(describeRequest, opts, gate, () => true, authCounter),
        // Retry the publish until it succeeds or the number of retries is reached. D-07: with
        // customRetryOperator's RelayClosedError skip, terminal auth failures are never retried here.
        this.customRetryOperator(opts?.retries ?? opts?.reconnect ?? true, this.publishRetry),
        // D-15: suspend publishTimeout across the auth phase so it does not run while waiting for auth,
        // and gets its full budget for the real work afterwards. PublishResponse carries no bookkeeping
        // value, so every response is real progress.
        this.customSuspendableTimeoutOperator(opts?.timeout, this.publishTimeout, gate, () => true),
      ),
    );
  }

  /** Negentropy sync events with the relay and an event store */
  sync(
    store: NegentropySyncStore,
    filters: Filter,
    direction: SyncDirection = SyncDirection.RECEIVE,
    opts?: RelaySyncOptions,
  ): Observable<SyncMessage> {
    const concurrency = opts?.concurrency ?? 4;
    if (!Number.isFinite(concurrency) || !Number.isInteger(concurrency) || concurrency <= 0)
      return throwError(() => new RangeError("concurrency must be a finite positive integer"));
    const batchSize = opts?.batchSize ?? 500;
    if (!Number.isFinite(batchSize) || !Number.isInteger(batchSize) || batchSize <= 0)
      return throwError(() => new RangeError("batchSize must be a finite positive integer"));

    // NIP-01: a filter with an empty list matches no events, so there is nothing to send or receive
    if (isNeverMatchingFilter(filters)) return EMPTY;

    const fromRelay = normalizeURL(this.url);

    const getEvents = async (ids: string[]) => {
      if (Array.isArray(store)) {
        const requested = new Set(ids);
        return store.filter((event) => requested.has(event.id));
      } else return store.getByFilters({ ids });
    };

    // RAUTH-08: extract the forwarded auth option set once so all three of the relay operations sync()
    // performs — the negentropy negotiation, the SEND-direction event() calls, and the RECEIVE-direction
    // req() — carry the same caller-supplied bounds, so a future added field cannot land on two of the
    // three sites instead of all three.
    const authOptions: RelayAuthOptions = {
      waitForAuth: opts?.waitForAuth,
      onAuthRequired: opts?.onAuthRequired,
      authTimeout: opts?.authTimeout,
      authRetries: opts?.authRetries,
    };
    const authGate = new AuthPhaseGate();
    const authPhases = new SharedAuthPhases();

    // Runs an auth phase when the relay refuses, then resubscribes. Each operation keeps its own consecutive
    // budget, while concurrent refusals join one shared phase so the handler runs once per wave
    const syncAuth = <T>(
      describeRequest: () => RelayAuthWireRequest,
      isProgress: ProgressPredicate<T>,
    ): MonoTypeOperatorFunction<T> =>
      this.authRetryOperator<T>(describeRequest, authOptions, authGate, isProgress, undefined, authPhases);

    // Writes to the caller's store if they gave a writable one, applied fresh per transfer for its own dedupe state
    const toStore: MonoTypeOperatorFunction<NostrEvent> = "add" in store ? mapEventsToStore(store) : identity;

    // One SEND transfer: write one event the relay is missing and report how it went
    const sendTask = (eventId: string): Observable<SyncMessage> =>
      // Read the event out of the store per subscription. The lookup stays async so a transfer promoted out of the
      // queue claims its slot before it writes, keeping in-flight work at the bound
      defer(() => getEvents([eventId])).pipe(
        // Swap the event for its write, or drop this transfer if the store no longer holds it
        mergeMap(([event]) =>
          !event
            ? EMPTY
            : defer(() => this.event(event)).pipe(
                // Run an auth phase if the relay refuses the event; the defer makes each retry write a fresh frame
                syncAuth<PublishResponse>(
                  () => ({ verb: "EVENT", event }),
                  () => true,
                ),
                // Wait for the relay's final verdict on this event
                last(),
                // Restate that verdict as the outcome message the caller sees
                map<PublishResponse, SyncMessage>((response) => {
                  if (!response.ok)
                    return {
                      type: "send-failed",
                      from: fromRelay,
                      event,
                      error: response.error ?? new RelayEventVerdictError(response.message ?? "Relay rejected event"),
                      response,
                    };

                  addSeenRelay(event, this.url);
                  return { type: "sent", from: fromRelay, event, response };
                }),
                // Report every other failure as an outcome so one bad event never ends the sync; a relay that closes
                // without an OK arrives here as last()'s EmptyError. Only terminal auth failures are rethrown
                catchError((error) =>
                  isTerminalAuthError(error)
                    ? throwError(() => error)
                    : of({ type: "send-failed", from: fromRelay, event, error } satisfies SyncMessage),
                ),
              ),
        ),
      );

    // NIP-91: relays without AND support reconcile the OR superset, so their extra events must not reach the store
    const syncMatcher = hasAndTags(filters) ? compileFilter(filters) : undefined;

    // One RECEIVE transfer: request a batch of events the local store is missing and report what came back
    const receiveTask = (ids: string[]): Observable<SyncMessage> =>
      // Defer so every subscription requests the batch under its own id and tracks its own arrivals
      defer(() => {
        const requestId = nanoid();
        const received = new Set<string>();

        const receiveFilter = buildReceiveFilter(filters, opts?.receiveFilter, ids);

        const receiveMatcher = hasAndTags(receiveFilter) ? compileFilter(receiveFilter) : undefined;
        const wireFilter = { ...receiveFilter };
        for (const key of Object.keys(wireFilter)) {
          if (key.startsWith("&")) delete wireFilter[key as `&${string}`];
        }

        const transfer$ = this.req(wireFilter, { id: requestId }).pipe(
          // Run an auth phase if the relay refuses the request, then send it again
          syncAuth<RelayReqMessage>(() => ({ verb: "REQ", id: requestId, filters: [wireFilter] }), isReqProgress),
          // The relay has nothing further for this id once it sends EOSE
          takeWhile((message) => message.type !== "EOSE"),
          // Keep only the events, dropping req()'s own OPEN bookkeeping message
          filter((message) => message.type === "EVENT"),
          // Unwrap the event out of its REQ message
          map((message) => message.event),
          // Remember which ids arrived so the ones a capped relay dropped can be requested again
          tap((event) => received.add(event.id)),
          // Drop events outside the sync filter's AND tags
          syncMatcher ? filter((event) => syncMatcher(event)) : identity,
          receiveMatcher ? filter((event) => receiveMatcher(event)) : identity,
          // Write it to the caller's store as it arrives, rather than batching until EOSE
          toStore,
          // Restate it as the outcome message the caller sees
          map((event) => ({ type: "received", from: fromRelay, event }) satisfies SyncMessage),
        );

        // Relays clamp a REQ to their max_limit, so request the missing ids again until a round makes no progress
        const retry$ = defer(() => {
          const missing = ids.filter((id) => !received.has(id));
          return missing.length > 0 && missing.length < ids.length ? receiveTask(missing) : EMPTY;
        });

        return concat(transfer$, retry$);
      });

    // Marks the relay as seen on the local events it already shares, since negentropy never transfers them
    const markSharedEvents = async (inventory: SyncPair[], localOnlyIds: Set<string>) => {
      const sharedIds = inventory.filter((pair) => !localOnlyIds.has(pair.id)).map((pair) => pair.id);
      if (sharedIds.length === 0) return;

      const sharedEvents = await getEvents(sharedIds);
      for (const event of sharedEvents) addSeenRelay(event, this.url);
    };

    // Negotiate which event ids each side is missing. Deferred so a transport reconnect starts a fresh negotiation
    // under a new id, while an auth retry inside syncAuth reuses this one
    return defer(() => {
      const id = nanoid();

      // Snapshot the local inventory so the shared ids are computed from exactly what was negotiated
      const inventory$ = Array.isArray(store) ? of(store) : from(loadSyncPairs(store, filters));

      return inventory$.pipe(
        switchMap((inventory) => {
          const localOnlyIds = new Set<string>();

          const rounds$ = this.negentropy(inventory, filters, { id }).pipe(
            // Run an auth phase if the relay refuses the negotiation, then reopen it under the same id
            syncAuth<NegentropyRound>(
              () => ({ verb: "NEG-OPEN", id, filter: buildWireFilter(filters) }),
              () => true,
            ),
            // Collect the ids only the local store has across every round
            tap(({ have }) => {
              for (const eventId of have) localOnlyIds.add(eventId);
            }),
          );

          // The negotiation only completes after its terminal round, so a failed or cancelled sync marks nothing
          const markShared$ = defer(() => markSharedEvents(inventory, localOnlyIds)).pipe(ignoreElements());

          return concat(rounds$, markShared$);
        }),
      );
    }).pipe(
      // Expand each round into its transfers: one per event to send, one per batch of ids to request. The two lanes
      // are interleaved so one direction cannot starve the other
      mergeMap(({ have, need }) =>
        interleave(
          direction & SyncDirection.SEND ? have.map(sendTask) : [],
          direction & SyncDirection.RECEIVE ? chunk(need, batchSize).map(receiveTask) : [],
        ),
      ),
      // Run transfers under one bound across both lanes, queueing the rest. Negotiation is never held up by that queue
      mergeAll(concurrency),
      // Renegotiate after a dropped connection. Transfers subscribe below here, so all their work is torn down first
      this.customConnectionRetryOperator(opts?.reconnect),
      // Let the caller stop the sync, completing it rather than erroring it
      opts?.signal ? takeUntil(fromAbortSignal(opts.signal)) : identity,
      // Only create one upstream subscription
      share(),
    );
  }

  /**
   * Force close the connection and tear down all internal subscriptions and timers.
   * @note This is a terminal operation; the relay should be discarded after calling it.
   */
  close() {
    // Cancel the watchTower's keepAlive reset timer armed at refcount-zero (and any future one)
    this.destroy$.next();
    this.destroy$.complete();

    // Cancel any pending reconnect timer so it cannot fire (or hold the event loop open) after close
    this.reconnectSubscription?.unsubscribe();
    this.reconnectSubscription = null;

    // Tear down the constructor state watchers (open/close/auth)
    this.internalSubscriptions.unsubscribe();

    // Mark as disconnected since the close$ watcher has been torn down
    if (this.connected$.value) this.connected$.next(false);
    this.connectionGeneration += 1;

    // Terminate the watchTower source: flip ready to false (trips the startReconnectTimer guard)
    // and complete it so a subscriber still holding the watchTower can't re-arm reconnect on teardown
    this._ready$.next(false);
    this._ready$.complete();

    // Finally close the underlying socket
    this.socket.unsubscribe();
  }

  /** An async method that returns the NIP-11 information document for the relay */
  async getInformation(): Promise<RelayInformation | null> {
    return firstValueFrom(this.information$);
  }

  /** An async method that returns the NIP-11 limitations for the relay */
  async getLimitations(): Promise<RelayInformation["limitation"] | null> {
    return firstValueFrom(this.limitations$);
  }

  /** An async method that returns the supported NIPs for the relay */
  async getSupported(): Promise<number[] | null> {
    return firstValueFrom(this.supported$);
  }

  /** Fetches the NIP-11 information document for a relay */
  static async fetchInformationDocument(url: string): Promise<RelayInformation | null> {
    try {
      const response = await fetch(ensureHttpURL(url), {
        headers: { Accept: "application/nostr+json" },
        signal: AbortSignal.timeout(10_000),
      });
      return await response.json();
    } catch {
      return null;
    }
  }

  /** Static method to create a reconnection method for each relay */
  static createReconnectTimer(_relay: string) {
    return (_error?: Error | CloseEvent, tries = 0) => {
      // Calculate delay with exponential backoff: 2^attempts * 1000ms
      // with a maximum delay of 5 minutes (300000ms)
      const delay = Math.min(Math.pow(1.5, tries) * 1000, 300000);

      // Return a timer that will emit after the calculated delay
      return timer(delay);
    };
  }

  /** A complete condition that waits for the subscription to open */
  static afterOpen(condition: RelayRequestCompleteOperator): RelayRequestCompleteOperator {
    return (source) =>
      source.pipe(
        // Wait for subscription open
        filter((m) => m.type === "OPEN"),
        // Switch to timer for complete
        switchMap(() => source.pipe(condition)),
      );
  }

  /** An OR complete condition, that completes when either condition is truthy */
  static completeOr(...conditions: RelayRequestCompleteOperator[]): RelayRequestCompleteOperator {
    return (source) =>
      combineLatest(conditions.map((condition) => source.pipe(condition, startWith(false)))).pipe(
        // Return true if any condition is truthy
        map((all) => all.some((v) => !!v)),
      );
  }

  /** An AND complete condition, that completes when all conditions are truthy */
  static completeAnd(...conditions: RelayRequestCompleteOperator[]): RelayRequestCompleteOperator {
    return (source) =>
      combineLatest(conditions.map((condition) => source.pipe(condition, startWith(false)))).pipe(
        // Return true if all conditions are truthy
        map((all) => all.every((v) => !!v)),
      );
  }

  /** A default complete condition that waits for the subscription to open and then completes after a timeout */
  static defaultComplete(timeout: number, afterOpen = 10_000): RelayRequestCompleteOperator {
    return this.completeOr(
      () => timer(timeout),
      this.afterOpen(() => timer(afterOpen)),
    );
  }
}
