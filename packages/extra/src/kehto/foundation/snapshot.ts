import type { ApprovalSignal } from "@kehto/runtime";
import type { ISigner } from "applesauce-signers";
import { Subscription, type Observable } from "rxjs";
import { configured$ } from "../helpers.js";
import { kehtoAccount$, type KehtoAccount } from "./account.js";

/** A synchronous view of the active account and fallback relays for Kehto's synchronous planning hooks */
export interface KehtoPlanningSnapshot {
  /** The active account once its public key has resolved */
  readonly account: KehtoAccount | undefined;
  /** The current fallback relays */
  readonly fallbackRelays: string[];
  /** Stops tracking the account and fallback relays */
  dispose(): void;
}

/**
 * Tracks the active account and fallback relays from the first read, so synchronous relay plans can use them.
 * A shared account stream that is already active (as in a Kehto host) answers on the first read
 */
export function createPlanningSnapshot(config: {
  signer?: ISigner | Observable<ISigner | undefined>;
  account$?: Observable<KehtoAccount | undefined>;
  fallbackRelays?: string[] | Observable<string[]>;
}): KehtoPlanningSnapshot {
  let account: KehtoAccount | undefined;
  let fallbackRelays: string[] = [];
  let subscription: Subscription | undefined;

  function track() {
    if (subscription) return;
    subscription = new Subscription();
    // A failing source leaves the snapshot empty, so plans fail instead of throwing unhandled errors
    subscription.add(kehtoAccount$(config).subscribe({ next: (current) => (account = current), error: () => {} }));
    subscription.add(
      configured$(config.fallbackRelays, []).subscribe({
        next: (relays) => (fallbackRelays = relays),
        error: () => {},
      }),
    );
  }

  return {
    get account() {
      track();
      return account;
    },
    get fallbackRelays() {
      track();
      return fallbackRelays;
    },
    dispose: () => {
      subscription?.unsubscribe();
      subscription = undefined;
    },
  };
}

/** Returns an AbortSignal that aborts with Kehto's approval signal */
export function toAbortSignal(signal?: ApprovalSignal): AbortSignal | undefined {
  if (!signal || signal instanceof AbortSignal) return signal;

  const controller = new AbortController();
  if (signal.aborted) controller.abort();
  else signal.addEventListener("abort", () => controller.abort(), { once: true });
  return controller.signal;
}
