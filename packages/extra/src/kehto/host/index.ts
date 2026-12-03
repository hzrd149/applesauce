import type { ServiceRuntimeContext } from "@kehto/runtime";
import { fetchBlob, resolveNapplet } from "@kehto/nip/5d";
import { createShellBridge, originRegistry } from "@kehto/shell";
import { castUser } from "applesauce-common/casts";
import { mergeBlossomServers } from "applesauce-common/helpers";
import { distinctUntilChanged, map, skip } from "rxjs";
import { kehtoAccount$ } from "../foundation/account.js";
import { configured$, settle } from "../helpers.js";
import { createKehtoShellAdapter } from "./adapter.js";
import type { KehtoContext } from "../types.js";
import { cleanupAll } from "./cleanup.js";
import { createNappletInstance } from "./instance.js";
import type { KehtoHost, KehtoHostOptions, KehtoNappletInstance } from "./types.js";

export type * from "./types.js";

// Not a valid NIP-5D domain, so it can never collide with a napplet-facing service
const HOST_CONTEXT_SERVICE = "applesauce:host";

/**
 * Creates a browser host with applesauce services, message routing, and per-instance cleanup
 * @throws if called outside a browser or readyTimeout is not a positive finite number
 */
export function createKehtoHost(context: KehtoContext, options: KehtoHostOptions = {}): KehtoHost {
  if (typeof window === "undefined") throw new Error("Kehto hosts require a browser window");
  const readyTimeout = options.readyTimeout ?? 10000;
  if (!Number.isFinite(readyTimeout) || readyTimeout <= 0) throw new Error("readyTimeout must be positive and finite");

  const adapter = createKehtoShellAdapter(context, { services: options.services, overrides: options.shell });
  let runtimeContext: ServiceRuntimeContext | undefined;
  const instances = new Map<string, ReturnType<typeof createNappletInstance>>();
  const fetchController = new AbortController();
  let destroyed = false;

  const onNappletMessage = adapter.onNappletMessage;
  adapter.onNappletMessage = (windowId, message) => {
    if (message.type === "shell.ready") {
      const controller = instances.get(windowId);
      const port = originRegistry.getPort(windowId);

      // Kehto observes messages before synchronously registering the session
      // and queuing shell.init. Check after dispatch, without requiring a guest acknowledgment.
      queueMicrotask(() => {
        if (destroyed || !controller || instances.get(windowId) !== controller) return;
        if (!port || originRegistry.getPort(windowId) !== port) return;
        if (!bridge.runtime.sessionRegistry.isRegistered(windowId)) return;
        if (!bridge.runtime.permissions) return controller.handleShellReady();

        void admit(windowId, controller.instance).then((admitted) => {
          if (destroyed || instances.get(windowId) !== controller) return;
          if (!admitted) return controller.instance.destroy();
          admittedWindows.add(windowId);
          bridge.releaseDeferred(windowId);
          controller.handleShellReady();
        });
      });
    }

    onNappletMessage?.(windowId, message);
  };

  // With permissions, Kehto drops domain messages from a session it has not admitted, so hold them until admission
  const admittedWindows = new Set<string>();
  const admissions = new Map<string, Promise<boolean>>();
  const filterNappletMessage = adapter.filterNappletMessage;
  adapter.filterNappletMessage = (windowId, message) => {
    if (adapter.permissions && !admittedWindows.has(windowId)) return "defer";
    return filterNappletMessage?.(windowId, message) ?? "dispatch";
  };

  /** Admits the domains the host granted at mount, once per window */
  function admit(windowId: string, instance: KehtoNappletInstance) {
    let admission = admissions.get(windowId);
    if (!admission) {
      const domains = (instance.environment?.capabilities.domains ?? []).filter((domain) => domain !== "shell");
      admission = bridge.runtime
        .permissions!.admit(windowId, { available: domains, required: [], optional: domains })
        .then((result) => result.status === "admitted")
        .catch(() => false);
      admissions.set(windowId, admission);
    }
    return admission;
  }

  const onNappletRevoked = adapter.onNappletRevoked;
  adapter.onNappletRevoked = (revocation) => {
    // Destroying an instance removes it from the map before revoking, so a host-initiated
    // revocation skips this lookup and only reaches the application hook.
    try {
      instances.get(revocation.windowId)?.instance.destroy();
    } finally {
      onNappletRevoked?.(revocation);
    }
  };

  const bridge = createShellBridge(adapter);

  // Capture the runtime's send and capability checks through a private service. It is not in
  // adapter.services, so the shell never advertises it, and without messageCapabilities (and with a
  // name that is not a valid domain) the runtime never routes napplet messages to it.
  bridge.runtime.registerService(HOST_CONTEXT_SERVICE, {
    descriptor: { name: HOST_CONTEXT_SERVICE, version: "1.0.0", description: "Applesauce host runtime attachment" },
    handleMessage: () => {},
    onRegistered: (registeredContext) => {
      runtimeContext = registeredContext;
    },
    onUnregistered: () => {
      runtimeContext = undefined;
    },
  });

  function assertActive() {
    if (destroyed) throw new Error("Kehto host is destroyed");
  }

  function handleMessage(event: MessageEvent) {
    const source = event.source as Window | null;
    const windowId = source ? originRegistry.getWindowId(source) : undefined;
    if (!windowId || !instances.has(windowId)) return;

    bridge.handleMessage(event);
  }

  window.addEventListener("message", handleMessage);
  const identitySubscription = kehtoAccount$(context)
    .pipe(
      map((account) => account?.pubkey ?? ""),
      distinctUntilChanged(),
      skip(1),
    )
    .subscribe((pubkey) => bridge.publishIdentityChanged(pubkey));

  return {
    bridge,
    async resolve(event, resolveOptions) {
      assertActive();
      let source: "cache" | "fetch" = "cache";
      const resolved = await resolveNapplet({
        event,
        cache: resolveOptions?.cache ?? options.cache,
        fetchBlob: async (hash, servers) => {
          assertActive();
          source = "fetch";
          if (resolveOptions?.fetchBlob) return resolveOptions.fetchBlob(hash, servers);
          const authorServers = await settle(
            castUser(event.pubkey, context.eventStore).blossomServers$,
            [],
            servers.length ? 0 : (context.timeout ?? 4000),
          );
          assertActive();
          const preferred = mergeBlossomServers<string | URL>([...servers], authorServers).map(String);
          const locations = preferred.length
            ? preferred
            : await settle(configured$(context.fallbackBlossomServers, []), [], context.timeout ?? 4000);
          return fetchBlob(locations, hash, async (url) => {
            assertActive();
            const response = await (options.fetch ?? fetch)(url, { signal: fetchController.signal });
            if (!response.ok) throw new Error(`Artifact fetch failed: ${response.status}`);
            return new Uint8Array(await response.arrayBuffer());
          });
        },
      });
      assertActive();
      const controller = createNappletInstance(resolved, source, {
        adapter,
        bridge,
        readyTimeout,
        assertHostActive: assertActive,
        getRuntimeContext: () => runtimeContext,
        onDestroy: (windowId) => {
          instances.delete(windowId);
          admissions.delete(windowId);
          admittedWindows.delete(windowId);
        },
      });
      instances.set(controller.instance.windowId, controller);
      return controller.instance;
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      fetchController.abort();
      window.removeEventListener("message", handleMessage);
      identitySubscription.unsubscribe();
      runtimeContext = undefined;
      const instanceCleanups = [...instances.values()].map(
        ({ instance }) =>
          () =>
            instance.destroy(),
      );
      cleanupAll([...instanceCleanups, () => bridge.destroy(), () => adapter.stop({ services: false })]);
    },
  };
}
