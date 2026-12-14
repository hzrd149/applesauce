import { getOrComputeCachedValue } from "applesauce-core/helpers/cache";
import { NostrEvent } from "applesauce-core/helpers/event";
import { AddressPointer, EventPointer, getAddressPointerFromATag } from "applesauce-core/helpers/pointers";
import { isSafeRelayURL } from "applesauce-core/helpers/relays";

export type ThreadReferences = {
  root?:
    { e: EventPointer; a: undefined } | { e: undefined; a: AddressPointer } | { e: EventPointer; a: AddressPointer };
  reply?:
    { e: EventPointer; a: undefined } | { e: undefined; a: AddressPointer } | { e: EventPointer; a: AddressPointer };
};

export const Nip10ThreadRefsSymbol = Symbol.for("nip10-thread-refs");

/**
 * Gets an EventPointer form a NIP-10 threading "e" tag
 * @throws
 */
export function getEventPointerFromThreadTag(tag: string[]): EventPointer {
  if (!tag[1]) throw new Error("Missing event id in tag");
  let pointer: EventPointer = { id: tag[1] };
  if (tag[2] && isSafeRelayURL(tag[2])) pointer.relays = [tag[2]];

  // get author from NIP-18 quote tags, nip-22 comments tags, or nip-10 thread tags
  if (
    tag[0] === "e" &&
    (tag[3] === "root" || tag[3] === "reply" || tag[3] === "mention") &&
    tag[4] &&
    tag[4].length === 64
  ) {
    // NIP-10 "e" tag
    pointer.author = tag[4];
  }

  return pointer;
}

/** Parses NIP-10 tags and handles legacy behavior */
export function interpretThreadTags(tags: string[][]) {
  let rootETag: string[] | undefined;
  let replyETag: string[] | undefined;
  let rootATag: string[] | undefined;
  let replyATag: string[] | undefined;
  let firstLegacyETag: string[] | undefined;
  let lastLegacyETag: string[] | undefined;

  for (const tag of tags) {
    if (!tag[1]) continue;

    if (tag[0] === "e") {
      if (tag[3] === "root") rootETag ??= tag;
      else if (tag[3] === "reply") replyETag ??= tag;

      if (!tag[3]) {
        firstLegacyETag ??= tag;
        lastLegacyETag = tag;
      }
    } else if (tag[0] === "a") {
      if (tag[3] === "root") rootATag ??= tag;
      else if (tag[3] === "reply") replyATag ??= tag;
    }
  }

  if (!rootETag || !replyETag) {
    // a direct reply does not need a "reply" reference
    // https://github.com/nostr-protocol/nips/blob/master/10.md

    // this is not necessarily to spec. but if there is only one id (root or reply) then assign it to both
    // this handles the cases where a client only set a "reply" tag and no root
    rootETag = replyETag = rootETag || replyETag;
  }
  if (!rootATag || !replyATag) {
    rootATag = replyATag = rootATag || replyATag;
  }

  if (!rootETag && !replyETag) {
    // legacy behavior
    // https://github.com/nostr-protocol/nips/blob/master/10.md#positional-e-tags-deprecated
    rootETag = firstLegacyETag;
    replyETag = lastLegacyETag;
  }

  return {
    root: rootETag || rootATag ? { e: rootETag, a: rootATag } : undefined,
    reply: replyETag || replyATag ? { e: replyETag, a: replyATag } : undefined,
  } as {
    root?: { e: string[]; a: undefined } | { e: undefined; a: string[] } | { e: string[]; a: string[] };
    reply?: { e: string[]; a: undefined } | { e: undefined; a: string[] } | { e: string[]; a: string[] };
  };
}

/** Returns the parsed NIP-10 tags for an event */
export function getNip10References<E extends { tags: string[][] } = NostrEvent>(event: E): ThreadReferences {
  return getOrComputeCachedValue(event, Nip10ThreadRefsSymbol, () => {
    const tags = interpretThreadTags(event.tags);

    let root: ThreadReferences["root"];
    if (tags.root) {
      try {
        root = {
          e: tags.root.e && getEventPointerFromThreadTag(tags.root.e),
          a: tags.root.a && getAddressPointerFromATag(tags.root.a),
        } as ThreadReferences["root"];
      } catch (error) {}
    }

    let reply: ThreadReferences["reply"];
    if (tags.reply) {
      try {
        reply = {
          e: tags.reply.e && getEventPointerFromThreadTag(tags.reply.e),
          a: tags.reply.a && getAddressPointerFromATag(tags.reply.a),
        } as ThreadReferences["reply"];
      } catch (error) {}
    }

    return {
      root,
      reply,
    } as ThreadReferences;
  });
}
