import { ISigner } from "applesauce-signers";
import { NostrEvent } from "applesauce-core/helpers/event";

export type EventTemplate = {
  kind: number;
  content: string;
  tags: string[][];
  created_at: number;
};

/** A type for serializing an account */
export type SerializedAccount<SignerData extends unknown = any, Metadata extends unknown = any> = {
  /** Internal account ID */
  id: string;
  /** account type */
  type: string;
  /** pubkey of the account */
  pubkey: string;
  /** Signer data */
  signer: SignerData;
  /** Extra application specific account metadata */
  metadata?: Metadata;
};

/** An interface for an account */
export interface IAccount<
  Signer extends ISigner = ISigner,
  SignerData extends unknown = any,
  Metadata extends unknown = any,
> extends ISigner {
  id: string;
  name?: string;
  pubkey: string;
  metadata?: Metadata;
  signer: Signer;

  type: string;

  disableQueue?: boolean;

  toJSON(): SerializedAccount<SignerData, Metadata>;
}

/** A constructor for an account */
export interface IAccountConstructor<
  Signer extends ISigner,
  SignerData extends unknown = any,
  Metadata extends unknown = any,
> {
  readonly type: string;
  /** Whether the serialized account holds an unencrypted secret key */
  readonly plaintextKey?: boolean;
  new (pubkey: string, signer: Signer): IAccount<Signer, SignerData, Metadata>;
  fromJSON(json: SerializedAccount<SignerData, Metadata>): IAccount<Signer, SignerData, Metadata>;
}

/** An interface for caching decrypted content of events */
export interface DecryptionCache {
  getContent(event: NostrEvent): Promise<string>;
  setContent(event: NostrEvent, content: string): Promise<void>;
}
