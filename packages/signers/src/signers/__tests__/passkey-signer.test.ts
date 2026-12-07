import { getPublicKey, verifyEvent } from "applesauce-core/helpers";
import { describe, expect, it, vi } from "vitest";
import {
  derivePasskeyKey,
  PasskeyCancelledError,
  PasskeyCredentials,
  PasskeyMismatchError,
  PasskeyPrfUnsupportedError,
  PasskeySigner,
} from "../passkey-signer.js";

const template = { kind: 1, content: "hello", tags: [], created_at: 1 };

/** Creates a fake credential container whose passkeys return a fixed PRF secret per credential id */
function fakeCredentials(secrets: Record<string, number>, options?: { prf?: boolean }) {
  const passkey = (id: string) => ({
    rawId: new Uint8Array([id.charCodeAt(0)]).buffer,
    getClientExtensionResults: () =>
      options?.prf === false
        ? {}
        : { prf: { enabled: true, results: { first: new Uint8Array(32).fill(secrets[id]).buffer } } },
  });

  // base64url of a single byte is two characters, so map ids back to their first byte
  const idFromRequest = (request?: CredentialRequestOptions) => {
    const allowed = request?.publicKey?.allowCredentials?.[0];
    if (!allowed) return Object.keys(secrets)[0];
    return String.fromCharCode(new Uint8Array(allowed.id as ArrayBuffer)[0]);
  };

  const credentials = {
    create: vi.fn(async () => passkey(Object.keys(secrets)[0])),
    get: vi.fn(async (request?: CredentialRequestOptions) => passkey(idFromRequest(request))),
  };

  return credentials as unknown as PasskeyCredentials & typeof credentials;
}

describe("derivePasskeyKey", () => {
  it("derives the same key from the same secret and different keys from different derivations", async () => {
    const secret = new Uint8Array(32).fill(1);
    const first = await derivePasskeyKey(secret);

    expect(await derivePasskeyKey(secret)).toEqual(first);
    expect(await derivePasskeyKey(secret, { salt: "other", info: "other" })).not.toEqual(first);
  });
});

describe("PasskeySigner", () => {
  it("creates a passkey and signs with the derived key", async () => {
    const credentials = fakeCredentials({ a: 1 });
    const signer = await PasskeySigner.create("alice", { credentials });

    const expected = getPublicKey(await derivePasskeyKey(new Uint8Array(32).fill(1)));
    expect(signer.pubkey).toBe(expected);
    expect(signer.unlocked).toBe(true);

    const event = await signer.signEvent(template);
    expect(verifyEvent(event)).toBe(true);
    expect(event.pubkey).toBe(expected);
  });

  it("returns a known pubkey without prompting", async () => {
    const credentials = fakeCredentials({ a: 1 });
    const signer = new PasskeySigner("YQ", "f".repeat(64), { credentials });

    expect(await signer.getPublicKey()).toBe("f".repeat(64));
    expect(credentials.get).not.toHaveBeenCalled();
  });

  it("unlocks on demand with a single prompt for concurrent requests", async () => {
    const credentials = fakeCredentials({ a: 1 });
    const pubkey = (await PasskeySigner.create("alice", { credentials })).pubkey;
    credentials.get.mockClear();

    const signer = new PasskeySigner("YQ", pubkey, { credentials });
    await Promise.all([signer.signEvent(template), signer.nip44.encrypt(pubkey!, "hi")]);

    expect(credentials.get).toHaveBeenCalledTimes(1);
  });

  it("rejects a passkey that derives a different pubkey", async () => {
    const credentials = fakeCredentials({ a: 1 });
    const signer = new PasskeySigner("YQ", "f".repeat(64), { credentials });

    await expect(signer.unlock()).rejects.toThrow(PasskeyMismatchError);
    expect(signer.unlocked).toBe(false);
  });

  it("throws when the passkey has no PRF secret", async () => {
    const credentials = fakeCredentials({ a: 1 }, { prf: false });
    await expect(PasskeySigner.fromPasskey({ credentials })).rejects.toThrow(PasskeyPrfUnsupportedError);
  });

  it("turns a dismissed prompt into a cancelled error", async () => {
    const credentials = fakeCredentials({ a: 1 });
    credentials.get.mockRejectedValueOnce(new DOMException("dismissed", "NotAllowedError"));

    await expect(PasskeySigner.fromPasskey({ credentials })).rejects.toThrow(PasskeyCancelledError);
  });

  it("forgets the key when locked", async () => {
    const signer = await PasskeySigner.create("alice", { credentials: fakeCredentials({ a: 1 }) });
    signer.lock();
    expect(signer.unlocked).toBe(false);
  });
});
