import { kinds } from "applesauce-core/helpers/event";
import { describe, expect, it } from "vitest";
import { FakeUser } from "../../__tests__/fixtures.js";
import { getZapAmount, getZapSender, isValidZap } from "../zap.js";

// A real 500n (50,000 msat) invoice
const INVOICE =
  "lnbc500n1p4skl7fpp5kde9z8x75x25f94mshkpfkwk4m7dumpc2yk43k9pskzg3wxtjltsdqqcqzzsxqrrsssp5hrxq5y04j85zncs38ndwrnyw3x595az5cxmz6fqn7unzedjrefnq9qxpqysgq59e7zwv0etfcws9ektwvz4nea3xhy26u8zjhpvdk45lyzu9et2e42fjt864nwkusdva9r64ha5k97v0585gn2y3x3d5kv43zax84xccq6c82ga";

const sender = new FakeUser();
const recipient = new FakeUser();
const server = new FakeUser();
const attacker = new FakeUser();

function makeZapRequest(author: FakeUser, extraTags: string[][] = []) {
  return author.event({
    kind: kinds.ZapRequest,
    tags: [["relays", "wss://relay.example.com"], ["p", recipient.pubkey], ...extraTags],
  });
}

function makeZapReceipt(request: ReturnType<typeof makeZapRequest>, tags: string[][]) {
  return server.event({
    kind: kinds.Zap,
    tags: [["bolt11", INVOICE], ["description", JSON.stringify(request)], ...tags],
  });
}

describe("isValidZap", () => {
  it("accepts a zap receipt that matches its zap request", () => {
    const request = makeZapRequest(sender, [["amount", "50000"]]);
    const zap = makeZapReceipt(request, [
      ["p", recipient.pubkey],
      ["P", sender.pubkey],
    ]);

    expect(isValidZap(zap)).toBe(true);
    expect(getZapSender(zap)).toBe(sender.pubkey);
    expect(getZapAmount(zap)).toBe(50000);
  });

  it("accepts a zap receipt without a P tag", () => {
    const zap = makeZapReceipt(makeZapRequest(sender), [["p", recipient.pubkey]]);

    expect(isValidZap(zap)).toBe(true);
    expect(getZapSender(zap)).toBe(sender.pubkey);
  });

  it("rejects a P tag that does not match the zap request author", () => {
    const zap = makeZapReceipt(makeZapRequest(attacker), [
      ["p", recipient.pubkey],
      ["P", sender.pubkey],
    ]);

    expect(isValidZap(zap)).toBe(false);
  });

  it("rejects a p tag that does not match the zap request recipient", () => {
    const zap = makeZapReceipt(makeZapRequest(sender), [["p", attacker.pubkey]]);

    expect(isValidZap(zap)).toBe(false);
  });

  it("rejects an invoice amount that does not match the requested amount", () => {
    const zap = makeZapReceipt(makeZapRequest(sender, [["amount", "1000"]]), [["p", recipient.pubkey]]);

    expect(isValidZap(zap)).toBe(false);
  });
});

describe("getZapSender", () => {
  it("ignores the P tag and returns the zap request author", () => {
    const zap = makeZapReceipt(makeZapRequest(attacker), [
      ["p", recipient.pubkey],
      ["P", sender.pubkey],
    ]);

    expect(getZapSender(zap)).toBe(attacker.pubkey);
  });
});
