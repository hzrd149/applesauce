import type { NostrEvent } from "applesauce-core/helpers/event";
import type { Filter } from "applesauce-core/helpers/filter";
import { filter as rxFilter, map, type Observable } from "rxjs";
import { runSyncStrategy$, type SyncExecutionOptions } from "../helpers/internal/sync-execution.js";
import type { SyncSyncMethod } from "./sync-loader.js";

/** Options for NIP-77 synchronization */
export type NegentropyLoaderOptions = SyncExecutionOptions & {
  /** The reported relay limit used to size missing-event batches */
  maxLimit?: number;
};

/** Loads received events through NIP-77 while preserving upstream failures for the caller's fallback policy */
export function negentropyLoader$(
  sync: SyncSyncMethod,
  relay: string,
  filter: Filter,
  options: NegentropyLoaderOptions = {},
): Observable<NostrEvent> {
  const { maxLimit } = options;
  return runSyncStrategy$(relay, options, (methodOptions) =>
    sync(relay, filter, maxLimit ? { ...methodOptions, batchSize: maxLimit } : methodOptions),
  ).pipe(
    // Monitor all sync activity before dropping messages that do not contain received events.
    rxFilter((message) => message.type === "received" || !("type" in message)),
    // Preserve compatibility with adapters that emit bare events.
    map((message) => (message.type === "received" ? message.event : (message as unknown as NostrEvent))),
  );
}
