import { kinds } from "nostr-tools";
import { beforeEach, describe, expect, it } from "vitest";

import { FakeUser } from "../../__tests__/fixtures.js";
import * as filterHelpers from "../filter.js";
import { EventIndexableTagsSymbol, Filter, getIndexableTags } from "../filter.js";

// Run every case against matchFilter and the compiled matchers so the two implementations stay identical
const implementations = [
  { name: "matchFilter", matchFilter: filterHelpers.matchFilter, matchFilters: filterHelpers.matchFilters },
  {
    name: "compileFilter",
    matchFilter: (filter: Filter, event: any) => filterHelpers.compileFilter(filter)(event),
    matchFilters: (filters: Filter[], event: any) => filterHelpers.compileFilters(filters)(event),
  },
];

let user1: FakeUser;
let user2: FakeUser;

beforeEach(() => {
  user1 = new FakeUser();
  user2 = new FakeUser();
});

describe.each(implementations)("$name", ({ matchFilter, matchFilters }) => {
  describe("matchFilter- Basic Functionality", () => {
    it("rejects an explicitly empty OR selector", () => {
      const event = user1.note("Test", { tags: [["t", "meme"]] });

      expect(matchFilter({}, event)).toBe(true);
      expect(matchFilter({ "#t": undefined }, event)).toBe(true);
      expect(matchFilter({ "#t": [] }, event)).toBe(false);
      expect(matchFilter({ "#t": [] }, user1.note("No tags"))).toBe(false);
      expect(matchFilter({ "&t": ["meme"], "#t": [] }, event)).toBe(false);
      expect(matchFilter({ "&t": [], "#t": [] }, event)).toBe(false);
      expect(matchFilter({ "#t": ["meme"] }, event)).toBe(true);
      expect(matchFilter({ "#t": ["cat"] }, event)).toBe(false);
    });

    it("rejects an explicitly empty AND selector", () => {
      const event = user1.note("Test", { tags: [["t", "meme"]] });

      expect(matchFilter({ "&t": [] }, event)).toBe(false);
      expect(matchFilter({ "&t": [], "#t": ["meme"] }, event)).toBe(false);
      expect(matchFilter({ "&t": ["meme"], "&p": [] }, event)).toBe(false);
    });

    it("rejects explicitly empty ids, authors, and kinds", () => {
      const event = user1.note("Test");

      expect(matchFilter({ ids: [] }, event)).toBe(false);
      expect(matchFilter({ authors: [] }, event)).toBe(false);
      expect(matchFilter({ kinds: [] }, event)).toBe(false);
    });

    it("skips an OR selector emptied only by its NIP-91 AND values", () => {
      const event = user1.note("Test", { tags: [["t", "a"]] });

      expect(matchFilter({ "&t": ["a"], "#t": ["a"] }, event)).toBe(true);
      expect(matchFilter({ "&t": ["a"], "#t": ["a"] }, user1.note("No tags"))).toBe(false);
    });

    it("honors zero and inclusive time bounds", () => {
      const event = user1.note("Test", { created_at: 42 });
      const epoch = user1.note("Epoch", { created_at: 0 });

      expect(matchFilter({}, event)).toBe(true);
      expect(matchFilter({ until: 0 }, event)).toBe(false);
      expect(matchFilter({ since: 0, until: 0 }, epoch)).toBe(true);
      expect(matchFilter({ since: 1 }, epoch)).toBe(false);
      expect(matchFilter({ since: 0 }, event)).toBe(true);
      expect(matchFilter({ since: 42, until: 42 }, event)).toBe(true);
      expect(matchFilter({ since: 43 }, event)).toBe(false);
      expect(matchFilter({ until: 41 }, event)).toBe(false);
    });

    it("should match event by kind", () => {
      const event = user1.note("Test");
      expect(matchFilter({ kinds: [kinds.ShortTextNote] }, event)).toBe(true);
      expect(matchFilter({ kinds: [kinds.Metadata] }, event)).toBe(false);
    });

    it("should match event by author", () => {
      const event = user1.note("Test");
      expect(matchFilter({ authors: [user1.pubkey] }, event)).toBe(true);
      expect(matchFilter({ authors: [user2.pubkey] }, event)).toBe(false);
    });

    it("should match event by id", () => {
      const event = user1.note("Test");
      expect(matchFilter({ ids: [event.id] }, event)).toBe(true);
      expect(matchFilter({ ids: ["other-id"] }, event)).toBe(false);
    });

    it("should match event by tag (OR logic)", () => {
      const event = user1.note("Test", {
        tags: [
          ["t", "meme"],
          ["t", "cat"],
        ],
      });

      expect(matchFilter({ "#t": ["meme"] }, event)).toBe(true);
      expect(matchFilter({ "#t": ["cat"] }, event)).toBe(true);
      expect(matchFilter({ "#t": ["meme", "dog"] }, event)).toBe(true);
      expect(matchFilter({ "#t": ["dog"] }, event)).toBe(false);
    });

    it("should match event by time", () => {
      const event = user1.note("Test", { created_at: 1000 });

      expect(matchFilter({ since: 500 }, event)).toBe(true);
      expect(matchFilter({ since: 1500 }, event)).toBe(false);
      expect(matchFilter({ until: 1500 }, event)).toBe(true);
      expect(matchFilter({ until: 500 }, event)).toBe(false);
    });
  });

  describe("matchFilter- NIP-91 AND Operator", () => {
    describe("basic AND functionality", () => {
      it("should match event with AND operator requiring all tag values", () => {
        const event = user1.note("Test", {
          tags: [
            ["t", "meme"],
            ["t", "cat"],
          ],
        });

        // Must have both meme AND cat
        expect(matchFilter({ "&t": ["meme", "cat"] }, event)).toBe(true);
      });

      it("should not match event missing one AND tag value", () => {
        const event = user1.note("Test", {
          tags: [["t", "meme"]],
        });

        // Missing "cat"
        expect(matchFilter({ "&t": ["meme", "cat"] }, event)).toBe(false);
      });

      it("should not match event missing all AND tag values", () => {
        const event = user1.note("Test", {
          tags: [["t", "dog"]],
        });

        expect(matchFilter({ "&t": ["meme", "cat"] }, event)).toBe(false);
      });

      it("should match event with single AND value", () => {
        const event = user1.note("Test", {
          tags: [["t", "meme"]],
        });

        expect(matchFilter({ "&t": ["meme"] }, event)).toBe(true);
      });

      it("should match nothing with an empty AND array", () => {
        const event = user1.note("Test", {
          tags: [["t", "meme"]],
        });

        // NIP-01: an empty list matches no events
        expect(matchFilter({ "&t": [] }, event)).toBe(false);
      });
    });

    describe("AND with OR combination", () => {
      it("should combine AND and OR filters on same tag type", () => {
        // From NIP-91 spec example:
        // "&t": ["meme", "cat"] - must have both
        // "#t": ["black", "white"] - must have black OR white
        const event1 = user1.note("Test", {
          tags: [
            ["t", "meme"],
            ["t", "cat"],
            ["t", "black"],
          ],
        });

        const event2 = user1.note("Test", {
          tags: [
            ["t", "meme"],
            ["t", "cat"],
            ["t", "white"],
          ],
        });

        const event3 = user1.note("Test", {
          tags: [
            ["t", "meme"],
            ["t", "cat"],
          ],
        });

        const filter = {
          "&t": ["meme", "cat"],
          "#t": ["black", "white"],
        };

        expect(matchFilter(filter, event1)).toBe(true);
        expect(matchFilter(filter, event2)).toBe(true);
        expect(matchFilter(filter, event3)).toBe(false); // Missing black/white
      });

      it("should filter out OR values that are in AND tags (NIP-91 rule)", () => {
        const event1 = user1.note("Test", {
          tags: [
            ["t", "meme"],
            ["t", "cat"],
          ],
        });

        const event2 = user1.note("Test", {
          tags: [["t", "meme"]],
        });

        const event3 = user1.note("Test", {
          tags: [["t", "cat"]],
        });

        // Both AND and OR specify "meme", but AND takes precedence
        // So this requires: meme (from AND) AND cat (from OR after filtering)
        const filter = {
          "&t": ["meme"],
          "#t": ["meme", "cat"], // "meme" should be filtered out from OR
        };

        expect(matchFilter(filter, event1)).toBe(true); // Has both
        expect(matchFilter(filter, event2)).toBe(false); // Missing cat
        expect(matchFilter(filter, event3)).toBe(false); // Missing meme
      });

      it("should handle case where all OR values are filtered out", () => {
        const event = user1.note("Test", {
          tags: [["t", "meme"]],
        });

        // AND has "meme", OR only has "meme" - so OR becomes empty and is ignored
        const filter = {
          "&t": ["meme"],
          "#t": ["meme"],
        };

        expect(matchFilter(filter, event)).toBe(true);
      });

      it("should not match when missing AND but has OR", () => {
        const event = user1.note("Test", {
          tags: [["t", "black"]],
        });

        const filter = {
          "&t": ["meme", "cat"],
          "#t": ["black", "white"],
        };

        expect(matchFilter(filter, event)).toBe(false);
      });
    });

    describe("AND with multiple tag types", () => {
      it("should handle AND on different tag types", () => {
        const event1 = user1.note("Test", {
          tags: [
            ["t", "meme"],
            ["p", user2.pubkey],
          ],
        });

        const event2 = user1.note("Test", {
          tags: [["t", "meme"]],
        });

        const filter = {
          "&t": ["meme"],
          "&p": [user2.pubkey],
        };

        expect(matchFilter(filter, event1)).toBe(true);
        expect(matchFilter(filter, event2)).toBe(false);
      });

      it("should combine AND and OR on different tag types", () => {
        const event1 = user1.note("Test", {
          tags: [
            ["t", "meme"],
            ["p", user2.pubkey],
            ["e", "event-1"],
          ],
        });

        const event2 = user1.note("Test", {
          tags: [
            ["t", "meme"],
            ["p", user2.pubkey],
          ],
        });

        const filter = {
          "&t": ["meme"],
          "&p": [user2.pubkey],
          "#e": ["event-1", "event-2"],
        };

        expect(matchFilter(filter, event1)).toBe(true);
        expect(matchFilter(filter, event2)).toBe(false); // Missing e tag
      });
    });

    describe("AND with other filter types", () => {
      it("should combine AND with author filter", () => {
        const event1 = user1.note("Test", {
          tags: [
            ["t", "meme"],
            ["t", "cat"],
          ],
        });

        const event2 = user2.note("Test", {
          tags: [
            ["t", "meme"],
            ["t", "cat"],
          ],
        });

        const filter = {
          authors: [user1.pubkey],
          "&t": ["meme", "cat"],
        };

        expect(matchFilter(filter, event1)).toBe(true);
        expect(matchFilter(filter, event2)).toBe(false);
      });

      it("should combine AND with kind filter", () => {
        const event1 = user1.note("Test", {
          tags: [
            ["t", "meme"],
            ["t", "cat"],
          ],
        });

        const event2 = user1.profile({ name: "Test" });

        const filter = {
          kinds: [kinds.ShortTextNote],
          "&t": ["meme", "cat"],
        };

        expect(matchFilter(filter, event1)).toBe(true);
        expect(matchFilter(filter, event2)).toBe(false);
      });

      it("should combine AND with time filters", () => {
        const event1 = user1.note("Test", {
          created_at: 2000,
          tags: [
            ["t", "meme"],
            ["t", "cat"],
          ],
        });

        const event2 = user1.note("Test", {
          created_at: 500,
          tags: [
            ["t", "meme"],
            ["t", "cat"],
          ],
        });

        const filter = {
          since: 1000,
          "&t": ["meme", "cat"],
        };

        expect(matchFilter(filter, event1)).toBe(true);
        expect(matchFilter(filter, event2)).toBe(false);
      });

      it("should handle complex real-world scenario", () => {
        const perfectMatch = user1.note("Test", {
          created_at: 2000,
          tags: [
            ["t", "nostr"],
            ["t", "bitcoin"],
            ["t", "meme"],
            ["p", user2.pubkey],
          ],
        });

        const missingAndTag = user1.note("Test", {
          created_at: 2000,
          tags: [
            ["t", "nostr"],
            ["t", "meme"],
            ["p", user2.pubkey],
          ],
        });

        const wrongTime = user1.note("Test", {
          created_at: 500,
          tags: [
            ["t", "nostr"],
            ["t", "bitcoin"],
            ["t", "meme"],
            ["p", user2.pubkey],
          ],
        });

        const wrongAuthor = user2.note("Test", {
          created_at: 2000,
          tags: [
            ["t", "nostr"],
            ["t", "bitcoin"],
            ["t", "meme"],
            ["p", user2.pubkey],
          ],
        });

        const filter = {
          authors: [user1.pubkey],
          kinds: [kinds.ShortTextNote],
          since: 1000,
          "&t": ["nostr", "bitcoin"],
          "#t": ["meme"],
          "#p": [user2.pubkey],
        };

        expect(matchFilter(filter, perfectMatch)).toBe(true);
        expect(matchFilter(filter, missingAndTag)).toBe(false);
        expect(matchFilter(filter, wrongTime)).toBe(false);
        expect(matchFilter(filter, wrongAuthor)).toBe(false);
      });
    });

    describe("edge cases", () => {
      it("should handle event with no tags", () => {
        const event = user1.note("Test", { tags: [] });

        expect(matchFilter({ "&t": ["meme"] }, event)).toBe(false);
        expect(matchFilter({ "#t": ["meme"] }, event)).toBe(false);
      });

      it("should handle AND on non-indexable tag", () => {
        const event = user1.note("Test", {
          tags: [["nonindexable", "value"]],
        });

        // Non-single-letter tags are not indexable
        expect(matchFilter({ "&nonindexable": ["value"] }, event)).toBe(false);
      });

      it("should match event with extra tags beyond AND requirements", () => {
        const event = user1.note("Test", {
          tags: [
            ["t", "meme"],
            ["t", "cat"],
            ["t", "dog"],
            ["t", "bird"],
          ],
        });

        expect(matchFilter({ "&t": ["meme", "cat"] }, event)).toBe(true);
      });

      it("should handle multiple AND values with duplicates in event", () => {
        const event = user1.note("Test", {
          tags: [
            ["t", "meme"],
            ["t", "meme"], // duplicate
            ["t", "cat"],
          ],
        });

        expect(matchFilter({ "&t": ["meme", "cat"] }, event)).toBe(true);
      });
    });
  });

  describe("getIndexableTags (D-04)", () => {
    it("writes the memo non-enumerable and a spread copy with different tags recomputes its own set", () => {
      const event = user1.note("Test", { tags: [["t", "meme"]] });
      const original = getIndexableTags(event);
      expect(original).toEqual(new Set(["t:meme"]));

      // Non-enumerable: doesn't show up in Object.keys/for-in/spread
      const descriptor = Object.getOwnPropertyDescriptor(event, EventIndexableTagsSymbol);
      expect(descriptor?.enumerable).toBe(false);

      // A spread copy with DIFFERENT tags must not inherit the source's memo
      const copy = { ...event, tags: [["t", "dog"]] };
      expect(Object.prototype.hasOwnProperty.call(copy, EventIndexableTagsSymbol)).toBe(false);

      // The copy recomputes its own indexable set from its own tags -- hand-derived, not the source's
      const handDerived = new Set(["t:dog"]);
      const recomputed = getIndexableTags(copy);
      expect(recomputed).toEqual(handDerived);
      expect(recomputed).not.toBe(original);
    });
  });

  describe("matchFilters - Multiple Filters", () => {
    it("should match if any filter matches (OR at filter level)", () => {
      const event1 = user1.note("Test", {
        tags: [
          ["t", "meme"],
          ["t", "cat"],
        ],
      });

      const event2 = user2.note("Test", { tags: [] });

      const filters = [
        {
          "&t": ["meme", "cat"],
        },
        {
          authors: [user2.pubkey],
        },
      ];

      expect(matchFilters(filters, event1)).toBe(true);
      expect(matchFilters(filters, event2)).toBe(true);
    });

    it("should not match if no filters match", () => {
      const event = user1.note("Test", {
        tags: [["t", "dog"]],
      });

      const filters = [
        {
          "&t": ["meme", "cat"],
        },
        {
          authors: [user2.pubkey],
        },
      ];

      expect(matchFilters(filters, event)).toBe(false);
    });

    it("should handle empty filters array", () => {
      const event = user1.note("Test");

      expect(matchFilters([], event)).toBe(false);
    });
  });
});

describe("mergeFilters", () => {
  const { mergeFilters } = filterHelpers;

  it.each([0, 1, 8, 31, 32, 33, 64, 1000])("preserves first-seen order and deduplicates %i values", (length) => {
    const values = Array.from({ length }, (_, index) => `value-${index}`);
    const first = values.slice(0, Math.ceil(length / 2)).reverse();
    const expected = [...first, ...values.filter((value) => !first.includes(value))];
    const properties = ["authors", "ids", "#t", "&t", "#long", "&long"];

    for (const property of properties) {
      const result = mergeFilters({ [property]: [...first, ...first] }, { [property]: values }, { [property]: first });

      expect(result).toEqual({ [property]: expected });
      expect(Array.isArray(Reflect.get(result, property))).toBe(true);
    }
  });

  it("keeps membership separate for each property across many small filters", () => {
    const filters: Filter[] = Array.from({ length: 80 }, (_, index) => ({
      authors: [`value-${index % 40}`],
      ids: [`value-${(index + 1) % 40}`],
      "#t": [`value-${index % 40}`],
      "&t": [`value-${(index + 2) % 40}`],
      kinds: [index % 40],
    }));
    const values = Array.from({ length: 40 }, (_, index) => `value-${index}`);

    expect(mergeFilters(...filters)).toEqual({
      authors: values,
      ids: [...values.slice(1), values[0]],
      "#t": values,
      "&t": [...values.slice(2), ...values.slice(0, 2)],
      kinds: Array.from({ length: 40 }, (_, index) => index),
    });
  });

  it.each([8, 64])("preserves SameValueZero deduplication and the first negative zero with %i kinds", (length) => {
    const kinds = [-0, NaN, ...Array.from({ length }, (_, index) => index + 1)];
    const result = mergeFilters({ kinds }, { kinds: [0, NaN, 1] });

    expect(result.kinds).toEqual(kinds);
    expect(Object.is(result.kinds![0], -0)).toBe(true);
  });

  it("preserves empty and undefined fields and ignores search", () => {
    expect(mergeFilters()).toEqual({});
    expect(mergeFilters({ authors: undefined, kinds: [], "#t": [], "&t": undefined, search: "ignored" })).toEqual({
      kinds: [],
      "#t": [],
    });
    expect(mergeFilters({ authors: [] }, { authors: undefined })).toEqual({ authors: [] });
  });

  it("preserves truthiness-based numeric bound merging", () => {
    expect(mergeFilters({ limit: 0, since: 0, until: 0 })).toEqual({});
    expect(
      mergeFilters(
        { limit: 10, since: 100, until: 200 },
        { limit: 20, since: 50, until: 150 },
        { limit: 0, since: 0, until: 300 },
      ),
    ).toEqual({ limit: 20, since: 50, until: 300 });
  });

  it.each([8, 64])("does not mutate or reuse input arrays with %i values", (length) => {
    const authors = Array.from({ length }, (_, index) => `author-${index}`);
    const filter: Filter = { authors, kinds: [1], "#t": ["topic"], "&t": ["required"] };
    const original = structuredClone(filter);
    for (const values of Object.values(filter)) Object.freeze(values);
    Object.freeze(filter);

    const result = mergeFilters(filter, { authors: [authors[0], "another"] });

    expect(filter).toEqual(original);
    expect(result.authors).toEqual([...authors, "another"]);
    for (const property of Object.keys(filter)) {
      expect(Reflect.get(result, property)).not.toBe(Reflect.get(filter, property));
    }

    result.authors!.push("changed");
    expect(filter).toEqual(original);
  });
});

describe("isNeverMatchingFilter", () => {
  const { isNeverMatchingFilter } = filterHelpers;

  it("should detect empty lists", () => {
    expect(isNeverMatchingFilter({ ids: [] })).toBe(true);
    expect(isNeverMatchingFilter({ authors: [] })).toBe(true);
    expect(isNeverMatchingFilter({ kinds: [] })).toBe(true);
    expect(isNeverMatchingFilter({ "#t": [] })).toBe(true);
    expect(isNeverMatchingFilter({ "&t": [] })).toBe(true);
    expect(isNeverMatchingFilter({ kinds: [1], "#p": ["alice"], "&t": [] })).toBe(true);
  });

  it("should ignore absent and non-empty lists", () => {
    expect(isNeverMatchingFilter({})).toBe(false);
    expect(isNeverMatchingFilter({ since: 0 })).toBe(false);
    expect(isNeverMatchingFilter({ "#t": ["a"] })).toBe(false);
    expect(isNeverMatchingFilter({ "#t": undefined, "&t": undefined })).toBe(false);
    expect(isNeverMatchingFilter({ kinds: [1], authors: ["alice"], ids: ["id"] })).toBe(false);
  });

  it("should only check the raw lists, not OR values left after NIP-91 AND values", () => {
    expect(isNeverMatchingFilter({ "&t": ["a"], "#t": ["a"] })).toBe(false);
  });
});

describe("hasAndTags", () => {
  it("should detect AND tag values", () => {
    expect(filterHelpers.hasAndTags({ "&t": ["meme"] })).toBe(true);
  });

  it("should ignore filters without AND tag values", () => {
    expect(filterHelpers.hasAndTags({ "#t": ["meme"] })).toBe(false);
    expect(filterHelpers.hasAndTags({ "&t": [] })).toBe(false);
    expect(filterHelpers.hasAndTags({ "&t": undefined })).toBe(false);
  });
});

describe("addAndTagsToOrTags", () => {
  const { addAndTagsToOrTags } = filterHelpers;

  it("expands an empty OR selector without changing the original local filter", () => {
    const filter: Filter = { "&t": ["meme"], "#t": [] };
    const expanded = addAndTagsToOrTags(filter);
    const event = new FakeUser().note("Test", { tags: [["t", "meme"]] });

    expect(expanded).toEqual({ "&t": ["meme"], "#t": ["meme"] });
    expect(filter).toEqual({ "&t": ["meme"], "#t": [] });
    expect(filterHelpers.matchFilter(filter, event)).toBe(false);
    expect(filterHelpers.compileFilter(filter)(event)).toBe(false);
    expect(filterHelpers.matchFilter(expanded, event)).toBe(true);
    expect(filterHelpers.compileFilter(expanded)(event)).toBe(true);
  });

  it("should add AND tag values to OR tags", () => {
    expect(addAndTagsToOrTags({ kinds: [1], "&t": ["meme", "cat"] })).toEqual({
      kinds: [1],
      "&t": ["meme", "cat"],
      "#t": ["meme", "cat"],
    });
  });

  it("should keep existing OR values and only add missing AND values", () => {
    const filter: Filter = { "&t": ["meme", "cat"], "#t": ["black", "meme"] };

    expect(addAndTagsToOrTags(filter)["#t"]).toEqual(["black", "meme", "cat"]);
  });

  it("should not mutate the original filter", () => {
    const orValues = ["black"];
    const filter: Filter = { "&t": ["meme"], "#t": orValues };

    addAndTagsToOrTags(filter);

    expect(filter).toEqual({ "&t": ["meme"], "#t": ["black"] });
    expect(orValues).toEqual(["black"]);
  });

  it("should return the same filter when nothing needs to be added", () => {
    const plain: Filter = { kinds: [1], "#t": ["meme"] };
    const covered: Filter = { "&t": ["meme"], "#t": ["meme", "cat"] };
    const empty: Filter = { "&t": [] };

    expect(addAndTagsToOrTags(plain)).toBe(plain);
    expect(addAndTagsToOrTags(covered)).toBe(covered);
    expect(addAndTagsToOrTags(empty)).toBe(empty);
  });

  it("should be idempotent", () => {
    const once = addAndTagsToOrTags({ "&t": ["meme", "cat", "meme"], "&p": ["alice"] });

    expect(addAndTagsToOrTags(once)).toBe(once);
    expect(once["#t"]).toEqual(["meme", "cat"]);
    expect(once["#p"]).toEqual(["alice"]);
  });

  it("should match the same events as the original filter", () => {
    const user = new FakeUser();
    const events = [
      user.note("all", {
        tags: [
          ["t", "meme"],
          ["t", "cat"],
          ["t", "black"],
        ],
      }),
      user.note("no or", {
        tags: [
          ["t", "meme"],
          ["t", "cat"],
        ],
      }),
      user.note("one and", {
        tags: [
          ["t", "meme"],
          ["t", "white"],
        ],
      }),
      user.note("or only", { tags: [["t", "black"]] }),
    ];
    const filters: Filter[] = [
      { "&t": ["meme", "cat"] },
      { "&t": ["meme", "cat"], "#t": ["black", "white"] },
      { "&t": ["meme"], "#t": ["cat", "white"] },
    ];

    for (const filter of filters) {
      const expanded = addAndTagsToOrTags(filter);

      for (const event of events) {
        expect(filterHelpers.matchFilter(expanded, event)).toBe(filterHelpers.matchFilter(filter, event));
        expect(filterHelpers.compileFilter(expanded)(event)).toBe(filterHelpers.matchFilter(filter, event));
      }
    }
  });
});
