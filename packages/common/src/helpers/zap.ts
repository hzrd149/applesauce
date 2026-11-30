import { getOrComputeCachedValue } from "applesauce-core/helpers/cache";
import { isEvent, KnownEvent, verifyWrappedEvent } from "applesauce-core/helpers/event";
import { getTagValue } from "applesauce-core/helpers/event";
import { getAddressPointerFromATag, getEventPointerFromETag } from "applesauce-core/helpers/pointers";
import { isATag, isETag } from "applesauce-core/helpers/tags";
import { kinds, NostrEvent } from "applesauce-core/helpers/event";
import { AddressPointer, EventPointer } from "applesauce-core/helpers/pointers";
import { parseBolt11, ParsedInvoice } from "./bolt11.js";

/** Type for validated zap event */
export type ZapEvent = KnownEvent<kinds.Zap>;
export type ZapRequestEvent = KnownEvent<kinds.ZapRequest>;

export const ZapRequestSymbol = Symbol.for("zap-request");
export const ZapSenderSymbol = Symbol.for("zap-sender");
export const ZapReceiverSymbol = Symbol.for("zap-receiver");
export const ZapInvoiceSymbol = Symbol.for("zap-bolt11");
export const ZapEventPointerSymbol = Symbol.for("zap-event-pointer");
export const ZapAddressPointerSymbol = Symbol.for("zap-address-pointer");

/** Returns the senders pubkey from the signed zap request */
export function getZapSender(zap: ZapEvent): string;
export function getZapSender(zap: NostrEvent): string | undefined;
export function getZapSender(zap: NostrEvent): string | undefined {
  return getOrComputeCachedValue(zap, ZapSenderSymbol, () => {
    // Use the signature-verified zap request author, the receipt P tag is only a claim made by the LNURL server
    return getZapRequest(zap)?.pubkey;
  });
}

/** Gets the receivers pubkey */
export function getZapRecipient(zap: ZapEvent): string;
export function getZapRecipient(zap: NostrEvent): string | undefined;
export function getZapRecipient(zap: NostrEvent): string | undefined {
  return getOrComputeCachedValue(zap, ZapReceiverSymbol, () => {
    return getTagValue(zap, "p");
  });
}

/** Returns the parsed bolt11 invoice */
export function getZapPayment(zap: ZapEvent): ParsedInvoice;
export function getZapPayment(zap: NostrEvent): ParsedInvoice | undefined;
export function getZapPayment(zap: NostrEvent): ParsedInvoice | undefined {
  return getOrComputeCachedValue(zap, ZapInvoiceSymbol, () => {
    const bolt11 = getTagValue(zap, "bolt11");
    try {
      // Catch errors with parsing the bolt11 invoice
      return bolt11 ? parseBolt11(bolt11) : undefined;
    } catch (error) {
      return undefined;
    }
  });
}

/** Returns the zap event amount in msats */
export function getZapAmount(zap: ZapEvent): number;
export function getZapAmount(zap: NostrEvent): number | undefined;
export function getZapAmount(zap: NostrEvent): number | undefined {
  return getZapPayment(zap)?.amount;
}

/** Gets the AddressPointer that was zapped */
export function getZapAddressPointer(zap: NostrEvent): AddressPointer | null {
  return getOrComputeCachedValue(zap, ZapAddressPointerSymbol, () => {
    const a = zap.tags.find(isATag);
    return a ? getAddressPointerFromATag(a) : null;
  });
}

/** Gets the EventPointer that was zapped */
export function getZapEventPointer(zap: NostrEvent): EventPointer | null {
  return getOrComputeCachedValue(zap, ZapEventPointerSymbol, () => {
    const e = zap.tags.find(isETag);
    return e ? getEventPointerFromETag(e) : null;
  });
}

/** Gets the preimage for the bolt11 invoice */
export function getZapPreimage(zap: NostrEvent): string | undefined {
  return getTagValue(zap, "preimage");
}

/** Returns the zap request event inside the zap receipt */
export function getZapRequest(zap: ZapEvent): ZapRequestEvent;
export function getZapRequest(zap: NostrEvent): ZapRequestEvent | undefined;
export function getZapRequest(zap: NostrEvent): ZapRequestEvent | undefined {
  return getOrComputeCachedValue(zap, ZapRequestSymbol, () => {
    const description = getTagValue(zap, "description");
    if (!description) return;

    try {
      const zapRequest: NostrEvent = JSON.parse(description);
      if (isValidZapRequest(zapRequest)) return zapRequest;
      return undefined;
    } catch {
      return undefined;
    }
  });
}

/**
 * Checks if a zap request event is valid
 * Validates kind, signature, required p tag (valid hex), optional e tag (valid hex), and relays tag
 */
export function isValidZapRequest(event?: NostrEvent): event is ZapRequestEvent {
  if (!event) return false;
  if (event.kind !== kinds.ZapRequest) return false;

  if (!isEvent(event)) return false;
  if (!verifyWrappedEvent(event)) return false;

  const p = event.tags.find(([t, v]) => t === "p" && v);
  if (!p) return false;
  if (!p[1].match(/^[a-f0-9]{64}$/)) return false;

  const e = event.tags.find(([t, v]) => t === "e" && v);
  if (e && !e[1].match(/^[a-f0-9]{64}$/)) return false;

  const relays = event.tags.find(([t, v]) => t === "relays" && v);
  if (!relays) return false;

  return true;
}

/**
 * Checks if a zap receipt is valid and its sender, recipient and amount match the signed zap request
 * @note DOES NOT validate that the receipt was signed by the recipient's LNURL server
 * @see https://github.com/nostr-protocol/nips/blob/master/57.md
 */
export function isValidZap(zap?: NostrEvent): zap is ZapEvent {
  if (!zap) return false;
  if (zap.kind !== kinds.Zap) return false;

  // Is not a valid zap kind if any of these is undefined
  const payment = getZapPayment(zap);
  const request = getZapRequest(zap);
  const recipient = getZapRecipient(zap);
  if (!payment || !request || !recipient) return false;

  // The optional P tag must match the zap request author (anonymous zaps use the same ephemeral key for both)
  const senderTag = getTagValue(zap, "P");
  if (senderTag && senderTag !== request.pubkey) return false;

  // The receipt p tag must match the recipient of the zap request
  const requestRecipient = getTagValue(request, "p");
  if (requestRecipient !== recipient) return false;

  // The invoice amount must match the amount requested by the sender
  const requestAmount = getTagValue(request, "amount");
  if (requestAmount && parseInt(requestAmount) !== payment.amount) return false;

  return true;
}

export type ZapSplit = { pubkey: string; percent: number; weight: number; relay?: string };

/** Returns the zap splits for an event */
export function getZapSplits(event: NostrEvent): ZapSplit[] | undefined {
  const tags = event.tags.filter((t) => t[0] === "zap" && t[1] && t[3]) as [string, string, string, string][];

  if (tags.length > 0) {
    const targets = tags
      .map((t) => ({ pubkey: t[1], relay: t[2], weight: parseFloat(t[3]) }))
      .filter((p) => Number.isFinite(p.weight));

    const total = targets.reduce((v, p) => v + p.weight, 0);
    return targets.map((p) => ({ ...p, percent: p.weight / total }));
  }

  return undefined;
}
