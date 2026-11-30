/**
 * A LegacyMessagesClient inbox with cached history, encrypted storage, recoverable sends and explicit decryption
 * @tags messages, legacy, nip-04, nip-65, nip-77, dm, timeline, sync, cache, storage
 * @related messages/gift-wrap, messages/personal-notes, loader/sync-loader
 */
import { castUser, User } from "applesauce-common/casts";
import { getLegacyMessageParent, groupMessageEvents } from "applesauce-common/helpers";
import { EventStore } from "applesauce-core";
import {
  getDisplayName,
  getProfilePicture,
  persistEventsToCache,
  unixNow,
  type NostrEvent,
} from "applesauce-core/helpers";
import { EncryptedContentModel } from "applesauce-core/models";
import {
  IndexedDBConversationIndexStore,
  LegacyMessagesClient,
  type LegacyConversation,
  type LegacyConversationSummary,
  type LegacyDecryptionState,
  type MessageAuthRequest,
  type PreparedLegacyMessage,
} from "applesauce-extra/messages";
import { createEventLoaderForStore, isTimelineWindowCovered, type TimelineWindow } from "applesauce-loaders/loaders";
import { use$ } from "applesauce-react/hooks";
import { RelayPool } from "applesauce-relay";
import type { ISigner } from "applesauce-signers";
import { Lock, PanelLeft, PanelRight, Reply, X } from "lucide-react";
import { addEvents, getEventsForFilters, openDB } from "nostr-idb";
import { type ReactNode, useCallback, useMemo, useState } from "react";
import { useForm, useWatch } from "react-hook-form";
import {
  BehaviorSubject,
  combineLatest,
  catchError,
  concat,
  defer,
  finalize,
  firstValueFrom,
  from,
  ignoreElements,
  map,
  merge,
  NEVER,
  of,
  shareReplay,
  switchMap,
  timeout,
} from "rxjs";

import LoginView, { forgetActiveAccount } from "../../components/login-view";
import PubkeyPicker from "../../components/pubkey-picker";
import UnlockView from "../../components/unlock-view";
import SecureStorage from "../../extra/encrypted-storage";
import { createPrefixedStorage } from "../../extra/prefixed-storage";
import { verifyEvent } from "../../extra/verifier";
import { lookupRelays$ } from "../../settings";

type HistoryRange = "recent" | "year" | "all";

const FALLBACK_RELAYS = ["wss://relay.damus.io/", "wss://nos.lol/"];
const MONTH = 30 * 86400;
const YEAR = 365 * 86400;
const CONVERSATION_PAGE_SIZE = 30;
const HISTORY_RANGES: { value: HistoryRange; label: string }[] = [
  { value: "recent", label: "Recent" },
  { value: "year", label: "Year" },
  { value: "all", label: "All" },
];

const signer$ = new BehaviorSubject<ISigner | undefined>(undefined);
const user$ = new BehaviorSubject<User | undefined>(undefined);
const storage$ = new BehaviorSubject<SecureStorage | undefined>(undefined);

const eventStore = new EventStore({ verifyEvent });
const pool = new RelayPool();

const db = await openDB();
const cacheRequest = async (filters: Parameters<typeof getEventsForFilters>[1]) =>
  (await getEventsForFilters(db, filters)) as NostrEvent[];

// Persist native events (whose kind-4 content is still encrypted) for offline history reads.
persistEventsToCache(eventStore, (events) => addEvents(db, events));
createEventLoaderForStore(eventStore, pool, { lookupRelays: lookupRelays$, cacheRequest });

// The stream owns the client and outlives the page, since this module is only loaded once; a signer is optional so another user's mailbox can be browsed read-only
const client$ = combineLatest([signer$, user$, storage$]).pipe(
  switchMap(([signer, user, storage]) => {
    if (!user || (signer && !storage)) return of(undefined);

    // The conversation index holds only ids and timestamps, so it is stored unencrypted in IndexedDB
    const conversationIndex = IndexedDBConversationIndexStore.open(`legacy-conversations:${user.pubkey}`);

    return from(conversationIndex).pipe(
      switchMap((conversationIndex) => {
        const client = new LegacyMessagesClient({
          pubkey: user.pubkey,
          signer,
          eventStore,
          pool,
          cacheRequest,
          // Keep decrypted text encrypted at rest, isolated from other accounts and protocols.
          decryptionCache: storage && createPrefixedStorage(storage, `legacy:${user.pubkey}:decryption:`),
          // Restore unsent text and reply targets when a conversation is reopened.
          draftStorage: storage && createPrefixedStorage(storage, `legacy:${user.pubkey}:drafts:`),
          // Retain signed events across reloads so failed sends can retry without signing again.
          publicationStorage: storage && createPrefixedStorage(storage, `legacy:${user.pubkey}:publications:`),
          // Restore the conversation list even before cached or relay messages arrive.
          conversationIndex,
          fallbackRelays: FALLBACK_RELAYS,
          authTimeout: false,
        });

        return concat(of(client), NEVER).pipe(
          finalize(() => {
            client.dispose();
            conversationIndex.close();
          }),
        );
      }),
    );
  }),
  shareReplay({ bufferSize: 1, refCount: false }),
);

/** Returns the start of a preset history range */
function getHistorySince(range: HistoryRange) {
  if (range === "year") return unixNow() - YEAR;
  if (range === "all") return 0;
  return unixNow() - MONTH;
}

/** Formats a timestamp as a time for today and a date otherwise */
function formatShortTime(timestamp: number) {
  const date = new Date(timestamp * 1000);
  const isToday = date.toDateString() === new Date().toDateString();
  return isToday ? date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : date.toLocaleDateString();
}

function logout() {
  // Stop the login view from restoring this account when it mounts again
  forgetActiveAccount();
  signer$.next(undefined);
  user$.next(undefined);
  storage$.next(undefined);

  // Drop the previous mailbox so the next account starts with an empty inbox
  eventStore.removeByFilters({ kinds: [4] });
}

function Avatar({ user, size = "h-6 w-6" }: { user: User; size?: string }) {
  const profile = use$(user.profile$);
  return (
    <img
      src={getProfilePicture(profile, `https://robohash.org/${user.pubkey}.png`)}
      className={`${size} shrink-0 rounded-full`}
    />
  );
}

function Name({ user }: { user: User }) {
  const profile = use$(user.profile$);
  return <span className="min-w-0 truncate font-medium">{getDisplayName(profile, user.npub.slice(0, 12))}</span>;
}

/** Shows the decrypted content of a message once it has been unlocked */
function Preview({ event }: { event: NostrEvent | string }) {
  const content = use$(() => eventStore.model(EncryptedContentModel, event), [event]);
  if (content !== undefined) return <>{content}</>;

  return (
    <span className="inline-flex items-center gap-1 opacity-60">
      <Lock className="h-4 w-4" /> Encrypted message
    </span>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-2 border-b border-base-300 p-3">
      <span className="text-sm opacity-60">{title}</span>
      {children}
    </div>
  );
}

function AuthenticationRelay({ request, onAuthenticate }: { request: MessageAuthRequest; onAuthenticate: () => void }) {
  const relay = pool.relay(request.url);
  const name = use$(relay.name$);
  const icon = use$(relay.icon$);

  return (
    <button
      className="flex min-w-0 items-center gap-2 rounded p-2 text-left hover:bg-base-200 disabled:opacity-60"
      disabled={request.state === "authenticating"}
      title={request.error ? String(request.error) : request.url}
      onClick={onAuthenticate}
    >
      <img src={icon} alt="" className="h-6 w-6 shrink-0 rounded" />
      <span className="min-w-0 flex-1">
        <span className="block truncate">{name ?? new URL(request.url).hostname}</span>
        {request.state === "failed" && (
          <span className="block text-sm text-error [overflow-wrap:anywhere]">{String(request.error)}</span>
        )}
      </span>
      {request.state === "authenticating" && <span className="loading loading-spinner loading-sm" />}
      {request.state === "failed" && <span className="text-sm text-error">Retry</span>}
    </button>
  );
}

function InboxStatus({ client }: { client: LegacyMessagesClient }) {
  const stats = use$(client.decryptionState$);
  const relays = use$(client.relays$);
  const auth = use$(client.authRequests$) ?? [];
  const lifecycle = use$(client.lifecycle$);
  const cacheError = use$(client.cacheError$);
  const conversationIndexError = use$(client.conversationIndexError$);
  const mailboxFailure = use$(client.mailboxErrors$);

  const autoUnlock = use$(client.autoUnlock$) ?? false;
  const [range, setRange] = useState<HistoryRange>("recent");
  const [error, setError] = useState<string>();

  const [decrypting, setDecrypting] = useState(false);
  const [indexing, setIndexing] = useState(false);
  const [indexed, setIndexed] = useState<number>();

  // Messages cached before the conversation index existed only appear after indexing them once
  const indexCachedMessages = async () => {
    setIndexing(true);
    setError(undefined);

    try {
      setIndexed(await client.indexConversations());
    } catch (error) {
      setError(String(error));
    } finally {
      setIndexing(false);
    }
  };

  const decryptLoadedMessages = async () => {
    setDecrypting(true);
    setError(undefined);
    try {
      await client.unlock();
    } catch (error) {
      setError(String(error));
    } finally {
      setDecrypting(false);
    }
  };

  const [syncRequest, setSyncRequest] = useState<{ since: number }>();
  const progress = use$(
    () =>
      syncRequest &&
      concat(
        defer(() => client.start()).pipe(ignoreElements()),
        client.sync$({ ...syncRequest, followRelays: false }),
      ).pipe(
        map((progress) => ({ ...progress, error: undefined as string | undefined })),
        catchError((error) => of({ done: true, loaded: 0, mailboxes: [], error: String(error) })),
      ),
    [client, syncRequest],
  );
  const syncing = !!syncRequest && !progress?.done;

  const relayErrors = (progress?.mailboxes ?? [])
    .flatMap((mailbox) => Object.values(mailbox.relays))
    .filter((relay) => relay.error);

  const [authenticatingAll, setAuthenticatingAll] = useState(false);

  // Only signed-in users can answer auth challenges
  const pendingAuth = client.signer ? auth : [];

  return (
    <>
      <Section title="Decryption">
        <label className="flex items-center justify-between gap-3 text-sm">
          Auto-decrypt messages
          <input
            type="checkbox"
            className="toggle toggle-sm"
            checked={autoUnlock}
            disabled={!client.signer}
            onChange={(event) => client.setAutoUnlock(event.target.checked)}
          />
        </label>
        <div className="flex flex-wrap items-center gap-2">
          <span className="badge badge-ghost">{stats?.unlocked ?? 0} unlocked</span>
          <span className="badge badge-ghost">{stats?.locked ?? 0} locked</span>
          {!!stats?.errors.size && <span className="badge badge-error">{stats.errors.size} failed</span>}
          {client.signer && stats && stats.locked - stats.errors.size > 0 && (
            <button
              className="btn btn-sm ms-auto"
              title="Decrypt all locked messages currently in memory"
              disabled={decrypting}
              onClick={decryptLoadedMessages}
            >
              {decrypting && <span className="loading loading-spinner loading-sm" />}
              Decrypt
            </button>
          )}
        </div>
      </Section>

      <Section title="Inbox">
        <div className="flex items-center gap-2">
          <select
            aria-label="Sync range"
            className="select select-sm min-w-0 flex-1"
            value={range}
            onChange={(event) => setRange(event.target.value as HistoryRange)}
          >
            {HISTORY_RANGES.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
          <button
            className="btn btn-sm"
            disabled={syncing}
            onClick={() => {
              setError(undefined);
              setSyncRequest({ since: getHistorySince(range) });
            }}
          >
            {syncing && <span className="loading loading-spinner loading-sm" />}
            Sync
          </button>
        </div>
        <div className="flex flex-wrap items-center gap-2 text-sm opacity-60">
          <span>{lifecycle}</span>
          <span title={relays?.join("\n")}>{relays?.length ?? 0} relays</span>
          {progress && <span>{progress.loaded} events</span>}
          {relayErrors.length > 0 && (
            <span
              className="text-error"
              title={relayErrors.map((relay) => `${relay.relay}: ${relay.error?.message}`).join("\n")}
            >
              {relayErrors.length} failed
            </span>
          )}
        </div>
        <div className="flex items-center gap-2">
          <button
            className="btn btn-sm"
            title="Add messages from the local event cache to the conversation list"
            disabled={indexing}
            onClick={indexCachedMessages}
          >
            {indexing && <span className="loading loading-spinner loading-sm" />}
            Index cached messages
          </button>
          {indexed !== undefined && <span className="badge badge-ghost">{indexed} indexed</span>}
        </div>
      </Section>

      {pendingAuth.length > 0 && (
        <Section title="Authentication">
          {pendingAuth.map((request) => (
            <AuthenticationRelay
              key={request.url}
              request={request}
              onAuthenticate={() => {
                setError(undefined);
                void client.authenticate(request.url).catch((error) => setError(String(error)));
              }}
            />
          ))}
          <button
            className="btn btn-sm"
            disabled={authenticatingAll || pendingAuth.every((request) => request.state === "authenticating")}
            onClick={async () => {
              setAuthenticatingAll(true);
              setError(undefined);
              try {
                await client.authenticateAll();
              } catch (error) {
                setError(String(error));
              } finally {
                setAuthenticatingAll(false);
              }
            }}
          >
            {authenticatingAll && <span className="loading loading-spinner loading-sm" />}
            Auth all
          </button>
        </Section>
      )}
      {(error ?? progress?.error) && (
        <p className="p-3 text-sm text-error [overflow-wrap:anywhere]">{error ?? progress?.error}</p>
      )}
      {cacheError !== undefined && <p className="p-3 text-sm text-error">Cache: {String(cacheError)}</p>}
      {conversationIndexError !== undefined && (
        <p className="p-3 text-sm text-error">Conversations: {String(conversationIndexError)}</p>
      )}
      {mailboxFailure && (
        <p className="p-3 text-sm text-error" title={mailboxFailure.relays.join("\n")}>
          {mailboxFailure.mailbox}: {String(mailboxFailure.error)}
        </p>
      )}
    </>
  );
}

function ConversationRow({
  peer,
  conversation,
  active,
  onSelect,
}: {
  peer: User;
  conversation: LegacyConversation;
  active: boolean;
  onSelect: () => void;
}) {
  const lastMessage = use$(conversation.lastMessage$);

  return (
    <button
      className={`flex w-full items-center gap-3 border-b border-base-300 p-3 text-left ${active ? "bg-base-200" : ""}`}
      onClick={onSelect}
    >
      <Avatar user={peer} size="h-10 w-10" />
      <div className="flex min-w-0 flex-1 flex-col overflow-x-hidden">
        <div className="flex items-center gap-2">
          <Name user={peer} />
          {lastMessage && (
            <span className="ms-auto shrink-0 text-sm opacity-60">{formatShortTime(lastMessage.created_at)}</span>
          )}
        </div>
        <span className="truncate text-sm opacity-60">
          {lastMessage ? <Preview event={lastMessage} /> : "Messages not loaded"}
        </span>
      </div>
    </button>
  );
}

function Account({ user, readOnly }: { user: User; readOnly: boolean }) {
  return (
    <div className="flex items-center gap-2 border-t border-base-300 p-2">
      <Avatar user={user} size="h-8 w-8" />
      <Name user={user} />
      {readOnly && <span className="badge badge-ghost">Read only</span>}
      <button className="btn btn-sm btn-ghost ms-auto" onClick={logout}>
        Logout
      </button>
    </div>
  );
}

function MessageBubble({
  conversation,
  event,
  isOwn,
  error,
  hasError,
  onReply,
}: {
  conversation: LegacyConversation;
  event: NostrEvent;
  isOwn: boolean;
  error?: unknown;
  hasError: boolean;
  onReply: () => void;
}) {
  const content = use$(() => eventStore.model(EncryptedContentModel, event), [event]);
  const client = conversation.client;
  const parent = getLegacyMessageParent(event);

  const unlock = () => {
    void conversation.unlock(event).catch(() => {
      // Decryption failures live in shared state; cancellation must not become a bubble error.
    });
  };

  return (
    <div className={`flex max-w-[90%] flex-col gap-1 ${isOwn ? "items-end" : "items-start"}`}>
      <div className={`flex max-w-full items-center gap-1 ${isOwn ? "flex-row-reverse" : ""}`}>
        <div
          className={`flex min-w-0 flex-col gap-2 rounded-box px-3 py-2 whitespace-pre-wrap [overflow-wrap:anywhere] ${isOwn ? "bg-primary text-primary-content" : "bg-base-300"}`}
          title={new Date(event.created_at * 1000).toLocaleString()}
        >
          {parent && (
            <div className="max-w-xs truncate border-s-2 border-current ps-2 text-sm whitespace-normal opacity-60">
              <Preview event={parent} />
            </div>
          )}
          {content !== undefined ? (
            <span>{content}</span>
          ) : !client.signer ? (
            <span className="inline-flex items-center gap-1 opacity-60">
              <Lock className="h-4 w-4" /> Encrypted
            </span>
          ) : (
            <button className="inline-flex items-center gap-1" onClick={unlock}>
              <Lock className="h-4 w-4" />
              {hasError ? "Retry decryption" : "Decrypt"}
            </button>
          )}
        </div>
        {client.signer && (
          <button className="btn btn-ghost btn-sm btn-square shrink-0 opacity-60" title="Reply" onClick={onReply}>
            <Reply className="h-4 w-4" />
          </button>
        )}
      </div>
      {hasError && content === undefined && (
        <span className="px-1 text-sm text-error [overflow-wrap:anywhere]">{String(error)}</span>
      )}
    </div>
  );
}

/** Shows consecutive messages from one author under a single avatar, name and time */
function MessageGroup({
  conversation,
  events,
  decryption,
  onReply,
}: {
  conversation: LegacyConversation;
  events: NostrEvent[];
  decryption?: LegacyDecryptionState;
  onReply: (event: NostrEvent) => void;
}) {
  const first = events[0];
  const author = castUser(first.pubkey, eventStore);
  const isOwn = first.pubkey === conversation.client.pubkey;

  return (
    <div className={`flex items-end gap-2 ${isOwn ? "flex-row-reverse" : ""}`}>
      {!isOwn && <Avatar user={author} size="h-8 w-8" />}
      <div className={`flex min-w-0 flex-1 flex-col gap-1 ${isOwn ? "items-end" : "items-start"}`}>
        <div className="flex gap-2 px-1 text-sm">
          {!isOwn && <Name user={author} />}
          <time className="opacity-60">{formatShortTime(first.created_at)}</time>
        </div>
        {events.map((event) => (
          <MessageBubble
            key={event.id}
            conversation={conversation}
            event={event}
            isOwn={isOwn}
            error={decryption?.errors.get(event.id)}
            hasError={decryption?.errors.has(event.id) ?? false}
            onReply={() => onReply(event)}
          />
        ))}
      </div>
    </div>
  );
}

function PendingPublication({
  conversation,
  delivery,
  sending,
}: {
  conversation: LegacyConversation;
  delivery: PreparedLegacyMessage;
  sending: boolean;
}) {
  const state = use$(delivery.state$);
  const [error, setError] = useState<string>();

  return (
    <div className="flex flex-wrap items-center gap-2 text-sm">
      <span className="opacity-60">{state?.status ?? "prepared"}</span>
      {state?.status === "failed" && <span className="text-error">{String(state.error)}</span>}
      {error && <span className="text-error">{error}</span>}
      <button
        className="btn btn-sm ms-auto"
        disabled={sending || state?.status === "publishing"}
        onClick={() => {
          setError(undefined);
          // IDs resolve the same conversation-owned signed event as the convenience handle.
          void conversation.publish(delivery.message.id).catch(() => {
            // Publication failures are rendered from state$, not copied into local state.
          });
        }}
      >
        Retry
      </button>
      <button
        className="btn btn-sm btn-ghost"
        disabled={sending || state?.status === "publishing"}
        onClick={() => {
          setError(undefined);
          void conversation.discardPublication(delivery.message.id).catch((error) => setError(String(error)));
        }}
      >
        Discard
      </button>
    </div>
  );
}

function Composer({ conversation }: { conversation: LegacyConversation }) {
  const availability = use$(() => conversation.discover$(), [conversation]);
  const pending = use$(conversation.pendingPublications$);
  const sending = use$(conversation.sending$);
  const [error, setError] = useState<string>();
  const [submitting, setSubmitting] = useState(false);
  const draft = use$(conversation.draft$);
  // The input stays uncontrolled, and `values` follows the saved draft without overwriting unsaved typing.
  // While submitting, the form ignores the draft so the cleared input does not refill before the client removes it.
  const { register, getValues, control, handleSubmit, reset } = useForm({
    values: submitting ? undefined : { content: draft?.content ?? "" },
    resetOptions: { keepDirtyValues: true },
  });
  const text = useWatch({ control, name: "content" });
  const busy = sending || submitting;

  // Saves the draft when the input loses focus or a message is sent, not on every keystroke
  const saveDraft = async () => {
    const content = getValues("content");
    if (content !== (draft?.content ?? "")) await conversation.setDraft({ ...draft, content });
  };

  const publish = async () => {
    if (busy) return;
    setSubmitting(true);
    setError(undefined);

    const content = getValues("content");
    let delivery: PreparedLegacyMessage;
    try {
      // The conversation sends the saved draft, so save the text on screen first
      await saveDraft();

      // Override draft synchronization's keepDirtyValues so submitted text is actually cleared.
      reset({ content: "" }, { keepDirtyValues: false });

      // The conversation retains signed events so retries do not prompt the signer again.
      delivery = await conversation.prepareDraft();
    } catch (error) {
      // Nothing was handed off, so put the text back for another try
      reset({ content }, { keepDirtyValues: false });
      setError(String(error));
      return;
    } finally {
      setSubmitting(false);
    }

    try {
      await conversation.publish(delivery);
    } catch (error) {
      // Read the replayed state only; stopped or stale handles may no longer expose it.
      const state = await firstValueFrom(
        delivery.state$.pipe(
          timeout({ first: 0, with: () => of(undefined) }),
          catchError(() => of(undefined)),
        ),
        { defaultValue: undefined },
      );
      // Only the matching publication failure is already visible in the pending row.
      if (state?.status !== "failed" || state.error !== error) setError(String(error));
    }
  };

  return (
    <div className="flex flex-col gap-2 border-t border-base-300 p-3">
      {draft?.replyTo && (
        <div className="flex items-center gap-2 text-sm">
          <span className="min-w-0 flex-1 truncate border-s-2 border-base-300 ps-2 opacity-60">
            <Preview event={draft.replyTo} />
          </span>
          <button
            className="btn btn-ghost btn-sm btn-square"
            title="Cancel reply"
            disabled={busy}
            onClick={() => conversation.setDraft({ content: text }).catch((error) => setError(String(error)))}
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      )}
      {pending?.map((delivery) => (
        <PendingPublication key={delivery.message.id} conversation={conversation} delivery={delivery} sending={busy} />
      ))}
      <form className="flex gap-2" onSubmit={handleSubmit(() => publish())}>
        <input
          className="input min-w-0 flex-1"
          placeholder="Message"
          disabled={busy}
          {...register("content", { onBlur: () => saveDraft().catch((error) => setError(String(error))) })}
        />
        <button className="btn btn-primary" type="submit" disabled={busy || !text.trim() || !availability?.canSend}>
          {busy ? <span className="loading loading-spinner loading-sm" /> : "Send"}
        </button>
      </form>
      {availability && !availability.canSend && <p className="text-sm text-warning">No delivery relays</p>}
      {error && <p className="text-sm text-error">{error}</p>}
    </div>
  );
}

/** Returns the next older history slice, skipping further back across quiet periods */
function getOlderSlice(slice: TimelineWindow, messages: NostrEvent[]): TimelineWindow {
  const hasMessages = messages.some(
    (message) => message.created_at >= slice.since && message.created_at <= slice.until,
  );

  // Reset to a month near messages; double across quiet periods, capped at a year.
  const step = hasMessages ? MONTH : Math.min((slice.until - slice.since) * 2, YEAR);

  return { since: Math.max(0, slice.since - step), until: slice.since };
}

function Conversation({
  client,
  conversation,
  other,
}: {
  client: LegacyMessagesClient;
  conversation: LegacyConversation;
  other: string;
}) {
  const [slice, setSlice] = useState<TimelineWindow>(() => ({ since: unixNow() - MONTH, until: unixNow() }));
  // The conversation supplies its mailbox routes, EventStore and nostr-idb cacheRequest.
  const loader = useMemo(() => conversation.createTimelineLoader({ limit: 50, prefetch: 0 }), [conversation]);

  use$(() => conversation.watch$, [conversation]);
  const messages = use$(conversation.messages$);
  // The timeline is newest first, so group oldest first and flip the groups back for the reversed scroll area
  const groups = useMemo(() => (messages ? groupMessageEvents([...messages].reverse()).reverse() : []), [messages]);
  const relays = use$(conversation.relays$);

  // Subscribing to the current slice drives the load while status$ reports its coverage.
  const coverage = use$(() => merge(loader.status$, loader(slice).pipe(ignoreElements())), [loader, slice]);

  // Cache coverage alone cannot establish that relay history has been loaded.
  const covered =
    !!relays?.length &&
    relays.every((relay) => coverage?.some((source) => source.source === relay)) &&
    isTimelineWindowCovered(slice, coverage ?? []);
  const complete = covered && slice.since === 0;
  const relayErrors = coverage?.filter((source) => source.state === "incomplete") ?? [];
  const loading = !relays || (relays.length > 0 && !covered && relayErrors.length === 0);

  // Re-created once the slice is covered, so the observer's first callback pages if the edge is still visible.
  const watchHistoryEdge = useCallback(
    (edge: HTMLDivElement | null) => {
      if (!edge || !covered || slice.since === 0) return;

      const observer = new IntersectionObserver(
        ([entry]) => {
          if (entry.isIntersecting) setSlice(getOlderSlice(slice, messages ?? []));
        },
        { root: edge.parentElement, rootMargin: "300px" },
      );
      observer.observe(edge);
      return () => observer.disconnect();
    },
    [covered, slice, messages],
  );

  const failure = use$(() => conversation.errors$.pipe(map((failure) => String(failure.error))), [conversation]);
  const [error, setError] = useState<string>();
  const [decrypting, setDecrypting] = useState(false);

  const decryptAll = async () => {
    setDecrypting(true);
    setError(undefined);
    try {
      await conversation.unlock();
    } catch (error) {
      setError(String(error));
    } finally {
      setDecrypting(false);
    }
  };

  // Read the saved draft at click time so text the composer just saved is not overwritten
  const setReply = async (replyTo: string) => {
    const latest = await firstValueFrom(conversation.draft$);
    await conversation.setDraft({ content: latest?.content ?? "", replyTo });
  };

  const decryption = use$(conversation.decryptionState$);

  const peer = castUser(other, eventStore);

  return (
    <main className="flex min-w-0 flex-1 flex-col overflow-x-hidden">
      <div className="flex flex-wrap items-center gap-3 border-b border-base-300 p-3">
        <Avatar user={peer} size="h-8 w-8" />
        <Name user={peer} />
        <span className="badge badge-ghost ms-auto">{messages?.length ?? 0} messages</span>
        {client.signer && decryption && decryption.locked - decryption.errors.size > 0 && (
          <button
            className="btn btn-sm"
            title="Decrypt all loaded messages in this conversation"
            disabled={decrypting}
            onClick={decryptAll}
          >
            {decrypting && <span className="loading loading-spinner loading-sm" />}
            Decrypt all
          </button>
        )}
      </div>

      <div className="flex min-h-0 flex-1 flex-col-reverse gap-4 overflow-x-hidden overflow-y-auto p-4">
        {(error || failure) && <p className="text-sm text-error">{error ?? failure}</p>}
        {groups.map((group) => (
          <MessageGroup
            key={group[0].id}
            conversation={conversation}
            events={group}
            decryption={decryption}
            onReply={(event) => setReply(event.id).catch((error) => setError(String(error)))}
          />
        ))}
        {messages?.length === 0 && complete && <p className="text-center opacity-60">No messages</p>}
        <div ref={watchHistoryEdge} className="flex min-h-8 shrink-0 justify-center text-sm opacity-60">
          {loading ? (
            <span className="loading loading-spinner loading-sm" />
          ) : relayErrors.length > 0 ? (
            <span
              className="text-warning"
              title={relayErrors.map((source) => `${source.source}: ${String(source.error)}`).join("\n")}
            >
              History incomplete
            </span>
          ) : !relays?.length ? (
            "No history relays"
          ) : complete ? (
            "History loaded"
          ) : (
            "Scroll up for older messages"
          )}
        </div>
      </div>

      {client.signer && <Composer conversation={conversation} />}
    </main>
  );
}

/** Merges conversations into a list, keeping each conversation's newest entry and sorting newest activity first */
function mergeConversations(list: LegacyConversationSummary[], summaries: LegacyConversationSummary[]) {
  const byId = new Map(list.map((conversation) => [conversation.id, conversation]));
  for (const summary of summaries) {
    const existing = byId.get(summary.id);
    if (!existing || summary.lastActivity >= existing.lastActivity) byId.set(summary.id, summary);
  }

  // Sync and indexing insert conversations newest first, so placing each at the top would reverse the list
  return [...byId.values()].sort((a, b) => b.lastActivity - a.lastActivity);
}

/** Pages through the conversation index as the list scrolls, and merges inserted or updated conversations by activity */
function useConversations(client: LegacyMessagesClient) {
  // One iterator per client, so each page continues where the last one stopped
  const pages = useMemo(() => client.conversations(), [client]);
  const [conversations, setConversations] = useState<LegacyConversationSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<unknown>();

  const loadPage = useCallback(async () => {
    setLoading(true);

    try {
      const page: LegacyConversationSummary[] = [];
      while (page.length < CONVERSATION_PAGE_SIZE) {
        const next = await pages.next();
        if (next.done) {
          setDone(true);
          break;
        }

        page.push(next.value);
      }

      // Conversations already added by an insert or update keep their newer entry
      setConversations((list) => mergeConversations(list, page));
    } catch (pageError) {
      setError(pageError);
    } finally {
      setLoading(false);
    }
  }, [pages]);

  // Listen for index changes while the list is mounted
  const watchChanges = useCallback(
    (container: HTMLDivElement | null) => {
      if (!container) return;

      const add = (summary: LegacyConversationSummary) =>
        setConversations((list) => mergeConversations(list, [summary]));
      const inserts = client.conversationInserts$.subscribe(add);
      const updates = client.conversationUpdates$.subscribe(add);

      return () => {
        inserts.unsubscribe();
        updates.unsubscribe();
      };
    },
    [client],
  );

  // Load the next page when the end of the list scrolls into view
  const watchEnd = useCallback(
    (end: HTMLDivElement | null) => {
      if (!end || loading || done || error) return;

      const observer = new IntersectionObserver(([entry]) => {
        if (entry.isIntersecting) loadPage();
      });
      observer.observe(end);
      return () => observer.disconnect();
    },
    [loadPage, loading, done, error],
  );

  return { conversations, done, error, watchChanges, watchEnd };
}

function Inbox({ client, user }: { client: LegacyMessagesClient; user: User }) {
  const { conversations, done, error, watchChanges, watchEnd } = useConversations(client);
  const [other, setOther] = useState<string>();
  const [drawerOpen, setDrawerOpen] = useState(true);
  const [conversationsOpen, setConversationsOpen] = useState(true);
  const conversation = other ? client.conversation(other) : undefined;

  return (
    <div className="flex min-h-0 min-w-0 grow flex-col overflow-x-hidden">
      <header className="flex shrink-0 items-center justify-between border-b border-base-300 px-3 py-2">
        <button
          className="btn btn-sm btn-square btn-ghost"
          aria-label="Toggle conversations drawer"
          title={conversationsOpen ? "Hide conversations" : "Show conversations"}
          aria-expanded={conversationsOpen}
          aria-controls="conversations-drawer"
          onClick={() => setConversationsOpen(!conversationsOpen)}
        >
          <PanelLeft className="h-5 w-5" />
        </button>
        <button
          className="btn btn-sm btn-square btn-ghost"
          aria-label="Toggle mailbox controls drawer"
          title={drawerOpen ? "Hide mailbox controls" : "Show mailbox controls"}
          aria-expanded={drawerOpen}
          aria-controls="mailbox-drawer"
          onClick={() => setDrawerOpen(!drawerOpen)}
        >
          <PanelRight className="h-5 w-5" />
        </button>
      </header>
      <div className="flex min-h-0 min-w-0 flex-1 overflow-x-hidden">
        <aside
          id="conversations-drawer"
          aria-label="Conversations"
          hidden={!conversationsOpen}
          className="flex w-72 shrink-0 flex-col border-e border-base-300"
        >
          <div ref={watchChanges} className="min-h-0 flex-1 overflow-y-auto">
            <div className="border-b border-base-300 p-3">
              <PubkeyPicker
                value={other ?? ""}
                placeholder="Open a conversation"
                onChange={(pubkey) => setOther(pubkey || undefined)}
              />
            </div>

            {conversations.map((summary) => (
              <ConversationRow
                key={summary.id}
                peer={castUser(summary.correspondent, eventStore)}
                conversation={client.conversation(summary.correspondent)}
                active={other === summary.correspondent}
                onSelect={() => setOther(summary.correspondent)}
              />
            ))}
            {error !== undefined ? (
              <p className="p-6 text-center text-error">Conversations: {String(error)}</p>
            ) : done ? (
              conversations.length === 0 && <p className="p-6 text-center opacity-60">No conversations</p>
            ) : (
              <div ref={watchEnd} className="flex justify-center p-3">
                <span className="loading loading-dots" />
              </div>
            )}
          </div>
          <Account user={user} readOnly={!client.signer} />
        </aside>

        {other && conversation ? (
          <Conversation key={other} client={client} conversation={conversation} other={other} />
        ) : (
          <main className="flex min-w-0 flex-1 items-center justify-center opacity-60">Select a conversation</main>
        )}
        <aside
          id="mailbox-drawer"
          aria-label="Mailbox controls"
          hidden={!drawerOpen}
          className="w-80 shrink-0 overflow-x-hidden overflow-y-auto border-s border-base-300 bg-base-100"
        >
          <InboxStatus client={client} />
        </aside>
      </div>
    </div>
  );
}

export default function LegacyMessagesExample() {
  const signer = use$(signer$);
  const user = use$(user$);
  const storage = use$(storage$);
  const client = use$(client$);

  const handleLogin = (signer: ISigner, pubkey: string) => {
    signer$.next(signer);
    user$.next(castUser(pubkey, eventStore));
  };

  const browse = (pubkey: string) => {
    if (pubkey) user$.next(castUser(pubkey, eventStore));
  };

  if (!user)
    return (
      <div className="flex min-h-0 grow flex-col overflow-y-auto">
        <div className="border-b border-base-300 p-3">
          <PubkeyPicker value="" placeholder="Browse a mailbox read-only" onChange={browse} />
        </div>
        <LoginView onLogin={handleLogin} />
      </div>
    );
  if (signer && !storage) return <UnlockView onUnlock={(storage) => storage$.next(storage)} />;
  if (!client) return <span className="loading loading-spinner m-auto" />;

  return <Inbox key={user.pubkey} client={client} user={user} />;
}
