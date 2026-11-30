import { finalizeEvent, generateSecretKey, verifyEvent, type NostrEvent } from "applesauce-core/helpers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AmberClipboardSigner } from "../amber-clipboard-signer.js";
import { ExtensionSigner } from "../extension-signer.js";
import { SerialPortSigner } from "../serial-port-signer.js";

const key = generateSecretKey();
const rejectAll = ((_event: NostrEvent) => false) as typeof verifyEvent;

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("ExtensionSigner", () => {
  function stubExtension() {
    const signEvent = vi.fn(async (template) => JSON.parse(JSON.stringify(finalizeEvent(template, key))));
    vi.stubGlobal("window", { nostr: { signEvent } });
  }

  it("verifies extension events with the verifyEvent option", async () => {
    stubExtension();
    const verify = vi.fn(verifyEvent);
    const signer = new ExtensionSigner({ verifyEvent: verify });

    const event = await signer.signEvent({ kind: 1, content: "hello", tags: [], created_at: 1 });
    expect(verify).toHaveBeenCalledWith(event);
  });

  it("rejects extension events the verifyEvent option fails", async () => {
    stubExtension();
    const signer = new ExtensionSigner({ verifyEvent: rejectAll });

    await expect(signer.signEvent({ kind: 1, content: "", tags: [], created_at: 1 })).rejects.toThrow("invalid event");
  });
});

describe.each([
  { name: "ExtensionSigner", Signer: ExtensionSigner },
  { name: "SerialPortSigner", Signer: SerialPortSigner },
  { name: "AmberClipboardSigner", Signer: AmberClipboardSigner },
])("$name verifyEvent defaults", ({ Signer }) => {
  it("uses the verifyEvent option over the static default", () => {
    vi.stubGlobal("document", { addEventListener: vi.fn() });
    expect(new Signer({ verifyEvent: rejectAll }).verifyEvent).toBe(rejectAll);
  });

  it("uses the static verifyEvent default for new instances", () => {
    vi.stubGlobal("document", { addEventListener: vi.fn() });
    const original = Signer.verifyEvent;
    Signer.verifyEvent = rejectAll;

    try {
      expect(new Signer().verifyEvent).toBe(rejectAll);
    } finally {
      Signer.verifyEvent = original;
    }
  });
});
