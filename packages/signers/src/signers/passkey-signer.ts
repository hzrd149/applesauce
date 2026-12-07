import { utils as secp256k1Utils } from "@noble/secp256k1";
import { base64urlnopad } from "@scure/base";
import { EventTemplate } from "applesauce-core/helpers/event";
import { getPublicKey } from "applesauce-core/helpers/keys";
import { ISigner } from "../interop.js";
import { PrivateKeySigner } from "./private-key-signer.js";

/** The part of `navigator.credentials` the passkey signer uses */
export type PasskeyCredentials = Pick<CredentialsContainer, "create" | "get">;

/** The strings that turn a passkey's PRF secret into a nostr key, changing them changes every derived key */
export type PasskeyDerivation = {
  /** The PRF input, fixed per app so one passkey always gives one key */
  salt: string;
  /** The HKDF info used to expand the PRF secret into a key */
  info: string;
};

/** The default derivation, these strings must never change or users lose their keys */
export const DEFAULT_PASSKEY_DERIVATION: PasskeyDerivation = Object.freeze({
  salt: "applesauce passkey identity v1",
  info: "applesauce secp256k1 key v1",
});

/** Options for the passkey signer */
export type PasskeySignerOptions = {
  /** The derivation strings, defaults to {@link DEFAULT_PASSKEY_DERIVATION} */
  derivation?: PasskeyDerivation;
  /** Where passkeys are requested, defaults to `navigator.credentials` */
  credentials?: PasskeyCredentials;
};

/** Options for creating a new passkey */
export type CreatePasskeyOptions = PasskeySignerOptions & {
  /** The relying party the passkey is created for, defaults to the current site */
  rp?: PublicKeyCredentialRpEntity;
};

/** An error thrown when the user cancels the passkey prompt */
export class PasskeyCancelledError extends Error {}

/** An error thrown when the passkey or browser does not support the PRF extension */
export class PasskeyPrfUnsupportedError extends Error {}

/** An error thrown when a passkey derives a different pubkey than the signer is bound to */
export class PasskeyMismatchError extends Error {}

const textEncoder = new TextEncoder();

function getDefaultCredentials(): PasskeyCredentials {
  if (typeof navigator === "undefined" || !navigator.credentials) throw new Error("Passkeys are not supported");
  return navigator.credentials;
}

/** Returns the PRF input for a derivation, the SHA-256 of its salt */
async function getPrfSalt(derivation: PasskeyDerivation): Promise<Uint8Array<ArrayBuffer>> {
  const digest = await crypto.subtle.digest("SHA-256", textEncoder.encode(derivation.salt));
  return new Uint8Array(digest);
}

/**
 * Derives a nostr private key from a passkey's PRF secret
 * @see https://w3c.github.io/webauthn/#prf-extension
 */
export async function derivePasskeyKey(
  secret: Uint8Array<ArrayBuffer>,
  derivation: PasskeyDerivation = DEFAULT_PASSKEY_DERIVATION,
): Promise<Uint8Array> {
  const material = await crypto.subtle.importKey("raw", secret, "HKDF", false, ["deriveBits"]);
  const hkdfParams = {
    name: "HKDF",
    hash: "SHA-256",
    salt: await getPrfSalt(derivation),
    info: textEncoder.encode(derivation.info),
  };

  // Expand to 48 bytes so the reduction onto the curve order has no bias (FIPS 186-5 A.2.1)
  const seed = await crypto.subtle.deriveBits(hkdfParams, material, 48 * 8);
  return secp256k1Utils.randomSecretKey(new Uint8Array(seed));
}

/** Reads the PRF secret from a passkey response, if the authenticator returned one */
function getPrfSecret(credential: PublicKeyCredential): Uint8Array<ArrayBuffer> | undefined {
  const first = credential.getClientExtensionResults().prf?.results?.first;
  if (!first) return undefined;

  return first instanceof ArrayBuffer ? new Uint8Array(first) : new Uint8Array(first.buffer as ArrayBuffer);
}

/** Runs a passkey prompt and turns a cancelled or empty prompt into a {@link PasskeyCancelledError} */
async function prompt(request: () => Promise<Credential | null>): Promise<PublicKeyCredential> {
  let credential: Credential | null;
  try {
    credential = await request();
  } catch (error) {
    const cancelled =
      error instanceof DOMException && (error.name === "NotAllowedError" || error.name === "AbortError");
    if (cancelled) throw new PasskeyCancelledError("Passkey prompt was cancelled");
    throw error;
  }

  if (!credential) throw new PasskeyCancelledError("Passkey prompt was cancelled");
  return credential as PublicKeyCredential;
}

/** Asks for a passkey and derives the nostr key from its PRF secret */
async function assertPasskey(
  credentials: PasskeyCredentials,
  derivation: PasskeyDerivation,
  credentialId?: string,
): Promise<{ credentialId: string; key: Uint8Array }> {
  const allowCredentials: PublicKeyCredentialDescriptor[] = credentialId
    ? [{ type: "public-key", id: base64urlnopad.decode(credentialId) as Uint8Array<ArrayBuffer> }]
    : [];
  const prfSalt = await getPrfSalt(derivation);

  const credential = await prompt(() =>
    credentials.get({
      publicKey: {
        challenge: crypto.getRandomValues(new Uint8Array(32)),
        allowCredentials,
        userVerification: "required",
        extensions: { prf: { eval: { first: prfSalt } } },
      },
    }),
  );

  const secret = getPrfSecret(credential);
  if (!secret) throw new PasskeyPrfUnsupportedError("Passkey did not return a PRF secret");

  return {
    credentialId: base64urlnopad.encode(new Uint8Array(credential.rawId)),
    key: await derivePasskeyKey(secret, derivation),
  };
}

/** A signer whose key is derived from a passkey's PRF secret on unlock and never stored */
export class PasskeySigner implements ISigner {
  /** Whether the browser exposes WebAuthn, passkeys without the PRF extension fail on create or unlock */
  static get SUPPORTED(): boolean {
    return typeof PublicKeyCredential !== "undefined" && typeof navigator !== "undefined" && !!navigator.credentials;
  }

  /** The derivation strings used to turn the PRF secret into a key */
  derivation: PasskeyDerivation;

  /** The unlocked key, null while locked */
  protected inner: PrivateKeySigner | null = null;
  protected unlocking: Promise<void> | null = null;
  protected credentials?: PasskeyCredentials;

  get unlocked() {
    return this.inner !== null;
  }

  nip04: NonNullable<ISigner["nip04"]>;
  nip44: NonNullable<ISigner["nip44"]>;

  constructor(
    /** The base64url id of the passkey */
    public credentialId: string,
    /** The pubkey the passkey must derive, bound on first unlock when omitted */
    public pubkey?: string,
    options?: PasskeySignerOptions,
  ) {
    this.derivation = options?.derivation ?? DEFAULT_PASSKEY_DERIVATION;
    this.credentials = options?.credentials;

    this.nip04 = {
      encrypt: async (pubkey, plaintext) => (await this.getUnlocked()).nip04.encrypt(pubkey, plaintext),
      decrypt: async (pubkey, ciphertext) => (await this.getUnlocked()).nip04.decrypt(pubkey, ciphertext),
    };
    this.nip44 = {
      encrypt: async (pubkey, plaintext) => (await this.getUnlocked()).nip44.encrypt(pubkey, plaintext),
      decrypt: async (pubkey, ciphertext) => (await this.getUnlocked()).nip44.decrypt(pubkey, ciphertext),
    };
  }

  /**
   * Prompts for the passkey and derives the key, call it from a click since some browsers require a user gesture
   * @throws {PasskeyCancelledError} if the user cancels the prompt
   * @throws {PasskeyPrfUnsupportedError} if the passkey does not return a PRF secret
   * @throws {PasskeyMismatchError} if the passkey derives a different pubkey
   */
  unlock(): Promise<void> {
    if (this.inner) return Promise.resolve();

    // Share one prompt between concurrent requests
    this.unlocking ??= this.runUnlock().finally(() => {
      this.unlocking = null;
    });
    return this.unlocking;
  }

  protected async runUnlock(): Promise<void> {
    const credentials = this.credentials ?? getDefaultCredentials();
    const { key } = await assertPasskey(credentials, this.derivation, this.credentialId);
    this.setKey(key);
  }

  /**
   * Sets the derived key on the signer and binds the pubkey if it was unknown
   * @throws {PasskeyMismatchError} if the key belongs to a different pubkey
   */
  protected setKey(key: Uint8Array) {
    const pubkey = getPublicKey(key);

    if (this.pubkey === undefined) this.pubkey = pubkey;
    else if (this.pubkey !== pubkey) throw new PasskeyMismatchError("Passkey derived a different pubkey");

    this.inner = new PrivateKeySigner(key);
  }

  /** Removes the derived key from memory */
  lock() {
    this.inner = null;
  }

  protected async getUnlocked(): Promise<PrivateKeySigner> {
    await this.unlock();
    return this.inner!;
  }

  /** Returns the bound pubkey without prompting, or unlocks the passkey to learn it */
  async getPublicKey(): Promise<string> {
    if (this.pubkey) return this.pubkey;

    await this.unlock();
    return this.pubkey!;
  }

  /** Signs an event, prompting for the passkey if the signer is locked */
  async signEvent(template: EventTemplate) {
    return (await this.getUnlocked()).signEvent(template);
  }

  /**
   * Creates a new discoverable passkey for this site and returns an unlocked signer for it
   * @throws {PasskeyCancelledError} if the user cancels the prompt
   * @throws {PasskeyPrfUnsupportedError} if the authenticator does not support PRF
   */
  static async create(name: string, options?: CreatePasskeyOptions): Promise<PasskeySigner> {
    const credentials = options?.credentials ?? getDefaultCredentials();
    const derivation = options?.derivation ?? DEFAULT_PASSKEY_DERIVATION;
    const rp = options?.rp ?? { name: typeof location !== "undefined" ? location.hostname : "nostr" };

    const credential = await prompt(async () =>
      credentials.create({
        publicKey: {
          rp,
          user: { id: crypto.getRandomValues(new Uint8Array(16)), name, displayName: name },
          challenge: crypto.getRandomValues(new Uint8Array(32)),
          pubKeyCredParams: [
            { type: "public-key", alg: -7 },
            { type: "public-key", alg: -257 },
          ],
          authenticatorSelection: { residentKey: "required", userVerification: "required" },
          extensions: { prf: { eval: { first: await getPrfSalt(derivation) } } },
        },
      }),
    );

    const credentialId = base64urlnopad.encode(new Uint8Array(credential.rawId));
    const signer = new PasskeySigner(credentialId, undefined, options);

    const secret = getPrfSecret(credential);
    if (secret) {
      signer.setKey(await derivePasskeyKey(secret, derivation));
      return signer;
    }

    // Some authenticators only enable PRF on creation and return the secret on the next use
    const prfEnabled = credential.getClientExtensionResults().prf?.enabled === true;
    if (!prfEnabled) throw new PasskeyPrfUnsupportedError("Passkey does not support the PRF extension");

    await signer.unlock();
    return signer;
  }

  /**
   * Lets the user pick an existing passkey for this site and returns an unlocked signer for it
   * @throws {PasskeyCancelledError} if the user cancels the prompt
   * @throws {PasskeyPrfUnsupportedError} if the passkey does not return a PRF secret
   */
  static async fromPasskey(options?: PasskeySignerOptions): Promise<PasskeySigner> {
    const credentials = options?.credentials ?? getDefaultCredentials();
    const derivation = options?.derivation ?? DEFAULT_PASSKEY_DERIVATION;

    const { credentialId, key } = await assertPasskey(credentials, derivation);

    const signer = new PasskeySigner(credentialId, undefined, options);
    signer.setKey(key);
    return signer;
  }
}
