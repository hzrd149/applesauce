import { describe, expect, it } from "vitest";
import * as exports from "../index.js";

describe("exports", () => {
  it("should export the expected functions", () => {
    expect(Object.keys(exports).sort()).toMatchInlineSnapshot(`
      [
        "AmberClipboardSigner",
        "DEFAULT_PASSKEY_DERIVATION",
        "ExtensionMissingError",
        "ExtensionPubkeyMismatchError",
        "ExtensionSigner",
        "Helpers",
        "NostrConnectProvider",
        "NostrConnectSigner",
        "PasskeyCancelledError",
        "PasskeyMismatchError",
        "PasskeyPrfUnsupportedError",
        "PasskeySigner",
        "PasswordSigner",
        "PrivateKeySigner",
        "ReadonlySigner",
        "SerialPortSigner",
        "SimpleSigner",
        "derivePasskeyKey",
        "getConnectionMethods",
      ]
    `);
  });
});
