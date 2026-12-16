import { IAsyncEventStoreRead, IEventStoreRead, logger, type SyncPair } from "applesauce-core";
import { type Filter } from "applesauce-core/helpers";
import { nanoid } from "nanoid";
import {
  concatMap,
  concatWith,
  defer,
  EMPTY,
  finalize,
  from,
  map,
  NEVER,
  Observable,
  share,
  switchMap,
  takeUntil,
  takeWhile,
  throwError,
} from "rxjs";

import { fromAbortSignal } from "./helpers/abort.js";
import { Negentropy, NegentropyStorageVector } from "./lib/negentropy.js";
import { MultiplexWebSocket, NegentropyOptions, NegentropyRound } from "./types.js";

/**
 * A function that reconciles the storage vectors with a remote relay
 * @param have - The ids that the local storage has
 * @param need - The ids that the remote relay has
 * @returns A promise that resolves when the reconciliation is complete
 */
export type { NegentropyOptions, NegentropyRound } from "./types.js";

const log = logger.extend("negentropy");

/**
 * Thrown when the relay responds to a negentropy negotiation with a NEG-ERR message.
 * The `reason` follows the NIP-01 machine-readable prefix format (e.g. `auth-required: ...`),
 * allowing the relay layer to map it to a typed error and drive the auth-retry flow.
 */
export class NegentropyError extends Error {
  constructor(public readonly reason: string) {
    super(reason);
    this.name = "NegentropyError";
  }
}

/** Loads the id and created_at pairs of the events in a store that match a filter */
export async function loadSyncPairs(
  store: IEventStoreRead | IAsyncEventStoreRead,
  filter: Filter,
): Promise<SyncPair[]> {
  return store.getSyncPairs ? store.getSyncPairs(filter) : store.getByFilters(filter);
}

/** Creates a NegentropyStorageVector from an event store and filter */
export async function buildStorageFromFilter(
  store: IEventStoreRead | IAsyncEventStoreRead,
  filter: Filter,
): Promise<NegentropyStorageVector> {
  const pairs = await loadSyncPairs(store, filter);
  return buildStorageVector(pairs);
}

/** Creates a NegentropyStorageVector from an array of items */
export function buildStorageVector(items: { id: string; created_at: number }[]): NegentropyStorageVector {
  const storage = new NegentropyStorageVector();
  for (const item of items) storage.insert(item.created_at, item.id);
  storage.seal();
  return storage;
}

/**
 * Sync the storage vectors with a remote relay
 * @throws {Error} if the sync fails
 * @returns true if the sync was successful, false if the sync was aborted
 */
export function negentropySync(
  storage: NegentropyStorageVector,
  socket: MultiplexWebSocket & { next: (msg: any) => void },
  filter: Filter,
  opts?: NegentropyOptions,
): Observable<NegentropyRound> {
  const id = opts?.id ?? nanoid();
  const abort$ = opts?.signal ? fromAbortSignal(opts.signal) : NEVER;

  return defer(() => {
    if (opts?.signal?.aborted) return EMPTY;
    const state = new Negentropy(storage, opts?.frameSizeLimit);
    let terminalRoundSeen = false;

    return from(state.initiate<string>()).pipe(
      switchMap((initial) =>
        socket
          .multiplex(
            () => {
              log("Sending initial message", id, filter, initial);
              return ["NEG-OPEN", id, filter, initial];
            },
            () => {
              log("Closing sync", id);
              return ["NEG-CLOSE", id];
            },
            (message) => (message[0] === "NEG-MSG" || message[0] === "NEG-ERR") && message[1] === id,
          )
          .pipe(
            map((message) => {
              if (message[0] === "NEG-ERR") throw new NegentropyError(message[2]);
              return message[2] as string;
            }),
            concatMap(async (message) => {
              const [followUp, have, need] = await state.reconcile<string>(message);
              if (followUp === null) terminalRoundSeen = true;
              if (followUp !== null) socket.next(["NEG-MSG", id, followUp]);
              return { followUp, round: { have, need } };
            }),
            takeWhile(({ followUp }) => followUp !== null, true),
            map(({ round }) => round),
            concatWith(
              defer(() =>
                terminalRoundSeen
                  ? EMPTY
                  : throwError(() => new NegentropyError("error: negotiation completed before terminal round")),
              ),
            ),
            takeUntil(abort$),
          ),
      ),
      finalize(() => log("Finished sync", id)),
    );
  }).pipe(share());
}
