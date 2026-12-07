import { PasskeySigner, type PasskeyDerivation } from "applesauce-signers/signers/passkey-signer";
import { BaseAccount } from "../account.js";
import { SerializedAccount } from "../types.js";

/** Serialized signer data for a passkey account, only the passkey id and never the key */
export type PasskeyAccountSignerData = {
  credentialId: string;
};

/** An account whose key is derived from a passkey and restored locked */
export class PasskeyAccount<Metadata extends unknown = unknown> extends BaseAccount<
  PasskeySigner,
  PasskeyAccountSignerData,
  Metadata
> {
  static readonly type = "passkey";

  /** The derivation used when restoring accounts, it must match the one the passkeys were created with */
  static derivation?: PasskeyDerivation;

  get unlocked() {
    return this.signer.unlocked;
  }

  /** Prompts for the passkey to unlock the account */
  unlock() {
    return this.signer.unlock();
  }

  toJSON(): SerializedAccount<PasskeyAccountSignerData, Metadata> {
    return super.saveCommonFields({
      signer: { credentialId: this.signer.credentialId },
    });
  }

  static fromJSON<Metadata extends unknown = unknown>(
    json: SerializedAccount<PasskeyAccountSignerData, Metadata>,
  ): PasskeyAccount<Metadata> {
    const signer = new PasskeySigner(json.signer.credentialId, json.pubkey, { derivation: PasskeyAccount.derivation });
    const account = new PasskeyAccount<Metadata>(json.pubkey, signer);
    return super.loadCommonFields(account, json);
  }

  /** Creates an account from an unlocked passkey signer */
  static async fromSigner<Metadata extends unknown = unknown>(
    signer: PasskeySigner,
  ): Promise<PasskeyAccount<Metadata>> {
    const pubkey = await signer.getPublicKey();
    return new PasskeyAccount<Metadata>(pubkey, signer);
  }
}
