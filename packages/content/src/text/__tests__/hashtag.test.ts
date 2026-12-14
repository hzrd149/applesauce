import { describe, expect, it } from "vitest";
import { getParsedContent } from "../content.js";
import { hashtags } from "../hashtag.js";
import { FakeUser } from "../../__tests__/fake-user.js";

const user = new FakeUser();

describe("hashtags", () => {
  it("should match all hashtags if event is missing", () => {
    expect(getParsedContent("Hello #hashtag", undefined, [hashtags]).children).toMatchInlineSnapshot(`
      [
        {
          "type": "text",
          "value": "Hello ",
        },
        {
          "hashtag": "hashtag",
          "name": "hashtag",
          "tag": undefined,
          "type": "hashtag",
        },
      ]
    `);
  });

  describe("with event", () => {
    it("should match all hashtags", () => {
      expect(
        getParsedContent(user.event({ content: "Hello #hashtag", tags: [["t", "hashtag"]] }), undefined, [hashtags])
          .children,
      ).toMatchInlineSnapshot(`
        [
          {
            "type": "text",
            "value": "Hello ",
          },
          {
            "hashtag": "hashtag",
            "name": "hashtag",
            "tag": [
              "t",
              "hashtag",
            ],
            "type": "hashtag",
          },
        ]
      `);
    });

    it.each([
      { tags: [], expectedTag: undefined },
      { tags: [["t", "nostr"]], expectedTag: ["t", "nostr"] },
      { tags: [["t", "other"]], expectedTag: undefined },
    ])("should preserve punctuation and use only a matching tag ($tags)", ({ tags, expectedTag }) => {
      const event = user.event({ content: "Hello (#Nostr).", tags });
      expect(getParsedContent(event, undefined, [hashtags]).children).toEqual([
        { type: "text", value: "Hello (" },
        { type: "hashtag", name: "Nostr", hashtag: "nostr", tag: expectedTag },
        { type: "text", value: ")." },
      ]);
    });
  });
});
