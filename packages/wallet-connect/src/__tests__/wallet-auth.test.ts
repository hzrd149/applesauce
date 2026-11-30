import { finalizeEvent, generateSecretKey, getPublicKey, NostrEvent, verifyEvent } from "applesauce-core/helpers";
import { Subject } from "rxjs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { WalletRequestFactory } from "../factories/request.js";
import { parseWalletAuthURI } from "../helpers/auth-uri.js";
import { WALLET_INFO_KIND } from "../helpers/support.js";
import { WalletConnect } from "../wallet-connect.js";
import { WalletService } from "../wallet-service.js";
import { PrivateKeySigner } from "applesauce-signers/signers/private-key-signer";

const walletKey = generateSecretKey();
const attackerKey = generateSecretKey();

let relay: Subject<NostrEvent>;
let client: WalletConnect;

beforeEach(() => {
  relay = new Subject<NostrEvent>();
  client = new WalletConnect({
    secret: generateSecretKey(),
    relays: ["wss://user-chosen.example"],
    subscriptionMethod: () => relay,
    publishMethod: async () => {},
  });
});

/** Creates a signed wallet info event tagging the client, as delivered over the wire */
function infoEvent(key: Uint8Array, tags: string[][]) {
  const event = finalizeEvent(
    {
      kind: WALLET_INFO_KIND,
      created_at: Math.floor(Date.now() / 1000),
      content: "pay_invoice get_balance",
      tags: [["p", getPublicKey(client.secret), "wss://hint.example"], ...tags],
    },
    key,
  );

  return JSON.parse(JSON.stringify(event)) as NostrEvent;
}

describe("nostr+walletauth service discovery", () => {
  it("includes a random state in the auth URI", () => {
    const { state } = parseWalletAuthURI(client.getAuthURI());

    expect(state).toMatch(/^[0-9a-f]{32}$/);
    expect(parseWalletAuthURI(client.getAuthURI()).state).toBe(state);
  });

  it("adopts the wallet service that echoes the state", async () => {
    const { state } = parseWalletAuthURI(client.getAuthURI());
    const service = client.waitForService();

    relay.next(infoEvent(attackerKey, []));
    relay.next(infoEvent(attackerKey, [["state", "00".repeat(16)]]));
    relay.next(infoEvent(walletKey, [["state", state!]]));

    await expect(service).resolves.toBe(getPublicKey(walletKey));
    expect(client.relays).toEqual(["wss://hint.example"]);
  });

  it("ignores info events with an invalid signature", async () => {
    const { state } = parseWalletAuthURI(client.getAuthURI());
    const service = client.waitForService();

    // Spoof the real wallet's pubkey with the correct state but no valid signature
    const spoofed = { ...infoEvent(walletKey, [["state", state!]]), sig: "00".repeat(64) };
    relay.next(spoofed);
    relay.next(
      infoEvent(walletKey, [
        ["state", state!],
        ["relay", "wss://wallet.example"],
      ]),
    );

    await expect(service).resolves.toBe(getPublicKey(walletKey));
    expect(client.relays).toEqual(["wss://wallet.example"]);
  });

  it("does not switch relays before the service is authenticated", async () => {
    client.getAuthURI();
    const service = client.waitForService();

    relay.next(infoEvent(attackerKey, [["relay", "wss://attacker.example"]]));

    expect(client.service).toBeUndefined();
    expect(client.relays).toEqual(["wss://user-chosen.example"]);
    service.catch(() => {});
  });
});

describe("WalletService.fromAuthURI", () => {
  it("echoes the state from the auth URI in its info event", async () => {
    const published: NostrEvent[] = [];
    const service = WalletService.fromAuthURI(client.getAuthURI(), {
      signer: new PrivateKeySigner(walletKey),
      handlers: {},
      subscriptionMethod: () => relay,
      publishMethod: async (_relays, event) => {
        published.push(event);
      },
    });

    await service.start();

    const info = published.find((event) => event.kind === WALLET_INFO_KIND);
    expect(info?.tags).toContainEqual(["state", client.authState]);
    service.stop();
  });
});

describe("custom event verification", () => {
  it("verifies wallet info events with the verifyEvent option", async () => {
    const verify = vi.fn(verifyEvent);
    const custom = new WalletConnect({
      secret: generateSecretKey(),
      relays: ["wss://user-chosen.example"],
      subscriptionMethod: () => relay,
      publishMethod: async () => {},
      verifyEvent: verify,
    });
    client = custom;
    const { state } = parseWalletAuthURI(custom.getAuthURI());
    const service = custom.waitForService();

    const info = infoEvent(walletKey, [["state", state!]]);
    relay.next(info);

    await expect(service).resolves.toBe(getPublicKey(walletKey));
    expect(verify).toHaveBeenCalledWith(info);
  });

  it("uses the static verifyEvent default for new clients and services", () => {
    const originalClient = WalletConnect.verifyEvent;
    const originalService = WalletService.verifyEvent;
    const verify = vi.fn(verifyEvent);
    WalletConnect.verifyEvent = verify;
    WalletService.verifyEvent = verify;

    try {
      const options = { subscriptionMethod: () => relay, publishMethod: async () => {} };
      expect(new WalletConnect({ ...options, secret: generateSecretKey(), relays: [] }).verifyEvent).toBe(verify);
      expect(
        new WalletService({ ...options, relays: [], signer: new PrivateKeySigner(walletKey), handlers: {} })
          .verifyEvent,
      ).toBe(verify);
    } finally {
      WalletConnect.verifyEvent = originalClient;
      WalletService.verifyEvent = originalService;
    }
  });

  it("drops wallet requests the service verifyEvent option fails", async () => {
    const clientKey = generateSecretKey();
    const getBalance = vi.fn(async () => ({ balance: 1000 }));
    const service = new WalletService({
      relays: ["wss://wallet.example"],
      signer: new PrivateKeySigner(walletKey),
      secret: clientKey,
      handlers: { get_balance: getBalance },
      subscriptionMethod: () => relay,
      publishMethod: async () => {},
      verifyEvent: ((_event: NostrEvent) => false) as typeof verifyEvent,
    });
    await service.start();

    const request = await WalletRequestFactory.create(getPublicKey(walletKey), { method: "get_balance", params: {} })
      .as(new PrivateKeySigner(clientKey))
      .sign();
    relay.next(JSON.parse(JSON.stringify(request)));
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(getBalance).not.toHaveBeenCalled();
    service.stop();
  });
});
