import type { Debugger } from "applesauce-core";
import type { NostrEvent } from "applesauce-core/helpers/event";
import type { Filter } from "applesauce-core/helpers/filter";
import { concat, defer, EMPTY, mergeMap, Observable, of } from "rxjs";
import { runSyncStrategy$, type SyncExecutionOptions } from "../helpers/internal/sync-execution.js";
import type { SyncRequestMethod } from "./sync-loader.js";

/** Options for best-effort paginated synchronization */
export type PaginatedSyncLoaderOptions = SyncExecutionOptions & {
  /** The requested page size (default 500) */
  limit?: number;
  /** The reported relay limit used to clamp the page size */
  maxLimit?: number;
  /** The logger for pagination progress */
  log?: Debugger;
  /** A callback invoked when a timestamp boundary stalls */
  onIncomplete?: (timestamp: number) => void;
};

/** Loads a relay's history with best-effort inclusive pagination and reports stalled timestamp boundaries */
export function paginatedSyncLoader$(
  request: SyncRequestMethod,
  relay: string,
  filter: Filter,
  options: PaginatedSyncLoaderOptions = {},
): Observable<NostrEvent> {
  const { log, onIncomplete, limit = 500, maxLimit } = options;
  const since = filter.since;
  const pageSize = maxLimit !== undefined ? Math.min(limit, maxLimit) : limit;

  return runSyncStrategy$(relay, options, (methodOptions) => {
    const loadPage$ = (until = filter.until, boundary = new Set<string>()): Observable<NostrEvent> =>
      defer(() => {
        const block: Filter =
          until !== undefined ? { ...filter, until, limit: pageSize } : { ...filter, limit: pageSize };
        const pageIds = new Set<string>();
        const oldestIds = new Set<string>();
        let count = 0;
        let oldest: number | undefined;
        let fresh = false;

        log?.(`Loading block until:${until}`);

        const events$ = request(relay, [block], methodOptions).pipe(
          mergeMap((event) => {
            if (until !== undefined && event.created_at > until) return EMPTY;
            if (since !== undefined && event.created_at < since) return EMPTY;
            // Duplicate frames and overlap consume the response budget.
            count++;
            if (pageIds.has(event.id)) return EMPTY;
            pageIds.add(event.id);

            if (oldest === undefined || event.created_at < oldest) {
              oldest = event.created_at;
              oldestIds.clear();
            }
            if (event.created_at === oldest) oldestIds.add(event.id);

            if (boundary.has(event.id)) return EMPTY;
            fresh = true;
            return of(event);
          }),
        );

        return concat(
          events$,
          defer(() => {
            log?.(`Found ${count} events`);
            // A nonempty page may be silently capped, regardless of the requested size.
            if (oldest === undefined) return EMPTY;

            if (oldest === until && !fresh) {
              if (count >= pageSize) {
                log?.(`Incomplete boundary at:${oldest}`);
                onIncomplete?.(oldest);
              }
              // A repeated boundary must not prevent searching the older part of the range.
              const next = oldest - 1;
              if (next < (since ?? 0)) return EMPTY;
              return loadPage$(next);
            }

            if (oldest === until) for (const id of boundary) oldestIds.add(id);
            return loadPage$(oldest, oldestIds);
          }),
        );
      });

    return loadPage$();
  });
}
