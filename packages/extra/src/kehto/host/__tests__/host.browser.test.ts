import { CacheStorageNappletArtifactCache } from "@kehto/nip/5d";
import type { ServiceHandler } from "@kehto/runtime";
import { originRegistry } from "@kehto/shell";
import { EventStore } from "applesauce-core";
import { finalizeEvent } from "applesauce-core/helpers";
import type { RelayPool } from "applesauce-relay";
import { PrivateKeySigner, type ISigner } from "applesauce-signers";
import { BehaviorSubject, Subject } from "rxjs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createKehtoOutboxService } from "../../services.js";
import { createKehtoCvmService } from "../../services/cvm.js";
import { createKehtoHost, type KehtoHost } from "../index.js";

const hosts: KehtoHost[] = [];
const frames: HTMLIFrameElement[] = [];
const cacheNames: string[] = [];
const key = new Uint8Array(32).fill(1);

function createHost(options: Parameters<typeof createKehtoHost>[1] = {}) {
  const eventStore = new EventStore();
  const pool = {
    req: vi.fn(() => new Subject()),
    publish: vi.fn(),
    close: vi.fn(),
  };
  const signer = new BehaviorSubject<ISigner | undefined>(undefined);
  const host = createKehtoHost({ eventStore, pool: pool as unknown as RelayPool, signer, timeout: 10 }, options);
  host.bridge.runtime.aclState.clear();
  hosts.push(host);
  return { host, eventStore, pool, signer };
}

async function artifact(html = "<!doctype html><html><body>Napplet</body></html>") {
  const bytes = new TextEncoder().encode(html);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const hash = [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  const event = finalizeEvent(
    {
      kind: 35129,
      content: "Test napplet",
      created_at: 1,
      tags: [
        ["d", "test"],
        ["x", hash],
      ],
    },
    key,
  );
  return { event, fetchBlob: async () => bytes };
}

function frame() {
  const iframe = document.createElement("iframe");
  document.body.append(iframe);
  frames.push(iframe);
  return iframe;
}

function service(name: string): ServiceHandler {
  return {
    descriptor: { name, version: "1.0.0" },
    handleMessage: vi.fn(),
    onRegistered: vi.fn(),
    onWindowDestroyed: vi.fn(),
    onUnregistered: vi.fn(),
  };
}

afterEach(async () => {
  for (const host of hosts.splice(0)) host.destroy();
  for (const iframe of frames.splice(0)) iframe.remove();
  vi.restoreAllMocks();
  await Promise.all(cacheNames.splice(0).map((name) => caches.delete(name)));
});

describe("browser napplet host", () => {
  it("delivers an intent exactly once to the injected SDK callback", async () => {
    const custom = service("intent");
    const { host } = createHost({ services: { intent: custom } });
    const fixture = await artifact(`<html><body><script>
      window.napplet.intent.onDelivery((delivery) => {
        window.napplet.intent.available(JSON.stringify(delivery)).catch(() => {});
      });
      window.napplet.intent.onChanged(() => {
        window.napplet.intent.available("barrier").catch(() => {});
      });
    </script></body></html>`);
    const instance = await host.resolve(fixture.event, fixture);
    instance.mount(frame());
    await instance.whenReady();

    const delivery = { sender: "host", archetype: "test", action: "open", convention: "napplet:test/open" };
    expect(instance.send({ type: "intent.deliver", delivery })).toBe(true);
    expect(instance.send({ type: "intent.changed", availability: {} })).toBe(true);
    await vi.waitFor(() => expect(custom.handleMessage).toHaveBeenCalledTimes(2));
    const received = vi.mocked(custom.handleMessage).mock.calls.map(([, message]) => message);
    expect(received).toEqual([
      expect.objectContaining({ type: "intent.available", archetype: JSON.stringify(delivery) }),
      expect.objectContaining({ type: "intent.available", archetype: "barrier" }),
    ]);
  });

  it.each(["load-first", "ready-first"])("waits for both readiness signals (%s)", async (ordering) => {
    const observed = vi.fn();
    const { host } = createHost({ shell: { onNappletMessage: observed } });
    const fixture = await artifact();
    const instance = await host.resolve(fixture.event, fixture);
    const iframe = frame();
    const settled = vi.fn();
    void instance.whenReady().then(settled);

    if (ordering === "load-first") {
      const dispatch = host.bridge.handleMessage;
      const pending: MessageEvent[] = [];
      vi.spyOn(host.bridge, "handleMessage").mockImplementation((event) => pending.push(event));
      const loaded = new Promise<void>((resolve) => iframe.addEventListener("load", () => resolve(), { once: true }));
      instance.mount(iframe);
      await loaded;
      await vi.waitFor(() => expect(pending).toHaveLength(1));
      expect(settled).not.toHaveBeenCalled();
      expect(observed).not.toHaveBeenCalled();
      dispatch(pending[0]);
    } else {
      const addListener = iframe.addEventListener.bind(iframe);
      let loadListener: EventListener | undefined;
      vi.spyOn(iframe, "addEventListener").mockImplementation((type, listener, options) => {
        if (type === "load") loadListener = listener as EventListener;
        else addListener(type, listener, options);
      });
      instance.mount(iframe);
      await vi.waitFor(() => expect(observed).toHaveBeenCalledWith(instance.windowId, { type: "shell.ready" }));
      expect(host.bridge.runtime.sessionRegistry.isRegistered(instance.windowId)).toBe(true);
      expect(settled).not.toHaveBeenCalled();
      loadListener!.call(iframe, new Event("load"));
    }

    await instance.whenReady();
    expect(settled).toHaveBeenCalledOnce();
    const port = originRegistry.getPort(instance.windowId)!;
    port.dispatchEvent(new MessageEvent("message", { data: { type: "shell.ready" } }));
    await Promise.resolve();
    expect(settled).toHaveBeenCalledOnce();
    expect(observed).toHaveBeenCalledTimes(2);
  });

  it.each(["destroy", "revoke"])("does not accept deferred readiness after %s", async (action) => {
    const revoked = vi.fn();
    const { host } = createHost({
      shell: {
        onNappletMessage(windowId, message) {
          if (message.type !== "shell.ready") return;
          if (action === "destroy") instance.destroy();
          else host.bridge.revokeNapplet(windowId);
        },
        onNappletRevoked: revoked,
      },
    });
    const fixture = await artifact();
    const instance = await host.resolve(fixture.event, fixture);
    instance.mount(frame());
    await expect(instance.whenReady()).rejects.toThrow("destroyed");
    await Promise.resolve();
    expect(instance.destroyed).toBe(true);
    expect(host.bridge.runtime.sessionRegistry.isRegistered(instance.windowId)).toBe(false);
    expect(originRegistry.getPort(instance.windowId)).toBeUndefined();
    expect(revoked).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ windowId: instance.windowId, reason: "host" }),
    );
  });

  it("keeps separate hosts isolated", async () => {
    const firstMessages = vi.fn();
    const secondMessages = vi.fn();
    const first = createHost({ shell: { onNappletMessage: firstMessages } }).host;
    const second = createHost({ shell: { onNappletMessage: secondMessages } }).host;
    const fixture = await artifact();
    const firstInstance = await first.resolve(fixture.event, fixture);
    const secondInstance = await second.resolve(fixture.event, fixture);
    firstInstance.mount(frame());
    secondInstance.mount(frame());
    await Promise.all([firstInstance.whenReady(), secondInstance.whenReady()]);
    expect(firstMessages).toHaveBeenCalledExactlyOnceWith(firstInstance.windowId, { type: "shell.ready" });
    expect(secondMessages).toHaveBeenCalledExactlyOnceWith(secondInstance.windowId, { type: "shell.ready" });
    first.destroy();
    expect(secondInstance.destroyed).toBe(false);
  });

  it.each(["domain", "session", "revoked-port", "permission"])(
    "rejects intent delivery without %s",
    async (missing) => {
      const { host } = createHost({ services: missing === "domain" ? {} : { intent: service("intent") } });
      const fixture = await artifact();
      const instance = await host.resolve(fixture.event, fixture);
      instance.mount(frame());
      await instance.whenReady();
      if (missing === "permission") {
        host.bridge.runtime.aclState.revoke("", instance.resolved.dTag, instance.resolved.aggregateHash, "intent:read");
      }
      if (missing === "session") host.bridge.runtime.sessionRegistry.unregister(instance.windowId);
      if (missing === "revoked-port") {
        originRegistry.getPort(instance.windowId)!.dispatchEvent(new Event("messageerror"));
        expect(instance.destroyed).toBe(true);
      }
      expect(
        instance.send({
          type: "intent.deliver",
          delivery: { sender: "host", archetype: "test", action: "open", convention: "napplet:test/open" },
        }),
      ).toBe(false);
    },
  );

  it("mounts two instances of one artifact and tears down each independently", async () => {
    const custom = service("intent");
    const { host, pool, signer } = createHost({ services: { intent: custom } });
    const fixture = await artifact();
    const first = await host.resolve(fixture.event, fixture);
    const second = await host.resolve(fixture.event, fixture);
    expect(first.windowId).not.toBe(second.windowId);
    expect(first.source).toBe("fetch");
    const firstFrame = frame();
    first.mount(firstFrame);
    second.mount(frame());
    await Promise.all([first.whenReady(), second.whenReady()]);

    expect(first.environment?.capabilities.domains).toContain("intent");
    expect(originRegistry.getWindowId(first.window!)).toBe(first.windowId);
    expect(firstFrame.getAttribute("sandbox")).toBe("allow-scripts");
    expect(firstFrame.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(custom.onRegistered).toHaveBeenCalledOnce();
    first.destroy();
    first.destroy();
    expect(custom.onWindowDestroyed).toHaveBeenCalledExactlyOnceWith(first.windowId);
    expect(host.bridge.runtime.sessionRegistry.isRegistered(first.windowId)).toBe(false);
    expect(host.bridge.runtime.sessionRegistry.isRegistered(second.windowId)).toBe(true);
    expect(second.destroyed).toBe(false);
    expect(custom.onUnregistered).not.toHaveBeenCalled();

    host.destroy();
    host.destroy();
    expect(custom.onUnregistered).toHaveBeenCalledOnce();
    expect(custom.onWindowDestroyed).toHaveBeenCalledTimes(2);
    expect(second.window).toBeUndefined();
    expect(signer.observed).toBe(false);
    expect(pool.close).not.toHaveBeenCalled();
  });

  it("routes messages from registered windows and applies recipient ACL checks", async () => {
    const custom = service("intent");
    const { host } = createHost({ services: { intent: custom } });
    const fixture = await artifact();
    const instance = await host.resolve(fixture.event, fixture);
    expect(instance.send({ type: "intent.deliver" })).toBe(false);
    instance.mount(frame());
    await instance.whenReady();

    // Default policy grants reads; unknown host message types are never delivered.
    expect(instance.send({ type: "unknown.push" })).toBe(false);
    expect(instance.send({ type: "intent.changed", availability: {} })).toBe(true);
    expect(
      instance.send({
        type: "intent.deliver",
        delivery: { sender: "host", archetype: "test", action: "open", convention: "napplet:test/open" },
      }),
    ).toBe(true);
    host.bridge.runtime.aclState.block("", instance.resolved.dTag, instance.resolved.aggregateHash);
    expect(instance.send({ type: "intent.changed", availability: {} })).toBe(false);
    expect(
      instance.send({
        type: "intent.deliver",
        delivery: { sender: "host", archetype: "test", action: "open", convention: "napplet:test/open" },
      }),
    ).toBe(false);
  });

  it("sends runtime pushes without any user services", async () => {
    const { host } = createHost();
    const fixture = await artifact();
    const instance = await host.resolve(fixture.event, fixture);
    instance.mount(frame());
    await instance.whenReady();

    expect(instance.environment?.services).toEqual([]);
    expect(instance.send({ type: "identity.changed", pubkey: "" })).toBe(true);
  });

  it("advertises the CVM service and routes napplet discovery through the shared pool", async () => {
    const eventStore = new EventStore();
    const pool = { req: vi.fn(() => new Subject()), publish: vi.fn(), close: vi.fn() };
    const context = { eventStore, pool: pool as unknown as RelayPool, signer: new BehaviorSubject(undefined) };
    const cvm = createKehtoCvmService(context, { defaultRelays: ["wss://cvm.example.com"] });
    const { host } = createHost({ services: { cvm } });
    const fixture = await artifact(`<html><body><script>
      window.napplet.shell.onReady(() => window.napplet.cvm.discover().catch(() => {}));
    </script></body></html>`);

    const instance = await host.resolve(fixture.event, fixture);
    instance.mount(frame());
    await instance.whenReady();

    expect(instance.environment?.services).toContain("cvm");
    // Kehto's transport asks for ContextVM server announcements through the host's shared pool
    await vi.waitFor(() =>
      expect(pool.req).toHaveBeenCalledWith(
        ["wss://cvm.example.com"],
        [expect.objectContaining({ kinds: [11316, 11317] })],
      ),
    );
  });

  it("publishes with relay hints when the shell has permissions", async () => {
    const eventStore = new EventStore();
    const pool = {
      req: vi.fn(() => new Subject()),
      publish: vi.fn(async (relays: string[]) => relays.map((from) => ({ from, ok: true }))),
      close: vi.fn(),
    };
    const context = {
      eventStore,
      pool: pool as unknown as RelayPool,
      signer: new PrivateKeySigner(key),
      fallbackRelays: ["wss://fallback.example.com/"],
      allowRelayHints: true,
      approve: () => true,
      timeout: 10,
    };
    const prompt = vi.fn(async () => ({ effect: "allow" as const, lifetime: "once" as const }));
    const results = service("intent");
    const host = createKehtoHost(context, {
      services: { outbox: createKehtoOutboxService(context), intent: results },
      shell: { permissions: { prompt } },
    });
    host.bridge.runtime.aclState.clear();
    hosts.push(host);
    const fixture = await artifact(`<html><body><script>
      window.napplet.shell.onReady(async () => {
        const template = { kind: 1, content: "proof", tags: [], created_at: Math.floor(Date.now() / 1000) };
        const result = await window.napplet.outbox
          .publish(template, { relays: ["wss://hint.example.com"] })
          .catch((error) => ({ error: String(error) }));
        window.napplet.intent.available(JSON.stringify(result)).catch(() => {});
      });
    </script></body></html>`);

    const instance = await host.resolve(fixture.event, fixture);
    instance.mount(frame());
    await instance.whenReady();

    await vi.waitFor(() => expect(results.handleMessage).toHaveBeenCalled());
    const [, message] = vi.mocked(results.handleMessage).mock.calls[0];
    const result = JSON.parse((message as { archetype: string }).archetype);
    expect(result).not.toHaveProperty("error");
    expect(pool.publish).toHaveBeenCalledWith(
      ["wss://fallback.example.com/", "wss://hint.example.com/"],
      expect.objectContaining({ content: "proof" }),
    );
    // One approval names the outbox and both relay origins
    expect(prompt).toHaveBeenCalledOnce();
    const scopes = prompt.mock.calls[0][0].missing.map((requirement) => requirement.scope.value);
    expect(scopes).toEqual(expect.arrayContaining(["wss://fallback.example.com", "wss://hint.example.com"]));
  });

  it("routes napplet messages to class-based services", async () => {
    class ClassService implements ServiceHandler {
      descriptor = { name: "intent", version: "1.0.0" };
      received: string[] = [];
      handleMessage(_windowId: string, message: { type: string }) {
        this.received.push(message.type);
      }
    }
    const custom = new ClassService();
    const { host } = createHost({ services: { intent: custom } });
    const fixture = await artifact(`<html><body><script>
      window.napplet.shell.onReady(() => {
        window.napplet.intent.available("test").catch(() => {});
      });
    </script></body></html>`);
    const instance = await host.resolve(fixture.event, fixture);
    instance.mount(frame());
    await instance.whenReady();

    await vi.waitFor(() => expect(custom.received).toEqual(["intent.available"]));
  });

  it("keeps identical request IDs scoped to their source windows", async () => {
    const custom = service("intent");
    const { host } = createHost({ services: { intent: custom } });
    const fixture = await artifact(`<html><body><script>
      crypto.randomUUID = () => "same";
      window.napplet.shell.onReady(() => {
        window.napplet.intent.available("test").catch(() => {});
      });
    </script></body></html>`);
    const first = await host.resolve(fixture.event, fixture);
    const second = await host.resolve(fixture.event, fixture);
    first.mount(frame());
    second.mount(frame());
    await Promise.all([first.whenReady(), second.whenReady()]);
    await vi.waitFor(() => expect(custom.handleMessage).toHaveBeenCalledTimes(2));
    const callers = vi
      .mocked(custom.handleMessage)
      .mock.calls.map(([windowId, message]) => [windowId, "id" in message ? message.id : undefined]);
    expect(callers).toEqual(
      expect.arrayContaining([
        [first.windowId, "same"],
        [second.windowId, "same"],
      ]),
    );
  });

  it("does not route an unregistered iframe to services", async () => {
    const custom = service("intent");
    createHost({ services: { intent: custom } });
    const iframe = frame();
    window.dispatchEvent(
      new MessageEvent("message", {
        source: iframe.contentWindow,
        data: { type: "intent.available", id: "same", archetype: "test" },
      }),
    );
    expect(custom.handleMessage).not.toHaveBeenCalled();
  });

  it("uses the default Blossom fetcher and reuses verified cached artifacts", async () => {
    const cacheName = `applesauce-host-test-${crypto.randomUUID()}`;
    cacheNames.push(cacheName);
    const cache = new CacheStorageNappletArtifactCache({ cacheName });
    const fixture = await artifact();
    const bytes = await fixture.fetchBlob();
    const event = finalizeEvent(
      {
        ...fixture.event,
        tags: [...fixture.event.tags, ["server", "https://blossom.example/"]],
      },
      key,
    );
    const fetchArtifact = vi.fn(async () => new Response(bytes));
    const { host } = createHost({ cache, fetch: fetchArtifact });
    const first = await host.resolve(event);
    const second = await host.resolve(event);
    expect(first.source).toBe("fetch");
    expect(second.source).toBe("cache");
    expect(fetchArtifact).toHaveBeenCalledExactlyOnceWith(
      `https://blossom.example/${event.tags.find((tag) => tag[0] === "x")![1]}`,
      { signal: expect.any(AbortSignal) },
    );
  });

  it("broadcasts account changes through the bridge and stops observing on shutdown", async () => {
    const { host, signer } = createHost();
    const publishIdentity = vi.spyOn(host.bridge, "publishIdentityChanged");
    const fixture = await artifact();
    const account: ISigner = {
      getPublicKey: async () => fixture.event.pubkey,
      signEvent: async (template) => finalizeEvent(template, key),
    };
    signer.next(account);
    await vi.waitFor(() => expect(publishIdentity).toHaveBeenCalledWith(expect.any(String)));
    expect(publishIdentity).toHaveBeenLastCalledWith(await account.getPublicKey());
    signer.next(undefined);
    expect(publishIdentity).toHaveBeenLastCalledWith("");
    host.destroy();
    expect(signer.observed).toBe(false);
  });

  it("rejects invalid artifact bytes without registering a window", async () => {
    const { host } = createHost();
    const fixture = await artifact();
    await expect(host.resolve(fixture.event, { fetchBlob: async () => new Uint8Array([1]) })).rejects.toThrow();
  });

  it("does not create an instance when resolution finishes after destruction", async () => {
    const { host } = createHost();
    const fixture = await artifact();
    let release!: (bytes: Uint8Array) => void;
    const pending = host.resolve(fixture.event, {
      fetchBlob: () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    });
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    host.destroy();
    release(await fixture.fetchBlob());
    await expect(pending).rejects.toThrow("host is destroyed");
    await expect(host.resolve(fixture.event, fixture)).rejects.toThrow("host is destroyed");
  });

  it("rejects readiness on destruction before mounting and prevents frame reuse", async () => {
    const { host } = createHost();
    const fixture = await artifact();
    const first = await host.resolve(fixture.event, fixture);
    const second = await host.resolve(fixture.event, fixture);
    const iframe = frame();
    first.mount(iframe);
    first.mount(iframe);
    expect(() => second.mount(iframe)).toThrow("already registered");
    expect(() => first.mount(frame())).toThrow("already mounted");
    second.destroy();
    await expect(second.whenReady()).rejects.toThrow("instance is destroyed");
    expect(() => second.mount(frame())).toThrow("instance is destroyed");
  });

  it("times out initialization and removes its registration", async () => {
    const { host } = createHost({ readyTimeout: 100 });
    vi.spyOn(host.bridge, "handleMessage").mockImplementation(() => {});
    const fixture = await artifact();
    const instance = await host.resolve(fixture.event, fixture);
    instance.mount(frame());
    await expect(instance.whenReady()).rejects.toThrow("timed out");
    expect(instance.destroyed).toBe(true);
    expect(originRegistry.getAllWindowIds()).not.toContain(instance.windowId);
  });

  it("finishes host cleanup even when a custom scoped relay cleanup throws", async () => {
    const closeScopedRelay = vi.fn(() => {
      throw new Error("custom cleanup failed");
    });
    const custom = service("intent");
    const { host, signer } = createHost({
      services: { intent: custom },
      shell: { relayPool: { closeScopedRelay } },
    });
    const fixture = await artifact();
    const first = await host.resolve(fixture.event, fixture);
    const second = await host.resolve(fixture.event, fixture);
    first.mount(frame());
    second.mount(frame());
    await Promise.all([first.whenReady(), second.whenReady()]);
    expect(() => host.destroy()).toThrow("Kehto cleanup failed");
    expect(first.destroyed).toBe(true);
    expect(second.destroyed).toBe(true);
    expect(closeScopedRelay).toHaveBeenCalledTimes(2);
    expect(custom.onUnregistered).toHaveBeenCalledOnce();
    expect(signer.observed).toBe(false);
  });

  it("revokes an instance on a subsequent document load", async () => {
    const revoked = vi.fn();
    const { host } = createHost({ shell: { onNappletRevoked: revoked } });
    const fixture = await artifact();
    const instance = await host.resolve(fixture.event, fixture);
    const iframe = frame();
    instance.mount(iframe);
    await instance.whenReady();
    iframe.srcdoc = "<html><body>Changed document</body></html>";
    await vi.waitFor(() => expect(instance.destroyed).toBe(true));
    expect(originRegistry.getAllWindowIds()).not.toContain(instance.windowId);
    expect(host.bridge.runtime.sessionRegistry.isRegistered(instance.windowId)).toBe(false);
    expect(revoked).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ windowId: instance.windowId, reason: "second-load" }),
    );
  });
});
