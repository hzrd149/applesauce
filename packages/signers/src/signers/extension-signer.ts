import { isHexKey } from "applesauce-core/helpers";
import { EventTemplate, VerifiedEvent, verifyEvent } from "applesauce-core/helpers/event";
import { ISigner } from "../interop.js";

/** AN error that is throw when the window.nostr extension is missing */
export class ExtensionMissingError extends Error {}

/** A signer that is a proxy for window.nostr */
export class ExtensionSigner implements ISigner {
  /** The default event verifier for new instances */
  static verifyEvent: typeof verifyEvent = verifyEvent;

  /** A synchronous method that verifies event hashes and signatures returned by the signer */
  verifyEvent: typeof verifyEvent;

  constructor(options?: {
    /** A synchronous method that verifies event hashes and signatures returned by the signer */
    verifyEvent?: typeof verifyEvent;
  }) {
    this.verifyEvent = options?.verifyEvent ?? ExtensionSigner.verifyEvent;
  }

  get nip04() {
    return window.nostr?.nip04;
  }
  get nip44() {
    return window.nostr?.nip44;
  }

  protected pubkey: string | undefined = undefined;

  async getPublicKey() {
    if (!window.nostr) throw new ExtensionMissingError("Signer extension missing");
    if (this.pubkey) return this.pubkey;

    const key = await window.nostr.getPublicKey();

    if (!isHexKey(key)) throw new Error("Extension returned an invalid public key");
    this.pubkey = key;
    return this.pubkey;
  }

  async signEvent(template: EventTemplate): Promise<VerifiedEvent> {
    if (!window.nostr) throw new ExtensionMissingError("Signer extension missing");
    const event = await window.nostr.signEvent(template);
    if (!this.verifyEvent(event)) throw new Error("Extension returned an invalid event");
    return event;
  }
}
