import type { EventStore } from "applesauce-core";
import type { RelayPool } from "applesauce-relay";
import type { ISigner } from "applesauce-signers";
import type { Observable } from "rxjs";
import type { KehtoAccount } from "../foundation/account.js";
import type { KehtoSignRequest } from "../types.js";
import type { ListsMutationPlan, ListsServiceContext, ListsServiceOptions } from "@kehto/services";
import { EventFactory } from "applesauce-core/factories";
import {
  isHexKey,
  isSafeRelayURL,
  kinds,
  normalizeToPubkey,
  normalizeURL,
  unlockHiddenTags,
  type NostrEvent,
} from "applesauce-core/helpers";
import {
  addAddressPointerTag,
  addEventPointerTag,
  addNameValueTag,
  addProfilePointerTag,
  removeAddressPointerTag,
  removeEventPointerTag,
  removeNameValueTag,
  removeProfilePointerTag,
  setSingletonTag,
} from "applesauce-core/operations/tag/common";
import { firstValueFrom } from "rxjs";
import { kehtoAccount$ } from "../foundation/account.js";
import { publishThroughStore, queryThroughStore } from "../foundation/pool.js";
import { getStoredOutboxes, selectWriteRelays } from "../foundation/relays.js";
import { createPlanningSnapshot, toAbortSignal } from "../foundation/snapshot.js";
import { createApprovingSigner } from "../foundation/signer.js";
import { configured$, errorMessage, settle } from "../helpers.js";

/** Options for {@link createListsOptions} */
export interface KehtoListsOptions {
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
  /** The host callback approving a napplet signing request */
  approve?: (request: KehtoSignRequest) => boolean | Promise<boolean>;
  /** The lists napplets may modify */
  lists?: typeof KEHTO_LISTS;
}

type Lists = Required<ListsServiceOptions>;
type ListRef = Parameters<Lists["add"]>[0];
type ListItem = Parameters<Lists["add"]>[1][number];
type ListOptions = NonNullable<Parameters<Lists["add"]>[2]>;
type ListMutationResult = Awaited<ReturnType<Lists["add"]>>;
type ListSupport = Awaited<ReturnType<Lists["supported"]>>[number];
type ListItemType = ListItem["itemType"];

/** A NIP-51 list the lists service can modify, and the tag each item type is stored in */
export interface KehtoListDefinition extends ListSupport {
  /** The tag name each supported item type is written to */
  tags: Partial<Record<ListItemType, string>>;
}

const defineList = (
  kind: number,
  type: string,
  tags: KehtoListDefinition["tags"],
  addressable = false,
  privateItems = true,
): KehtoListDefinition => ({
  kind,
  type,
  addressable,
  privateItems,
  tags,
  supportedItemTypes: Object.keys(tags) as ListItemType[],
});

/** The NIP-51 lists napplets can modify, named after the NIP-51 tables */
export const KEHTO_LISTS: KehtoListDefinition[] = [
  defineList(kinds.Contacts, "follow-list", { pubkey: "p" }, false, false),
  defineList(kinds.Mutelist, "mute-list", { pubkey: "p", hashtag: "t", word: "word", event: "e" }),
  defineList(kinds.Pinlist, "pinned-notes", { event: "e" }),
  defineList(kinds.BookmarkList, "bookmarks", { event: "e", address: "a", hashtag: "t", url: "r" }),
  defineList(kinds.CommunitiesList, "communities", { address: "a" }),
  defineList(kinds.PublicChatsList, "public-chats", { event: "e" }),
  defineList(kinds.BlockedRelaysList, "blocked-relays", { relay: "relay" }),
  defineList(kinds.SearchRelaysList, "search-relays", { relay: "relay" }),
  defineList(10009, "simple-groups", { group: "group" }),
  defineList(10012, "favorite-relays", { relay: "relay", address: "a" }),
  defineList(kinds.InterestsList, "interests", { hashtag: "t", address: "a" }),
  defineList(kinds.UserEmojiList, "emojis", { address: "a" }),
  defineList(kinds.DirectMessageRelaysList, "dm-relays", { relay: "relay" }),
  defineList(10063, "blossom-servers", { server: "server" }),
  defineList(kinds.Followsets, "follow-sets", { pubkey: "p" }, true),
  defineList(kinds.Relaysets, "relay-sets", { relay: "relay" }, true),
  defineList(kinds.Bookmarksets, "bookmark-sets", { event: "e", address: "a", hashtag: "t", url: "r" }, true),
  defineList(kinds.Curationsets, "curation-sets", { event: "e", address: "a" }, true),
  defineList(kinds.Interestsets, "interest-sets", { hashtag: "t" }, true),
];

const publicSupport = (lists: KehtoListDefinition[]): ListSupport[] =>
  lists.map(({ tags: _tags, ...support }) => support);

class ListError extends Error {
  constructor(
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

/** Finds the list definition for a NAP list reference */
function resolveList(lists: KehtoListDefinition[], ref: ListRef) {
  const definition = lists.find((definition) =>
    ref.kind !== undefined ? definition.kind === ref.kind : definition.type === ref.type,
  );
  if (!definition) throw new ListError("unsupported-list", "list kind or type is not supported");

  const identifier = ref.identifier || undefined;
  if (definition.addressable && !identifier)
    throw new ListError("missing-identifier", "addressable lists require an identifier");
  if (!definition.addressable && identifier)
    throw new ListError("invalid-list-ref", "replaceable lists do not accept an identifier");
  return { definition, identifier };
}

/** Normalizes an item value and returns the tag it is stored as */
function itemTag(definition: KehtoListDefinition, item: ListItem): string[] {
  const name = definition.tags[item.itemType];
  if (!name) throw new ListError("unsupported-item", `${item.itemType} is not supported by ${definition.type}`);
  if (item.visibility === "private" && !definition.privateItems)
    throw new ListError("private-items-unsupported", `${definition.type} does not support private items`);

  const value = item.value.trim();
  switch (item.itemType) {
    case "pubkey": {
      const pubkey = normalizeToPubkey(value);
      if (!pubkey) throw new ListError("invalid-item", "pubkey values must be hex, npub or nprofile");
      return [name, pubkey];
    }
    case "event":
      if (!isHexKey(value)) throw new ListError("invalid-item", "event values must be 32-byte hex");
      return [name, value.toLowerCase()];
    case "address":
      if (!/^\d+:[0-9a-f]{64}:/i.test(value))
        throw new ListError("invalid-item", "address values must be kind:pubkey:d");
      return [name, value];
    case "relay":
      if (!isSafeRelayURL(value)) throw new ListError("invalid-item", "relay values must be ws or wss URLs");
      return [name, normalizeURL(value)];
    case "hashtag":
      return [name, value.replace(/^#/, "").toLocaleLowerCase()];
    default:
      if (!value) throw new ListError("invalid-item", "list item value is empty");
      return [name, value];
  }
}

/** Returns the tag operation that adds or removes an item tag */
function tagOperation(tag: string[], add: boolean) {
  const [name, value] = tag;
  if (name === "p") return add ? addProfilePointerTag(value) : removeProfilePointerTag(value);
  if (name === "e") return add ? addEventPointerTag(value) : removeEventPointerTag(value);
  if (name === "a") return add ? addAddressPointerTag(value) : removeAddressPointerTag(value);
  return add ? addNameValueTag([name, value], false) : removeNameValueTag([name, value]);
}

/** Lists service options that track the active account for mutation planning until disposed */
export interface KehtoListsServiceOptions extends ListsServiceOptions {
  /** Stops tracking the active account and fallback relays */
  dispose(): void;
}

/** Creates {@link ListsServiceOptions} that modify NIP-51 lists with applesauce tag operations and plan their relays */
export function createListsOptions(config: KehtoListsOptions): KehtoListsServiceOptions {
  const { eventStore, lists = KEHTO_LISTS } = config;
  const snapshot = createPlanningSnapshot(config);

  /** Validates a mutation and discloses the list and relays it changes, without loading or signing */
  function planMutation(ref: ListRef, items: readonly ListItem[]): ListsMutationPlan | ListMutationResult {
    try {
      const { definition, identifier } = resolveList(lists, ref);
      for (const item of items) itemTag(definition, item);

      const pubkey = snapshot.account?.pubkey;
      if (!pubkey) return { ok: false, error: "no-signer", reason: "no signer configured" };

      const relays = selectWriteRelays(eventStore, pubkey, snapshot.fallbackRelays);
      if (!relays.length) return { ok: false, error: "failed", reason: "no relays to publish the list to" };
      return { relays, resource: `${definition.kind}:${pubkey}:${identifier ?? ""}` };
    } catch (err) {
      if (err instanceof ListError)
        return { ok: false, error: err.code, reason: err.message, supported: publicSupport(lists) };
      return { ok: false, error: "failed", reason: errorMessage(err) };
    }
  }

  /** Loads the current list from the approved relays, or through the store's loaders without a plan */
  async function loadList(
    pointer: { kind: number; pubkey: string; identifier?: string },
    approved: ListsServiceContext,
  ) {
    if (!approved.relays) return settle(eventStore.replaceable(pointer), undefined, config.timeout ?? 4000);

    if (!eventStore.hasReplaceable(pointer.kind, pointer.pubkey, pointer.identifier)) {
      const filter = {
        kinds: [pointer.kind],
        authors: [pointer.pubkey],
        ...(pointer.identifier ? { "#d": [pointer.identifier] } : {}),
      };
      await queryThroughStore(config, [...approved.relays], [filter], { signal: toAbortSignal(approved.signal) });
    }
    return eventStore.getReplaceable(pointer.kind, pointer.pubkey, pointer.identifier);
  }

  async function mutate(
    add: boolean,
    ref: ListRef,
    items: readonly ListItem[],
    options: ListOptions | undefined,
    approved: ListsServiceContext,
  ): Promise<ListMutationResult> {
    const { windowId } = approved;
    const assertApproved = () => {
      if (approved.signal?.aborted) throw new Error("policy denied");
    };

    try {
      const account = await firstValueFrom(kehtoAccount$(config));
      if (!account) return { ok: false, error: "no-signer", reason: "no signer configured" };

      const { signer: accountSigner, pubkey } = account;
      const signer = createApprovingSigner(accountSigner, { approve: config.approve, windowId })!;

      const { definition, identifier } = resolveList(lists, ref);
      const tags = items.map((item) => ({ tag: itemTag(definition, item), hidden: item.visibility === "private" }));

      const existing: NostrEvent | undefined = await loadList({ kind: definition.kind, pubkey, identifier }, approved);
      assertApproved();
      if (!existing && !add) return { ok: true, removed: 0, skipped: items.length };
      if (!existing && options?.create === false)
        return { ok: false, error: "not-found", reason: "list does not exist" };

      // Count items that are already in (or missing from) the list so no-op mutations are reported as skipped
      const needsHiddenTags = existing && tags.some((item) => item.hidden);
      const hiddenTags = needsHiddenTags ? await unlockHiddenTags(existing, signer) : [];
      const publicTags = existing?.tags ?? [];

      const isPresent = (tag: string[], hidden: boolean) => {
        const existingTags = hidden ? hiddenTags : publicTags;
        return existingTags.some((existingTag) => existingTag[0] === tag[0] && existingTag[1] === tag[1]);
      };
      const seen = new Set<string>();
      const changed = tags.filter(({ tag, hidden }) => {
        const key = JSON.stringify([hidden, tag]);
        if (seen.has(key) || isPresent(tag, hidden) === add) return false;
        seen.add(key);
        return true;
      });
      if (changed.length === 0) return { ok: true, [add ? "added" : "removed"]: 0, skipped: items.length };

      let factory = existing ? EventFactory.fromEvent(existing) : EventFactory.fromKind(definition.kind);
      if (!existing && identifier) {
        factory = factory.modifyPublicTags(setSingletonTag(["d", identifier]));
      }

      factory = factory.as(
        createApprovingSigner(accountSigner, {
          approve: config.approve,
          windowId,
          minimumTimestamp: existing ? existing.created_at + 1 : 0,
        })!,
      );

      const metadataTags = [
        ["title", options?.title],
        ["description", options?.description],
        ["image", options?.image],
      ] as const;
      for (const [name, value] of metadataTags) {
        if (value) factory = factory.modifyPublicTags(setSingletonTag([name, value]));
      }

      const publicOperations = changed.filter((item) => !item.hidden).map((item) => tagOperation(item.tag, add));
      const hiddenOperations = changed.filter((item) => item.hidden).map((item) => tagOperation(item.tag, add));
      if (publicOperations.length) factory = factory.modifyPublicTags(...publicOperations);
      if (hiddenOperations.length) factory = factory.modifyHiddenTags(...hiddenOperations);

      assertApproved();
      const event = await factory.sign();
      // The approval may have ended while the signer prompted
      assertApproved();

      const outboxes = getStoredOutboxes(config.eventStore, pubkey);
      const relays = approved.relays
        ? [...approved.relays]
        : outboxes.length
          ? outboxes
          : await firstValueFrom(configured$(config.fallbackRelays, []));
      await publishThroughStore(config, relays, event);
      return {
        ok: true,
        eventId: event.id,
        event,
        [add ? "added" : "removed"]: changed.length,
        skipped: items.length - changed.length,
      };
    } catch (err) {
      if (err instanceof ListError)
        return { ok: false, error: err.code, reason: err.message, supported: publicSupport(lists) };
      return { ok: false, error: "failed", reason: errorMessage(err) };
    }
  }

  return {
    planMutation,
    dispose: snapshot.dispose,
    supported: () => publicSupport(lists),
    add: (ref, items, options, approved) => mutate(true, ref, items, options, approved),
    remove: (ref, items, options, approved) => mutate(false, ref, items, options, approved),
  };
}
