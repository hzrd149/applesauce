import type { CommonRelayOperation, CommonServiceContext } from "@kehto/services";
import { getOutboxes, kinds, mergeRelaySets, normalizeToPubkey, type NostrEvent } from "applesauce-core/helpers";
import { createAccountExecutor } from "../../foundation/operation.js";
import { createActionExecutor } from "../../foundation/actions.js";
import { queryThroughStore } from "../../foundation/pool.js";
import { getStoredInboxes, selectReadRelays, selectWriteRelays } from "../../foundation/relays.js";
import { createPlanningSnapshot, toAbortSignal } from "../../foundation/snapshot.js";
import { configured$, settle } from "../../helpers.js";
import type { KehtoCommonOptions } from "../common.js";

/** Parses a hex pubkey, npub or nprofile into a hex pubkey */
export function toPubkey(target: string) {
  const pubkey = normalizeToPubkey(target);
  if (!pubkey) throw new Error("invalid pubkey");
  return pubkey;
}

/** The dependencies available to compose common services */
export type CommonContext = ReturnType<typeof createCommonContext>;

/** Creates loaders and guarded executors for common service factories */
export function createCommonContext(config: KehtoCommonOptions) {
  const { eventStore } = config;
  const timeout = config.timeout ?? 4000;
  const withAccount = createAccountExecutor(config);
  const runAction = createActionExecutor({ ...config, withAccount, writeRelays });
  const snapshot = createPlanningSnapshot(config);

  async function writeRelays(pubkey: string) {
    const mailboxes = await settle(eventStore.replaceable(kinds.RelayList, pubkey), undefined, timeout);
    const outboxes = mailboxes ? getOutboxes(mailboxes) : [];
    return outboxes.length ? outboxes : settle(configured$(config.fallbackRelays, []), [], timeout);
  }

  /** Loads events into the store from the approved relays, or through the store's loaders without a plan */
  async function loadFromPlan(
    approved: CommonServiceContext,
    filter: { ids?: string[]; kinds?: number[]; authors?: string[] },
  ) {
    if (!approved.relays) return;
    await queryThroughStore(config, [...approved.relays], [filter], { signal: toAbortSignal(approved.signal) });
  }

  async function loadEvent(id: string, approved?: CommonServiceContext) {
    let event: NostrEvent | undefined;
    if (approved?.relays) {
      if (!eventStore.hasEvent(id)) await loadFromPlan(approved, { ids: [id] });
      event = eventStore.getEvent(id);
    } else {
      event = await settle(eventStore.event(id), undefined, timeout);
    }
    if (!event) throw new Error("event not found");
    return event;
  }

  async function loadReplaceable(kind: number, pubkey: string, approved?: CommonServiceContext) {
    if (!approved?.relays) return settle(eventStore.replaceable(kind, pubkey), undefined, timeout);

    if (!eventStore.hasReplaceable(kind, pubkey)) await loadFromPlan(approved, { kinds: [kind], authors: [pubkey] });
    return eventStore.getReplaceable(kind, pubkey);
  }

  /** Discloses the relays an operation contacts, from relay lists already in the store */
  function planRelays(operation: CommonRelayOperation, target?: unknown): string[] {
    const pubkey = snapshot.account?.pubkey;
    const { fallbackRelays } = snapshot;
    // Lookups of the user's own or unknown events read the user's inboxes and the fallback relays
    const lookupRelays = () => selectReadRelays(eventStore, [{}], pubkey, fallbackRelays);

    if (operation === "profile") {
      const author = toPubkey(String(target));
      return selectReadRelays(eventStore, [{ authors: [author] }], pubkey, fallbackRelays);
    }

    if (!pubkey) throw new Error("no signer configured");
    const outboxes = selectWriteRelays(eventStore, pubkey, fallbackRelays);

    switch (operation) {
      case "follows":
        return selectReadRelays(eventStore, [{ authors: [pubkey] }], pubkey, fallbackRelays);
      case "follow":
      case "unfollow":
        return outboxes;
      case "react": {
        const event = eventStore.getEvent(String(target));
        // The reaction reaches the author's inboxes only when the target is already known
        return event
          ? mergeRelaySets(outboxes, getStoredInboxes(eventStore, event.pubkey))
          : mergeRelaySets(outboxes, lookupRelays());
      }
      case "report": {
        const report = target as { type?: string; id?: string; pubkey?: string } | undefined;
        const needsLookup = report?.type === "event" && !report.pubkey && !eventStore.hasEvent(String(report.id));
        return needsLookup ? mergeRelaySets(outboxes, lookupRelays()) : outboxes;
      }
    }
  }

  return {
    timeout,
    eventStore,
    withAccount,
    runAction,
    writeRelays,
    loadEvent,
    loadReplaceable,
    planRelays,
    dispose: snapshot.dispose,
  };
}
