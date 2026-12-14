import { describe, expect, it } from "vitest";

import { getNip10References, interpretThreadTags, Nip10ThreadRefsSymbol } from "../threading.js";

describe("interpretThreadTags", () => {
  it("keeps the first marked references independently for events and addresses", () => {
    const rootE = ["e", "root", "", "root"];
    const replyE = ["e", "reply", "", "reply"];
    const rootA = ["a", "root-address", "", "root"];
    const replyA = ["a", "reply-address", "", "reply"];
    const tags = [
      ["e", "", "", "root"],
      ["a", "", "", "reply"],
      ["e", "legacy"],
      replyA,
      rootE,
      rootA,
      replyE,
      ["e", "later-root", "", "root"],
      ["e", "later-reply", "", "reply"],
      ["a", "later-root", "", "root"],
      ["a", "later-reply", "", "reply"],
    ];

    const result = interpretThreadTags(tags);
    expect(result).toEqual({ root: { e: rootE, a: rootA }, reply: { e: replyE, a: replyA } });
    expect(result.root?.e).toBe(rootE);
    expect(result.reply?.a).toBe(replyA);
  });

  it.each(["root", "reply"])("uses a lone %s marker for both references instead of legacy tags", (marker) => {
    const eventTag = ["e", "marked", "", marker];
    const addressTag = ["a", "marked-address", "", marker];
    const result = interpretThreadTags([["e", "legacy-first"], eventTag, addressTag, ["e", "legacy-last"]]);

    expect(result).toEqual({
      root: { e: eventTag, a: addressTag },
      reply: { e: eventTag, a: addressTag },
    });
  });

  it("uses first and last unmarked events alongside marked address references", () => {
    const first = ["e", "first"];
    const last = ["e", "last", "", ""];
    const address = ["a", "address", "", "reply"];

    expect(
      interpretThreadTags([
        ["e", "mention", "", "mention"],
        ["e", "", "", ""],
        first,
        ["a", "unmarked-address"],
        address,
        ["e", "unknown", "", "other"],
        last,
      ]),
    ).toEqual({ root: { e: first, a: address }, reply: { e: last, a: address } });
  });

  it("uses a single legacy event for both references", () => {
    const tag = ["e", "only"];
    const result = interpretThreadTags([tag]);

    expect(result.root?.e).toBe(tag);
    expect(result.reply?.e).toBe(tag);
  });

  it.each([
    [],
    [[], ["e"], ["a", ""], ["p", "pubkey"]],
    [
      ["e", "mention", "", "mention"],
      ["e", "unknown", "", "other"],
      ["a", "unmarked"],
    ],
  ])("ignores tags without usable thread references: %j", (...tags) => {
    expect(interpretThreadTags(tags)).toEqual({ root: undefined, reply: undefined });
  });
});

describe("getNip10References", () => {
  const author = "a".repeat(64);

  it("parses pointers and retains the non-enumerable event cache", () => {
    const event = {
      tags: [
        ["e", "root-id", "wss://relay.damus.io", "root", author],
        ["a", `30023:${author}:article`, "", "reply"],
      ],
    };
    const references = getNip10References(event);

    expect(references).toEqual({
      root: {
        e: { id: "root-id", relays: ["wss://relay.damus.io"], author },
        a: { kind: 30023, pubkey: author, identifier: "article" },
      },
      reply: {
        e: { id: "root-id", relays: ["wss://relay.damus.io"], author },
        a: { kind: 30023, pubkey: author, identifier: "article" },
      },
    });
    expect(getNip10References(event)).toBe(references);
    expect(Object.getOwnPropertyDescriptor(event, Nip10ThreadRefsSymbol)?.enumerable).toBe(false);
    expect(Reflect.has({ ...event }, Nip10ThreadRefsSymbol)).toBe(false);
  });

  it("preserves null pointers for an invalid marked address", () => {
    const event = {
      tags: [
        ["e", "root-id", "", "root"],
        ["e", "reply-id", "", "reply"],
        ["a", "invalid", "", "root"],
        ["a", `30023:${author}:article`, "", "reply"],
      ],
    };

    expect(getNip10References(event)).toEqual({
      root: { e: { id: "root-id" }, a: null },
      reply: { e: { id: "reply-id" }, a: { kind: 30023, pubkey: author, identifier: "article" } },
    });
  });
});
