import { PasskeySigner } from "applesauce-signers/signers/passkey-signer";
import { describe, expect, it } from "vitest";
import { PasskeyAccount } from "../passkey-account.js";

describe("PasskeyAccount", () => {
  it("serializes only the passkey id and restores locked", () => {
    const pubkey = "f".repeat(64);
    const account = new PasskeyAccount(pubkey, new PasskeySigner("YQ", pubkey));

    const json = account.toJSON();
    expect(json.signer).toEqual({ credentialId: "YQ" });

    const restored = PasskeyAccount.fromJSON(json);
    expect(restored.pubkey).toBe(pubkey);
    expect(restored.signer.pubkey).toBe(pubkey);
    expect(restored.unlocked).toBe(false);
  });
});
