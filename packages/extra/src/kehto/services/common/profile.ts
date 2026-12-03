import type { CommonServiceContext, CommonServiceOptions } from "@kehto/services";
import { type CommonContext, toPubkey } from "./context.js";
import { castEvent, castUser, Profile } from "applesauce-common/casts";
import { kinds } from "applesauce-core/helpers";
import { errorMessage, settle } from "../../helpers.js";
import { toNapProfile } from "../identity.js";
import { toRelayEventResult } from "../outbox.js";

/** Creates store-backed profile lookups */
export function createProfileService({
  timeout,
  eventStore,
  loadReplaceable,
}: Pick<CommonContext, "timeout" | "eventStore" | "loadReplaceable">): Pick<CommonServiceOptions, "getProfile"> {
  async function loadProfile(pubkey: string, approved: CommonServiceContext) {
    if (!approved.relays) return settle(castUser(pubkey, eventStore).profile$, undefined, timeout);

    // Planned lookups read only the approved relays instead of the store's loaders
    const event = await loadReplaceable(kinds.Metadata, pubkey, approved);
    return event ? castEvent(event, Profile, eventStore) : undefined;
  }

  return {
    getProfile: async (target, approved) => {
      try {
        const pubkey = toPubkey(target);
        const profile = await loadProfile(pubkey, approved);
        return {
          ok: true,
          pubkey,
          profile: profile ? toNapProfile(profile) : null,
          result: profile && toRelayEventResult(profile.event),
        };
      } catch (err) {
        return { ok: false, pubkey: "", error: errorMessage(err) };
      }
    },
  };
}
