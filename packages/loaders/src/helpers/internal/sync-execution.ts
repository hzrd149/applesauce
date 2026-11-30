import {
  connect,
  defer,
  distinctUntilChanged,
  endWith,
  expand,
  filter,
  finalize,
  ignoreElements,
  map,
  merge,
  mergeMap,
  NEVER,
  Observable,
  startWith,
  Subject,
  switchMap,
  take,
  takeUntil,
  tap,
  throwError,
  timer,
} from "rxjs";
import type { SyncAuthHandler, SyncMethodOptions } from "../../loaders/sync-loader.js";

/**
 * Shared authentication and progress tracking for one relay's synchronization strategies
 * @internal
 */
export interface SyncExecution {
  /** The relay options with an authentication-aware handler */
  methodOptions: SyncMethodOptions;
  /** Wraps a stream with the relay's suspendable progress timeout */
  monitor<T>(source: Observable<T>, firstTimeout?: number): Observable<T>;
  /** Closes pending authentication phases and clears their timers */
  close(): void;
}

/**
 * Execution options shared by the synchronization strategies
 * @internal
 */
export type SyncExecutionOptions = {
  /** The options forwarded to relay operations */
  methodOptions?: SyncMethodOptions;
  /** The progress timeout in milliseconds, or false to disable it (default 30000) */
  timeout?: number | false;
  /** The remaining first-progress budget after capability discovery */
  firstTimeout?: number;
  /** The caller-owned execution context shared with a fallback strategy */
  execution?: SyncExecution;
};

/**
 * Creates a relay-local authentication gate and suspendable progress timeout
 * @throws if the timeout is non-finite or exceeds 2147483647 milliseconds
 * @internal
 */
export function createSyncExecution(
  relay: string,
  timeout: number | false = 30_000,
  methodOptions: SyncMethodOptions = {},
): SyncExecution {
  const timeoutMs = timeout === false ? 0 : timeout;
  if (!Number.isFinite(timeoutMs) || timeoutMs > 2_147_483_647)
    throw new RangeError("Sync timeout must be finite and at most 2147483647 milliseconds");

  const { onAuthRequired, authTimeout } = methodOptions;
  let authPhases = 0;
  const authPhaseChange$ = new Subject<void>();
  const pendingAuthCloses = new Set<() => void>();
  const close = () => {
    for (const closePhase of pendingAuthCloses) closePhase();
    pendingAuthCloses.clear();
  };

  // Install the gate even without a caller handler: relay-side auth waits still suspend progress.
  const relayOnAuthRequired: SyncAuthHandler = (context) => {
    authPhases++;
    authPhaseChange$.next();

    let closed = false;
    let handle: ReturnType<typeof setTimeout> | undefined;
    const closePhase = () => {
      if (closed) return;
      closed = true;
      if (handle !== undefined) clearTimeout(handle);
      pendingAuthCloses.delete(closePhase);
      authPhases = Math.max(0, authPhases - 1);
      authPhaseChange$.next();
    };
    pendingAuthCloses.add(closePhase);

    const scheduleClose = () => {
      // A late handler settlement must not re-arm a phase cancelled by teardown or progress.
      if (closed) return;
      if (authTimeout !== false) handle = setTimeout(closePhase, authTimeout ?? 30_000);
    };

    try {
      const result = onAuthRequired?.(context);
      if (result instanceof Promise) result.then(scheduleClose, scheduleClose);
      else scheduleClose();
      return result;
    } catch (error) {
      closePhase();
      throw error;
    }
  };

  const monitor = <T>(source: Observable<T>, firstTimeout = timeoutMs): Observable<T> => {
    if (timeoutMs <= 0) return source;

    return defer(() => {
      let remaining = firstTimeout;
      let deadline = Date.now() + remaining;
      const watchdog$ = authPhaseChange$.pipe(
        startWith(undefined),
        map(() => authPhases > 0),
        distinctUntilChanged(),
        switchMap((authenticating) => {
          if (authenticating) {
            remaining = Math.max(0, deadline - Date.now());
            return NEVER;
          }
          deadline = Date.now() + remaining;
          return timer(remaining).pipe(
            // Progress moves the deadline; only schedule another timer when the current one wakes.
            expand(() => timer(Math.max(0, deadline - Date.now()))),
            filter(() => Date.now() >= deadline),
            take(1),
            mergeMap(() => throwError(() => new Error(`Sync loader timed out waiting for progress from ${relay}`))),
          );
        }),
      );

      return source.pipe(
        tap(() => {
          remaining = timeoutMs;
          deadline = Date.now() + timeoutMs;
          // Refresh before auth transitions synchronously resume the watchdog.
          close();
        }),
        connect((shared$) =>
          merge(shared$, watchdog$.pipe(takeUntil(shared$.pipe(ignoreElements(), endWith(undefined))))),
        ),
      );
    });
  };

  return { methodOptions: { ...methodOptions, onAuthRequired: relayOnAuthRequired }, monitor, close };
}

/**
 * Runs a cold strategy with progress tracking and cleans up execution contexts it owns
 * @internal
 */
export function runSyncStrategy$<T>(
  relay: string,
  options: SyncExecutionOptions,
  load: (methodOptions: SyncMethodOptions) => Observable<T>,
): Observable<T> {
  return defer(() => {
    const execution = options.execution ?? createSyncExecution(relay, options.timeout, options.methodOptions);
    const result$ = execution.monitor(
      defer(() => load(execution.methodOptions)),
      options.firstTimeout,
    );
    // The orchestrator owns shared contexts across fallback; standalone strategies own their teardown.
    return options.execution ? result$ : result$.pipe(finalize(execution.close));
  });
}
