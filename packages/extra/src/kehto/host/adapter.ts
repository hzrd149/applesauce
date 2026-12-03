import type { PermissionAdapter, ServiceRegistry } from "@kehto/runtime";
import type { ShellAdapter } from "@kehto/shell";
import type { Filter } from "applesauce-core/helpers";
import { combineLatest, startWith } from "rxjs";
import { kehtoAccount$, type KehtoAccount } from "../foundation/account.js";
import { decryptForNapplet$ } from "../foundation/encryption.js";
import { createKehtoRelayPool } from "../foundation/pool.js";
import { relaySelection$, selectRelayTier, selectWriteRelays, type KehtoRelaySelection } from "../foundation/relays.js";
import { createKehtoSigner } from "../foundation/signer.js";
import { configured$ } from "../helpers.js";
import type { KehtoContext } from "../types.js";

/** Partial shell hook groups for extending the applesauce defaults */
export type KehtoShellOverrides = {
  [Key in Exclude<keyof ShellAdapter, "services">]?: NonNullable<ShellAdapter[Key]> extends (
    ...args: never[]
  ) => unknown
    ? ShellAdapter[Key]
    : Partial<NonNullable<ShellAdapter[Key]>>;
};

/** Options for composing an applesauce-backed shell adapter */
export interface KehtoShellAdapterOptions {
  /** The complete service registry, with no services included when omitted */
  services?: ServiceRegistry;
  /** Partial shell hooks that extend the applesauce defaults */
  overrides?: KehtoShellOverrides;
}

/** Options for stopping an adapter whose services may be owned by a runtime */
export interface KehtoStopOptions {
  /** Whether to unregister services (default true; pass false after destroying the bridge) */
  services?: boolean;
}

/** A Kehto shell adapter with explicit subscription cleanup */
export interface KehtoShellAdapter extends ShellAdapter {
  /** Stops shell snapshots, services and tracked relay subscriptions */
  stop(options?: KehtoStopOptions): void;
}

/**
 * Creates an applesauce-backed shell adapter with optional host hooks and a service registry
 * @example
 * const bridge = createShellBridge(createKehtoShellAdapter({ pool, eventStore, signer: manager.active$ }));
 * window.addEventListener("message", bridge.handleMessage);
 */
export function createKehtoShellAdapter(context: KehtoContext, options?: KehtoShellAdapterOptions): KehtoShellAdapter {
  // Kehto shell hooks are synchronous, so keep a snapshot of the reactive context.
  // getUserPubkey returns null until the signer's pubkey resolves.
  let snapshot: { account?: KehtoAccount; fallbackRelays: string[]; selection: KehtoRelaySelection } = {
    account: undefined,
    fallbackRelays: [],
    selection: {},
  };
  const snapshotSubscription = combineLatest({
    account: kehtoAccount$(context).pipe(startWith(undefined)),
    fallbackRelays: configured$(context.fallbackRelays, []).pipe(startWith([])),
    selection: relaySelection$(context.pool, context.relaySelection).pipe(startWith({})),
  }).subscribe((nextSnapshot) => {
    snapshot = nextSnapshot;
  });

  const relayPool = createKehtoRelayPool(context, (event) => decryptForNapplet$(context, event));
  const subscriptions = new Map<string, () => void>();
  const services = { ...options?.services };
  const available = { isAvailable: () => true };
  let stopped = false;

  const adapter: KehtoShellAdapter = {
    stop: (stopOptions) => {
      if (stopped) return;
      stopped = true;
      snapshotSubscription.unsubscribe();
      for (const cleanup of subscriptions.values()) cleanup();
      subscriptions.clear();
      if (stopOptions?.services !== false) {
        for (const service of Object.values(services)) service?.onUnregistered?.();
      }
    },
    relayPool: {
      getRelayPool: () => relayPool,
      trackSubscription: (key, cleanup) => subscriptions.set(key, cleanup),
      untrackSubscription: (key) => {
        subscriptions.get(key)?.();
        subscriptions.delete(key);
      },
      // Scoped relays are not supported, napplets read through the shared pool
      openScopedRelay: () => {},
      closeScopedRelay: () => {},
      publishToScopedRelay: () => false,
      // Kehto's NostrFilter is structurally a NIP-01 filter
      selectRelayTier: (filters) =>
        selectRelayTier(
          context.eventStore,
          filters as Filter[],
          snapshot.account?.pubkey,
          snapshot.fallbackRelays,
          snapshot.selection,
        ),
    },
    // Kehto never reads relay settings; these only answer host code calling the adapter directly
    relayConfig: {
      addRelay: () => {},
      removeRelay: () => {},
      getRelayConfig: () => ({
        discovery: [],
        super: [],
        outbox: selectWriteRelays(context.eventStore, snapshot.account?.pubkey, snapshot.fallbackRelays),
      }),
      getNip66Suggestions: () => [],
    },
    auth: {
      getUserPubkey: () => snapshot.account?.pubkey ?? null,
      getSigner: (windowId) => createKehtoSigner(snapshot.account?.signer, context, windowId),
    },
    // Kehto never calls this; relay events are verified when added to the event store
    crypto: { verifyEvent: async (event) => context.eventStore.verifyEvent?.(event) ?? true },
    windowManager: { createWindow: () => null },
    config: { getNappUpdateBehavior: () => "banner" },
    hotkeys: { executeHotkeyFromForward: () => {} },
    // The relay pool above already reads and writes the event store
    workerRelay: { getWorkerRelay: () => null },
    common: services.common ? available : undefined,
    lists: services.lists ? available : undefined,
    upload: services.upload ? { getUploader: () => ({ rails: ["blossom"] }) } : undefined,
    services,
  };

  // These domains require both a registered service and an availability hook in kehto.
  for (const domain of ["intent", "link", "serial", "ble", "webrtc"] as const) {
    if (services[domain]) adapter[domain] = available;
  }

  const overrides = options?.overrides;
  if (overrides) {
    for (const key of Object.keys(overrides) as (keyof KehtoShellOverrides)[]) {
      applyOverride(adapter, key, overrides[key]);
    }
  }

  if (adapter.permissions) adapter.permissions = withPermissionDefaults(adapter.permissions);

  return adapter;
}

/** Fills the timer and cancellation hooks Kehto approvals need, and allows interface access to registered domains */
function withPermissionDefaults(permissions: Partial<PermissionAdapter>): PermissionAdapter {
  const { defaultDecision } = permissions;

  return {
    now: () => Date.now(),
    createCancellation: () => {
      const controller = new AbortController();
      return { signal: controller.signal, abort: () => controller.abort() };
    },
    schedule: (callback, delayMs) => {
      const timer = setTimeout(callback, delayMs);
      return () => clearTimeout(timer);
    },
    ...permissions,
    // The host only exposes the domains it registered, so using one is not a separate permission
    defaultDecision: (request, missing) =>
      missing.every((requirement) => requirement.category === "interface")
        ? "allow"
        : (defaultDecision?.(request, missing) ?? "ask"),
  };
}

/** Merges a partial hook group into the adapter's defaults, or replaces a hook function */
function applyOverride<Key extends keyof KehtoShellOverrides>(
  adapter: KehtoShellAdapter,
  key: Key,
  override: KehtoShellOverrides[Key],
) {
  const current = adapter[key];
  const isHookGroup = typeof override === "object" && override !== null && typeof current === "object";
  // A partial group merged over its complete default is a complete group
  adapter[key] = (isHookGroup ? { ...current, ...override } : override) as KehtoShellAdapter[Key];
}
