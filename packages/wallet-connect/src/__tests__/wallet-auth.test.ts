import { finalizeEvent, generateSecretKey, getPublicKey, NostrEvent } from "applesauce-core/helpers";
import { Subject } from "rxjs";
import { beforeEach, describe, expect, it } from "vitest";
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
