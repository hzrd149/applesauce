import type { NostrEvent } from "applesauce-core/helpers/event";
import { relaySet } from "applesauce-core/helpers/relays";
import {
  defer,
  EMPTY,
  filter as rxFilter,
  ignoreElements,
  map,
  merge,
  Observable,
  of,
  ReplaySubject,
  share,
} from "rxjs";
import type { SyncLoaderResult, SyncLoaderStatus, SyncRelayState, SyncRelayStatus } from "../../loaders/sync-loader.js";

/**
 * A single message from a sync run, either a surfaced event or a full status snapshot
 * @internal
 */
export type SyncRunMessage = { event: NostrEvent } | { status: SyncLoaderStatus };

/**
 * The changes a relay list made to the relays tracked by a sync run
 * @internal
 */
export type RelayListChange = {
  /** Whether this was the first relay list of the run */
  first: boolean;
  /** The relays that joined and should be loaded */
  added: string[];
  /** The relays that left the list and should be stopped */
  removed: string[];
  /** The number of joined relays that were excluded by the relay filter */
  skipped: number;
};

/** The relay states that no longer change during a run */
const FINISHED_RELAY_STATES = new Set<SyncRelayState>(["complete", "incomplete", "error", "skipped"]);

/** The minimum interval between progress snapshots */
const PROGRESS_INTERVAL_MS = 250;

/**
 * Mutable relay and event bookkeeping for a single sync run, created fresh for every subscription
 * @internal
 */
export class SyncRunStatus {
  /** Per-relay status keyed by url; each relay entry doubles as the token for its load */
  private relays: Record<string, SyncRelayStatus> = {};
  /** The current relays, in the order they were added */
  private urls: string[] = [];
  /** Whether a relay list has been received, so a dynamic load is not done before it knows its relays */
  private listed = false;
  /** The unique event ids surfaced across all relays, drives the global `loaded` count */
  private seen = new Set<string>();
  private progressTimer: ReturnType<typeof setTimeout> | undefined;

  /** @param emitProgress Called with a throttled snapshot while events are arriving */
  constructor(private emitProgress: (status: SyncLoaderStatus) => void) {}

  /** Diffs a relay list against the current relays, adding new relays as pending and dropping removed ones */
  applyList(list: string[], filterRelays?: (relays: string[]) => string[]): RelayListChange {
    const first = !this.listed;
    this.listed = true;

    const next = relaySet(list);
    // Relays excluded by liveness when they join the list are reported but never loaded
    const allowed = filterRelays ? new Set(filterRelays(next)) : undefined;
    const removed = this.urls.filter((url) => !next.includes(url));
    const joined = next.filter((url) => !this.relays[url]);

    for (const url of removed) delete this.relays[url];

    const added: string[] = [];
    for (const url of joined) {
      const skipped = allowed !== undefined && !allowed.has(url);
      this.relays[url] = { relay: url, state: skipped ? "skipped" : "pending", count: 0 };
      if (!skipped) added.push(url);
    }

    this.urls = [...this.urls.filter((url) => this.relays[url]), ...joined];
    return { first, added, removed, skipped: joined.length - added.length };
  }

  /** Returns the status entry of a tracked relay */
  getRelay(url: string): SyncRelayStatus | undefined {
    return this.relays[url];
  }

  /** Checks that a relay entry has not been removed or replaced since it was added */
  isCurrent(entry: SyncRelayStatus): boolean {
    return this.relays[entry.relay] === entry;
  }

  /** Counts an event received from a relay and returns whether no other relay surfaced it yet */
  recordEvent(entry: SyncRelayStatus, event: NostrEvent): boolean {
    entry.count++;
    this.scheduleProgress();

    if (this.seen.has(event.id)) return false;
    this.seen.add(event.id);
    return true;
  }

  /** Builds a full status snapshot from the current state */
  snapshot(): SyncLoaderStatus {
    const relays = Object.fromEntries(this.urls.map((url) => [url, { ...this.relays[url] }]));
    const done = this.listed && this.urls.every((url) => FINISHED_RELAY_STATES.has(this.relays[url].state));

    return { relays, loaded: this.seen.size, done };
  }

  /** Returns a stream that applies a state change on subscription and emits the resulting snapshot */
  status(mutate?: () => void): Observable<SyncRunMessage> {
    return defer(() => {
      mutate?.();
      return of<SyncRunMessage>({ status: this.snapshot() });
    });
  }

  /** Marks a dynamic relay list as known when it completed without emitting, so the run can report done */
  finishListing(): Observable<SyncRunMessage> {
    if (this.listed) return EMPTY;

    return this.status(() => {
      this.listed = true;
    });
  }

  /** Cancels a pending progress snapshot, called when a lifecycle snapshot already includes the progress */
  clearProgress(): void {
    clearTimeout(this.progressTimer);
    this.progressTimer = undefined;
  }

  // Share one progress timer across relays and build the snapshot only when it is needed
  private scheduleProgress(): void {
    this.progressTimer ??= setTimeout(() => {
      this.progressTimer = undefined;
      this.emitProgress(this.snapshot());
    }, PROGRESS_INTERVAL_MS);
  }
}

/** Checks whether a run message is a status snapshot */
function isStatusMessage(message: SyncRunMessage): message is { status: SyncLoaderStatus } {
  return "status" in message;
}

/** Checks whether a run message is a surfaced event */
function isEventMessage(message: SyncRunMessage): message is { event: NostrEvent } {
  return "event" in message;
}

/**
 * Splits a run's messages into a replayed `status$` and an `events$` that share one lazily started run.
 * The run starts on the first subscription to either observable and stops when both unsubscribe.
 * @internal
 */
export function shareSyncRun(work$: Observable<SyncRunMessage>): SyncLoaderResult {
  // A single run shared by both outputs, started fresh once every subscriber has left
  const run$ = work$.pipe(share());

  // Replay the latest snapshot so a status$ subscriber that joins mid-run sees the current state
  const statuses$ = run$.pipe(
    rxFilter(isStatusMessage),
    map((message) => message.status),
    share({ connector: () => new ReplaySubject<SyncLoaderStatus>(1) }),
  );

  // Replay the run's events so events$ does not miss events surfaced before it subscribed
  const events$ = run$.pipe(
    rxFilter(isEventMessage),
    map((message) => message.event),
    share({ connector: () => new ReplaySubject<NostrEvent>() }),
  );

  // Each output keeps the other's replay alive, so either one can join a run the other started
  return {
    status$: merge(events$.pipe(ignoreElements()), statuses$),
    events$: merge(statuses$.pipe(ignoreElements()), events$).pipe(share()),
  };
}
