import type { ServiceHandler, ServiceRuntimeContext } from "@kehto/runtime";
import {
  createCvmService,
  type CvmRequestMessage,
  type CvmService,
  type CvmServiceOptions,
  type CvmTransport,
} from "@kehto/services";
import { createNostrCvmTransport, type NostrCvmTransportOptions } from "@kehto/services/cvm-nostr-transport";
import type { Filter } from "applesauce-core/helpers";
import type { PublishResponse } from "applesauce-relay";
import { Subscription } from "rxjs";
import { subscribeThroughStore, type KehtoPoolContext } from "../foundation/pool.js";

/** Options for an ephemeral-key ContextVM service over the host's shared relay pool */
export interface KehtoCvmOptions {
  /** The discovery and request relays used when no explicit relay hints are supplied */
  defaultRelays?: string[];
  /** The default MCP request timeout in milliseconds */
  timeoutMs?: number;
  /** The client information advertised during MCP initialization */
  clientInfo?: NostrCvmTransportOptions["clientInfo"];
  /** The idle interval before probing an open stream in milliseconds */
  streamIdleTimeoutMs?: number;
  /** The deadline for an open stream's keepalive response in milliseconds */
  streamProbeTimeoutMs?: number;
}

/** A ContextVM service with explicit, idempotent cleanup */
export interface KehtoCvmService extends ServiceHandler {
  /** Releases all window transports without closing the shared pool or store */
  dispose(): void;
}

/** A ContextVM transport owning one ephemeral client identity and its subscriptions */
export interface KehtoCvmTransport extends CvmTransport {
  /** Releases transport resources without closing the shared pool or clearing the store */
  dispose(): void;
}

/** Creates an encrypted ContextVM transport with its own ephemeral key over the shared pool and store */
export function createCvmTransport(context: KehtoPoolContext, options: KehtoCvmOptions = {}): KehtoCvmTransport {
  const subscriptions = new Subscription();
  const transport = createNostrCvmTransport({
    ...options,
    // Never use the active account to sign MCP traffic or expose its keys.
    pool: {
      subscribe: (relays, filter, params) => {
        if (subscriptions.closed) throw new Error("CVM transport disposed");
        const subscription = subscribeThroughStore(context, relays, [filter as Filter]).subscribe((item) => {
          if (item === "EOSE") params.oneose?.();
          else params.onevent?.(item);
        });
        subscriptions.add(subscription);

        const close = () => subscription.unsubscribe();
        if (params.signal?.aborted) close();
        else params.signal?.addEventListener("abort", close, { once: true });

        return { close };
      },
      publish: async (relays, event, publishOptions) => {
        if (subscriptions.closed) throw new Error("CVM transport disposed");
        const signal = publishOptions?.signal;
        if (signal?.aborted) throw new Error("policy denied");

        // Applesauce publishes cannot be cancelled, so stop waiting once the operation is aborted
        const results = await new Promise<PublishResponse[]>((resolve, reject) => {
          const abort = () => reject(new Error("policy denied"));
          signal?.addEventListener("abort", abort, { once: true });

          context.pool
            .publish(relays, event)
            .then(resolve, reject)
            .finally(() => signal?.removeEventListener("abort", abort));
        });

        if (!results.some((result) => result.ok)) {
          throw new Error(results[0]?.message ?? "No relay accepted the CVM event");
        }

        context.eventStore.add(event);
      },
    },
  });

  return {
    ...transport,
    discover: async (...args) => {
      if (subscriptions.closed) throw new Error("CVM transport disposed");
      return transport.discover(...args);
    },
    request: async (...args) => {
      if (subscriptions.closed) throw new Error("CVM transport disposed");
      return transport.request(...args);
    },
    onEvent: (handler) => {
      if (subscriptions.closed) return { close: () => {} };
      return transport.onEvent(handler);
    },
    dispose: () => {
      if (subscriptions.closed) return;
      subscriptions.unsubscribe();
      transport.dispose();
    },
  };
}

/** Creates Kehto service options owning one ContextVM transport that the service or caller must dispose */
export function createCvmOptions(
  context: KehtoPoolContext,
  options: KehtoCvmOptions = {},
): CvmServiceOptions & { transport: KehtoCvmTransport } {
  return { transport: createCvmTransport(context, options) };
}

// Kehto's service gives each request its own deadline, so apply the configured default where the napplet sets none.
function withDefaultTimeout<T extends { type: string }>(message: T, timeoutMs: number | undefined): T {
  if (timeoutMs === undefined || message.type !== "cvm.request") return message;

  const request = message as unknown as CvmRequestMessage;
  if (request.options?.timeoutMs !== undefined) return message;

  return { ...message, options: { ...request.options, timeoutMs } };
}

/** Creates a ContextVM service with isolated window sessions and shell-owned ephemeral keys */
export function createKehtoCvmService(context: KehtoPoolContext, options: KehtoCvmOptions = {}): KehtoCvmService {
  const windows = new Map<string, CvmService>();
  let runtimeContext: ServiceRuntimeContext | undefined;
  let disposed = false;

  function destroyWindow(windowId: string) {
    const window = windows.get(windowId);
    if (!window) return;

    // Invalidate pending replies before disposing the transport's requests.
    windows.delete(windowId);
    window.dispose();
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    for (const windowId of windows.keys()) destroyWindow(windowId);
  }

  // Each window's Kehto service authorizes its operations through the runtime it is attached to
  function attach(registeredContext: ServiceRuntimeContext) {
    runtimeContext = registeredContext;
    for (const window of windows.values()) window.onRegistered?.(registeredContext);
  }

  function detach() {
    runtimeContext = undefined;
    dispose();
  }

  function revokeWindow(windowId: string) {
    windows.get(windowId)?.onPermissionRevoked?.(windowId);
  }

  return {
    descriptor: { name: "cvm", version: "1.0.0", description: "Applesauce-backed NAP-CVM service" },
    handleMessage: (windowId, message, send) => {
      if (disposed || !["cvm.discover", "cvm.request", "cvm.close"].includes(message.type)) return;

      let window = windows.get(windowId);
      if (!window) {
        window = createCvmService(createCvmOptions(context, options));
        if (runtimeContext) window.onRegistered?.(runtimeContext);
        windows.set(windowId, window);
      }

      const currentWindow = window;
      const windowMessage = withDefaultTimeout(message, options.timeoutMs);
      window.handleMessage(windowId, windowMessage, (reply) => {
        if (windows.get(windowId) === currentWindow) send(reply);
      });
    },
    onRegistered: attach,
    onUnregistered: detach,
    onPermissionRevoked: revokeWindow,
    onWindowDestroyed: destroyWindow,
    dispose,
  };
}
