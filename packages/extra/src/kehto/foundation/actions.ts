import type { ApprovalSignal } from "@kehto/runtime";
import { ActionRunner } from "applesauce-actions";
import type { EventStore } from "applesauce-core";
import type { NostrEvent } from "applesauce-core/helpers";
import type { RelayPool } from "applesauce-relay";
import type { ISigner } from "applesauce-signers";
import type { KehtoSignRequest } from "../types.js";
import { errorMessage } from "../helpers.js";
import type { KehtoAccount } from "./account.js";
import { createAccountExecutor } from "./operation.js";
import { publishThroughStore } from "./pool.js";
import { createApprovingSigner } from "./signer.js";

/** The guarded tools available during a social action */
export type ActionTools = {
  /** The action runner using the guarded signer and publisher */
  runner: ActionRunner;
  /** The signer guarded by the operation signal */
  signer: ISigner;
  /** The account owning the action */
  account: KehtoAccount;
  /** The signal invalidating the action */
  signal: AbortSignal;
  /** The publisher routing and saving signed events */
  publish: (event: NostrEvent, relays?: string[]) => Promise<void>;
};

/** Dependencies for approved and account-scoped actions */
export interface ActionExecutorOptions {
  /** The shared event store */
  eventStore: EventStore;
  /** The pool used to publish events */
  pool: RelayPool;
  /** The host callback approving signing requests */
  approve?: (request: KehtoSignRequest) => boolean | Promise<boolean>;
  /** The executor owning the account operation lifecycle */
  withAccount: ReturnType<typeof createAccountExecutor>;
  /** The loader resolving publication relays for an account */
  writeRelays: (pubkey: string) => Promise<string[]>;
}

/** The relays and approval Kehto granted a planned action */
export interface ApprovedActionPlan {
  /** The approved relays, the only destinations a planned action may contact */
  relays?: readonly string[];
  /** The signal revoked when the approval ends */
  signal?: ApprovalSignal;
}

/** Creates an action executor with approval, guarded signing, and store-backed publishing */
export function createActionExecutor(config: ActionExecutorOptions) {
  const { eventStore, withAccount, writeRelays } = config;

  async function runAction(
    windowId: string,
    action: (tools: ActionTools) => Promise<void>,
    plan: ApprovedActionPlan = {},
  ) {
    try {
      return await withAccount(async ({ account, signal }) => {
        // A timed-out prompt or ended approval must never sign or publish later.
        const assertActive = () => {
          signal.throwIfAborted();
          if (plan.signal?.aborted) throw new Error("policy denied");
        };
        const signer: ISigner = {
          nip04: account.signer.nip04,
          nip44: account.signer.nip44,
          getPublicKey: async () => {
            assertActive();
            return account.pubkey;
          },
          signEvent: async (template) => {
            assertActive();
            const event = await createApprovingSigner(account.signer, {
              windowId,
              approve: async (request) => {
                assertActive();
                if (!config.approve) throw new Error("No approval callback configured");
                const approved = await config.approve(request);
                assertActive();
                return approved;
              },
              minimumTimestamp: template.created_at,
            })!.signEvent(template);
            assertActive();
            return event;
          },
        };
        let publishedEvent: NostrEvent | undefined;
        const publish = async (signed: NostrEvent, relays?: string[]) => {
          // Planned actions publish only to the relays the user approved
          const destinations = plan.relays
            ? [...plan.relays]
            : relays?.length
              ? relays
              : await writeRelays(account.pubkey);
          assertActive();
          await publishThroughStore(config, destinations, signed);
          assertActive();
          publishedEvent = signed;
        };
        const runner = new ActionRunner(eventStore, signer, publish);
        // The guarded publisher inserts events after checking account ownership.
        runner.saveToStore = false;
        await action({ runner, signer, publish, account, signal });
        assertActive();
        return { ok: true, event: publishedEvent, eventId: publishedEvent?.id };
      });
    } catch (err) {
      return { ok: false, error: errorMessage(err) };
    }
  }

  return runAction;
}
