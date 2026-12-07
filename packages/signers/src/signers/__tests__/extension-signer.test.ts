import { finalizeEvent, generateSecretKey, getPublicKey } from "applesauce-core/helpers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ExtensionPubkeyMismatchError, ExtensionSigner } from "../extension-signer.js";

const alice = generateSecretKey();
const bob = generateSecretKey();
const template = { kind: 1, content: "hello", tags: [], created_at: 1 };

afterEach(() => {
  vi.unstubAllGlobals();
});

/** Stubs a NIP-07 extension whose active key can be switched */
function stubExtension(initial: Uint8Array) {
  let active = initial;
  const nostr = {
    getPublicKey: vi.fn(async () => getPublicKey(active)),
    signEvent: vi.fn(async (draft: typeof template) => finalizeEvent(draft, active)),
    nip44: {
      encrypt: vi.fn(async (_pubkey: string, plaintext: string) => `encrypted:${plaintext}`),
      decrypt: vi.fn(async (_pubkey: string, ciphertext: string) => `decrypted:${ciphertext}`),
    },
  };
  vi.stubGlobal("window", { nostr });

  return { nostr, switchTo: (key: Uint8Array) => (active = key) };
}

describe("ExtensionSigner", () => {
  it("reports whether an extension is injected", () => {
    vi.stubGlobal("window", {});
    expect(ExtensionSigner.SUPPORTED).toBe(false);

    stubExtension(alice);
    expect(ExtensionSigner.SUPPORTED).toBe(true);
  });

  it("only asks the extension for its pubkey once", async () => {
    const extension = stubExtension(alice);
    const signer = new ExtensionSigner();

    expect(await signer.getPublicKey()).toBe(getPublicKey(alice));
    expect(await signer.getPublicKey()).toBe(getPublicKey(alice));
    expect(extension.nostr.getPublicKey).toHaveBeenCalledTimes(1);
  });

  it("never asks the extension when the pubkey is known", async () => {
    const extension = stubExtension(alice);
    const signer = new ExtensionSigner({ pubkey: getPublicKey(alice) });

    await signer.getPublicKey();
    await signer.signEvent(template);
    await signer.nip44!.encrypt(getPublicKey(bob), "hi");
    expect(extension.nostr.getPublicKey).not.toHaveBeenCalled();
  });

  it("rejects events signed after the extension switched accounts", async () => {
    const extension = stubExtension(alice);
    const signer = new ExtensionSigner({ pubkey: getPublicKey(alice) });

    await expect(signer.signEvent(template)).resolves.toMatchObject({ pubkey: getPublicKey(alice) });

    extension.switchTo(bob);
    await expect(signer.signEvent(template)).rejects.toThrow(ExtensionPubkeyMismatchError);
  });

  it("hides ciphers the extension does not support", () => {
    stubExtension(alice);
    expect(new ExtensionSigner().nip04).toBeUndefined();
  });
});
