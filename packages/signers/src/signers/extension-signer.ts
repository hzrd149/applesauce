import { isHexKey } from "applesauce-core/helpers";
import { EventTemplate, VerifiedEvent, verifyEvent } from "applesauce-core/helpers/event";
import { ISigner } from "../interop.js";

/** AN error that is throw when the window.nostr extension is missing */
export class ExtensionMissingError extends Error {}

/** An error that is thrown when the extension is using a different pubkey than the signer is bound to */
export class ExtensionPubkeyMismatchError extends Error {}

/** A signer that is a proxy for window.nostr and is bound to a single pubkey */
export class ExtensionSigner implements ISigner {
  /** The default event verifier for new instances */
  static verifyEvent: typeof verifyEvent = verifyEvent;

  /** Whether a NIP-07 extension is currently injected into the page */
  static get SUPPORTED(): boolean {
    return typeof window !== "undefined" && !!window.nostr;
  }

  /** A synchronous method that verifies event hashes and signatures returned by the signer */
  verifyEvent: typeof verifyEvent;

  /** The pubkey this signer is bound to, set by the constructor or the first {@link getPublicKey} call */
  protected pubkey: string | undefined = undefined;

  constructor(options?: {
    /** A synchronous method that verifies event hashes and signatures returned by the signer */
    verifyEvent?: typeof verifyEvent;
    /** The pubkey to bind to, signing fails when the extension switches to another pubkey */
    pubkey?: string;
  }) {
    this.verifyEvent = options?.verifyEvent ?? ExtensionSigner.verifyEvent;
    this.pubkey = options?.pubkey;
  }

  get nip04() {
    return window.nostr?.nip04;
  }
  get nip44() {
    return window.nostr?.nip44;
  }

  /** Returns the bound pubkey, and only asks the extension (which prompts the user) when it is unknown */
  async getPublicKey() {
    if (this.pubkey) return this.pubkey;
    if (!window.nostr) throw new ExtensionMissingError("Signer extension missing");

    const key = await window.nostr.getPublicKey();
    if (!isHexKey(key)) throw new Error("Extension returned an invalid public key");

    this.pubkey = key;
    return this.pubkey;
  }

  /**
   * Signs an event with the extension
   * @throws {ExtensionPubkeyMismatchError} if the extension signed with a different pubkey
   */
  async signEvent(template: EventTemplate): Promise<VerifiedEvent> {
    if (!window.nostr) throw new ExtensionMissingError("Signer extension missing");

    const event = await window.nostr.signEvent(template);
    if (!this.verifyEvent(event)) throw new Error("Extension returned an invalid event");

    if (this.pubkey === undefined) this.pubkey = event.pubkey;
    else if (event.pubkey !== this.pubkey)
      throw new ExtensionPubkeyMismatchError("Extension signed with a different pubkey");

    return event;
  }
}
