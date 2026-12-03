import type { EventStore } from "applesauce-core";
import type { RelayPool } from "applesauce-relay";
import type { ISigner } from "applesauce-signers";
import type { Observable } from "rxjs";
import type { KehtoAccount } from "../foundation/account.js";
import type { KehtoRelaySelectionOptions, KehtoSignRequest } from "../types.js";
import type { EncryptedContentCache } from "applesauce-common/helpers";
import type { ApprovalSignal } from "@kehto/runtime";
import type {
  OutboxPublishOptions,
  OutboxPublishResult,
  OutboxQueryOptions,
  OutboxRelayPlan,
  OutboxResult,
  OutboxRouter,
  OutboxSubscriptionSink,
  StreamingOutboxRouter,
} from "@kehto/services";
import {
  getSeenRelays,
  kinds,
  mergeRelaySets,
  selectOptimalRelays,
  setFallbackRelays,
  type EventTemplate,
  type Filter,
  type NostrEvent,
} from "applesauce-core/helpers";
import { includeMailboxes } from "applesauce-core/observable";
import {
  combineLatest,
  concatMap,
  defer,
  distinct,
  distinctUntilChanged,
  filter,
  firstValueFrom,
  map,
  of,
  switchMap,
} from "rxjs";
import { kehtoAccount$ } from "../foundation/account.js";
import { decryptForNapplet, decryptForNapplet$ } from "../foundation/encryption.js";
import { publishThroughStore, queryThroughStore, subscribeThroughStore } from "../foundation/pool.js";
import {
  getStoredInboxes,
  getStoredOutboxes,
  relaySelection$,
  selectReadRelays,
  selectWriteRelays,
} from "../foundation/relays.js";
import { signForNapplet } from "../foundation/signer.js";
import { configured$, errorMessage, settle } from "../helpers.js";

/** Options for {@link createOutboxRouter} */
export interface KehtoOutboxOptions {
  /** The shared event store with host loaders configured */
  eventStore: EventStore;
  /** The relay pool used for napplet traffic */
  pool: RelayPool;
  /** The signer or reactive active signer */
  signer?: ISigner | Observable<ISigner | undefined>;
  /** The shared resolved account stream, overriding signer resolution when provided */
  account$?: Observable<KehtoAccount | undefined>;
  /** The wait for missing data in milliseconds (default 4000) */
  timeout?: number;
  /** The relays used when user relay lists are unavailable */
  fallbackRelays?: string[] | Observable<string[]>;
  /** The limits for selecting authors' outbox relays */
  relaySelection?: KehtoRelaySelectionOptions;
  /** The host callback approving a napplet signing request */
  approve?: (request: KehtoSignRequest) => boolean | Promise<boolean>;
  /** Whether reads decrypt encrypted event content (opt-in; default false) */
  decrypt?: boolean;
  /** Whether planned reads and publishes add napplet relay hints to the user's approval plan (default false) */
  allowRelayHints?: boolean;
  /** The host plaintext cache keyed by account public key and event id */
  decryptionCache?: EncryptedContentCache;
  /** The napplet window making the current request */
  getWindowId?: () => string | undefined;
}

/** Wraps an event in a kehto relay event result with the relays it was seen on */
export function toRelayEventResult(event: NostrEvent) {
  const seen = getSeenRelays(event);
  return seen?.size ? { event, sidecar: { relayHints: [...seen] } } : { event };
}

/** Loads missing NIP-65 relay lists through the store's loader, so many authors share a few requests */
async function loadRelayLists(config: KehtoOutboxOptions, pubkeys: string[]) {
  const { eventStore } = config;
  const missing = pubkeys.filter((pubkey) => !eventStore.hasReplaceable(kinds.RelayList, pubkey));
  await Promise.all(
    missing.map((pubkey) => settle(eventStore.replaceable(kinds.RelayList, pubkey), undefined, config.timeout ?? 4000)),
  );
}

/** Plans relays for reading users' events (their outboxes) or writing to them (their inboxes) */
export async function planOutboxRelays(
  config: KehtoOutboxOptions,
  pubkeys: string[],
  direction: "read" | "write" = "read",
): Promise<OutboxRelayPlan> {
  const account = await firstValueFrom(kehtoAccount$(config));
  const fallback = await firstValueFrom(configured$(config.fallbackRelays, []));
  const selection = await firstValueFrom(relaySelection$(config.pool, config.relaySelection));

  if (pubkeys.length === 0)
    return {
      relays:
        direction === "write"
          ? selectWriteRelays(config.eventStore, account?.pubkey, fallback)
          : selectReadRelays(config.eventStore, [{}], account?.pubkey, fallback, selection),
      source: "policy",
    };

  await loadRelayLists(config, pubkeys);
  const { eventStore } = config;
  const missingAuthors = pubkeys.filter((pubkey) => !eventStore.hasReplaceable(kinds.RelayList, pubkey));
  const relays =
    direction === "read"
      ? selectReadRelays(config.eventStore, [{ authors: pubkeys }], account?.pubkey, fallback, selection)
      : mergeRelaySets(...pubkeys.map((pubkey) => getStoredInboxes(config.eventStore, pubkey)));

  return {
    relays: relays.length ? relays : fallback,
    source: missingAuthors.length === pubkeys.length ? "fallback" : "nip65",
    ...(missingAuthors.length ? { missingAuthors } : {}),
  };
}

/** Observes author outboxes, fallback settings, and selection limits for the lifetime of a read */
function readRelays$(config: KehtoOutboxOptions, filters: Filter[], options?: OutboxQueryOptions) {
  if (config.allowRelayHints && options?.relays?.length) return of(options.relays);

  const authors = [...new Set(options?.authors ?? filters.flatMap((filter) => filter.authors ?? []))];
  const users$ = of(authors.map((pubkey) => ({ pubkey }))).pipe(includeMailboxes(config.eventStore));
  const fallbackRelays$ = configured$(config.fallbackRelays, []);

  const inboxes$ = kehtoAccount$(config).pipe(
    switchMap((account) =>
      of(account ? [{ pubkey: account.pubkey }] : []).pipe(includeMailboxes(config.eventStore, "inbox")),
    ),
  );

  return combineLatest([users$, inboxes$, fallbackRelays$, relaySelection$(config.pool, config.relaySelection)]).pipe(
    map(([users, inboxes, fallback, selection]) => {
      const defaults = mergeRelaySets(...inboxes.map((user) => user.relays), fallback);
      if (users.length === 0) return defaults;

      const { maxConnections = 12, maxRelaysPerUser = 3, filterRelays } = selection;
      const healthyUsers = filterRelays
        ? users.map((user) => (user.relays ? { ...user, relays: filterRelays(user.relays) } : user))
        : users;
      const selected = selectOptimalRelays(setFallbackRelays(healthyUsers, defaults), {
        maxConnections,
        maxRelaysPerUser,
      });
      return mergeRelaySets(selected.flatMap((user) => user.relays ?? []));
    }),
    distinctUntilChanged(
      (previous, current) => previous.length === current.length && previous.every((relay) => current.includes(relay)),
    ),
  );
}

/** A publish plan that also remembers the napplet window that requested it */
export interface KehtoPublishPlan extends OutboxRelayPlan {
  /** The napplet window asking to publish, used for the signing approval */
  windowId?: string;
}

/** Kehto's reason for work refused or cancelled by the user's approval */
const POLICY_DENIED = "policy denied";

/** Returns the napplet's relay hints when the host allows them */
function relayHints(config: KehtoOutboxOptions, relays?: string[]) {
  return config.allowRelayHints && relays?.length ? mergeRelaySets(relays) : [];
}

/** Plans a read from the authors' outboxes and adds the napplet's relay hints */
export async function planOutboxRead(
  config: KehtoOutboxOptions,
  filters: Filter[],
  options?: OutboxQueryOptions,
): Promise<OutboxRelayPlan> {
  const authors = [...new Set([...(options?.authors ?? []), ...filters.flatMap((filter) => filter.authors ?? [])])];
  const plan = await planOutboxRelays(config, authors);

  // Like Kehto's relay pool router, hints extend the discovered relays instead of replacing them
  return { ...plan, relays: mergeRelaySets(plan.relays, relayHints(config, options?.relays)) };
}

/**
 * Plans a publish for the active account before signing: its outboxes and recipient inboxes are
 * required destinations, and allowed relay hints are extra destinations
 * @throws if no signer is configured or no required relay is known
 */
export async function planOutboxPublish(
  config: KehtoOutboxOptions,
  options: OutboxPublishOptions = {},
): Promise<KehtoPublishPlan> {
  // Kehto calls this synchronously from handleMessage, so read the window before awaiting
  const windowId = config.getWindowId?.();

  const account = await firstValueFrom(kehtoAccount$(config));
  if (!account) throw new Error("No signer configured");

  let outboxes: string[] = [];
  if (options.toOutbox !== false) {
    await loadRelayLists(config, [account.pubkey]);
    const fallback = await firstValueFrom(configured$(config.fallbackRelays, []));
    outboxes = selectWriteRelays(config.eventStore, account.pubkey, fallback);
  }
  const inboxes = options.toInboxes?.length ? (await planOutboxRelays(config, options.toInboxes, "write")).relays : [];

  const requiredRelays = mergeRelaySets(outboxes, inboxes);
  if ((options.toOutbox !== false || options.toInboxes?.length) && requiredRelays.length === 0)
    throw new Error("relay list unavailable");

  const relays = mergeRelaySets(requiredRelays, relayHints(config, options.relays));
  if (relays.length === 0) throw new Error("relay list unavailable");

  return { relays, requiredRelays, source: "policy", author: account.pubkey, windowId };
}

/** Queries exactly the plan's relays through the store and returns the decrypted results */
async function queryOutboxPlan(
  config: KehtoOutboxOptions,
  filters: Filter[],
  options: OutboxQueryOptions | undefined,
  plan: OutboxRelayPlan,
  signal?: ApprovalSignal,
): Promise<OutboxResult> {
  if (signal?.aborted) return { events: [], error: POLICY_DENIED };

  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.addEventListener("abort", abort, { once: true });
  try {
    const events = await queryThroughStore(config, [...plan.relays], filters, {
      limit: options?.limit,
      timeout: options?.timeoutMs ?? config.timeout,
      signal: controller.signal,
    });
    const results = await Promise.all(
      events.map(async (event) => toRelayEventResult(await decryptForNapplet(config, event))),
    );
    return { events: results };
  } catch (err) {
    if (controller.signal.aborted) return { events: [], error: POLICY_DENIED };
    throw err;
  } finally {
    signal?.removeEventListener("abort", abort);
  }
}

/** Signs for the account the plan captured, then publishes to exactly the plan's relays */
async function publishOutboxPlan(
  config: KehtoOutboxOptions,
  template: EventTemplate,
  plan: KehtoPublishPlan,
  signal?: ApprovalSignal,
): Promise<OutboxPublishResult> {
  if (signal?.aborted) return { ok: false, error: POLICY_DENIED };

  const account = await firstValueFrom(kehtoAccount$(config));
  if (!account || account.pubkey !== plan.author) return { ok: false, error: "signing identity changed" };

  let event: NostrEvent;
  try {
    event = await signForNapplet(account.signer, template, { approve: config.approve, windowId: plan.windowId });
  } catch (err) {
    return { ok: false, error: errorMessage(err, "rejected") };
  }

  // The approval may have ended while the signer prompted
  if (signal?.aborted) return { ok: false, error: POLICY_DENIED };
  if (event.pubkey !== plan.author) return { ok: false, error: "signing identity changed" };

  let responses: Awaited<ReturnType<typeof publishThroughStore>>;
  try {
    responses = await publishThroughStore(config, [...plan.relays], event);
  } catch (err) {
    return { ok: false, event, eventId: event.id, error: errorMessage(err, "rejected") };
  }

  const relays = Object.fromEntries(responses.map((response) => [response.from, response.ok]));
  // One accepting required relay counts, so a single offline outbox does not fail the publish
  const required = plan.requiredRelays ?? [];
  const ok = required.length === 0 || required.some((url) => relays[url]);
  return ok ? { ok, event, eventId: event.id, relays } : { ok, event, eventId: event.id, relays, error: "rejected" };
}

/** Subscribes to exactly the plan's relays through the store without rerouting */
function subscribeOutboxPlan(
  config: KehtoOutboxOptions,
  filters: Filter[],
  plan: OutboxRelayPlan,
  sink: OutboxSubscriptionSink,
) {
  const subscription = subscribeThroughStore(config, [...plan.relays], filters)
    .pipe(
      filter((item): item is NostrEvent => item !== "EOSE"),
      distinct((event) => event.id),
      concatMap((event) => decryptForNapplet$(config, event)),
    )
    .subscribe({
      next: (event) => sink.event(toRelayEventResult(event)),
      error: (err) => sink.closed(errorMessage(err)),
    });
  return { close: () => subscription.unsubscribe() };
}

/** An outbox router whose relay plans a permission-enabled Kehto runtime approves before reading or publishing */
export type KehtoOutboxRouter = OutboxRouter &
  Required<
    Pick<StreamingOutboxRouter, "planRead" | "queryWithPlan" | "subscribeWithPlan" | "planPublish" | "publishWithPlan">
  >;

/** Creates a NAP-OUTBOX router on the event store and its loaders, with planned execution for permission-enabled runtimes */
export function createOutboxRouter(config: KehtoOutboxOptions): KehtoOutboxRouter {
  const { eventStore } = config;

  return {
    resolveRelays: ({ authors = [], pubkey, direction }) =>
      planOutboxRelays(config, pubkey ? [pubkey] : authors, direction),
    // Kehto's NostrFilter is structurally a NIP-01 filter
    planRead: (filters, options) => planOutboxRead(config, filters as Filter[], options),
    queryWithPlan: (filters, options, plan, signal) =>
      queryOutboxPlan(config, filters as Filter[], options, plan, signal),
    subscribeWithPlan: (filters, plan, sink) => subscribeOutboxPlan(config, filters as Filter[], plan, sink),
    planPublish: (options) => planOutboxPublish(config, options),
    publishWithPlan: (template, plan, signal) => publishOutboxPlan(config, template, plan, signal),
    getEvent: async (id, options) => {
      // The store's event loader batches lookups from every napplet into shared requests
      const pointer = { id, author: options?.author, relays: config.allowRelayHints ? options?.relays : undefined };
      const event = await settle(eventStore.event(pointer), undefined, options?.timeoutMs ?? config.timeout ?? 4000);
      if (!event) return { error: "not found" };

      const decryptedEvent = await decryptForNapplet(config, event);
      return { result: toRelayEventResult(decryptedEvent) };
    },
    // Kehto's NostrFilter is structurally a NIP-01 filter
    query: async (nostrFilters, options) => {
      const filters = nostrFilters as Filter[];
      const authors = options?.authors ?? filters.flatMap((filter) => filter.authors ?? []);
      const hinted = config.allowRelayHints ? options?.relays : undefined;
      const relays = hinted?.length ? hinted : (await planOutboxRelays(config, [...new Set(authors)])).relays;
      const events = await queryThroughStore(config, relays, filters, {
        limit: options?.limit,
        timeout: options?.timeoutMs ?? config.timeout,
      });

      // Kehto expects a promise here; subscription paths keep their observable pipeline.
      const results = await Promise.all(
        events.map(async (event) => {
          const decryptedEvent = await decryptForNapplet(config, event);
          return toRelayEventResult(decryptedEvent);
        }),
      );
      return { events: results };
    },
    subscribe: (nostrFilters, options, sink) => {
      const filters = nostrFilters as Filter[];
      const subscription = defer(() => readRelays$(config, filters, options))
        .pipe(
          switchMap((relays) => subscribeThroughStore(config, relays, filters)),
          filter((item): item is NostrEvent => item !== "EOSE"),
          distinct((event) => event.id),
          // Keep event order and cancel queued decryptions when the napplet closes.
          concatMap((event) => decryptForNapplet$(config, event)),
        )
        .subscribe({
          next: (event) => sink.event(toRelayEventResult(event)),
          error: (err) => sink.closed(errorMessage(err)),
        });
      return { close: () => subscription.unsubscribe() };
    },
    publish: async (template, options = {}) => {
      const windowId = config.getWindowId?.();

      try {
        const account = await firstValueFrom(kehtoAccount$(config));
        if (!account) throw new Error("No signer configured");

        const event = await signForNapplet(account.signer, template, {
          approve: config.approve,
          windowId,
        });
        const inboxes = options.toInboxes?.length
          ? (await planOutboxRelays(config, options.toInboxes, "write")).relays
          : [];
        const storedOutboxes = getStoredOutboxes(config.eventStore, account.pubkey);
        const outboxes =
          options.toOutbox === false
            ? []
            : storedOutboxes.length
              ? storedOutboxes
              : await firstValueFrom(configured$(config.fallbackRelays, []));
        const relays = mergeRelaySets(config.allowRelayHints ? options.relays : undefined, outboxes, inboxes);
        const results = await publishThroughStore(config, relays, event);

        return {
          ok: true,
          event,
          eventId: event.id,
          relays: Object.fromEntries(results.map((result) => [result.from, result.ok])),
        };
      } catch (err) {
        return { ok: false, error: errorMessage(err, "rejected") };
      }
    },
  };
}
