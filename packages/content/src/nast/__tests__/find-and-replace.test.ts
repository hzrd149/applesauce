import { describe, expect, it } from "vitest";
import { findAndReplace } from "../find-and-replace.js";
import { Root, Text } from "../types.js";

function tree(...values: string[]): Root {
  return { type: "root", children: values.map((value) => ({ type: "text", value })) };
}

describe("findAndReplace", () => {
  it("preserves unmatched nodes and visits matching nodes after them", () => {
    const root = tree("unmatched", "also unmatched", "target");
    const original = root.children.slice();
    findAndReplace(root, [[/target/g, () => "changed"]]);
    expect(root.children).toEqual([original[0], original[1], { type: "text", value: "changed" }]);
    expect(root.children[0]).toBe(original[0]);
    expect(root.children[1]).toBe(original[1]);
  });

  it("skips replacement nodes while continuing through adjacent original nodes", () => {
    const root = tree("a", "a", "untouched", "a");
    let replacements = 0;
    findAndReplace(root, [
      [
        /a/g,
        () => {
          replacements++;
          return [
            { type: "text", value: "a!" },
            { type: "hashtag", hashtag: "tag" },
          ];
        },
      ],
    ]);
    expect(replacements).toBe(3);
    expect(root.children).toEqual([
      { type: "text", value: "a!" },
      { type: "hashtag", hashtag: "tag" },
      { type: "text", value: "a!" },
      { type: "hashtag", hashtag: "tag" },
      { type: "text", value: "untouched" },
      { type: "text", value: "a!" },
      { type: "hashtag", hashtag: "tag" },
    ]);
  });

  it("preserves rejected matches and continues to subsequent text nodes", () => {
    const root = tree("skip", "keep", "skip");
    const originals = root.children.slice();
    findAndReplace(root, [[/skip|keep/g, (match) => (match === "skip" ? false : "changed")]]);
    expect(root.children).toEqual([originals[0], { type: "text", value: "changed" }, originals[2]]);
    expect(root.children[0]).toBe(originals[0]);
    expect(root.children[2]).toBe(originals[2]);
  });

  it("handles deletion, global matches, and subsequent transformer passes", () => {
    const root = tree("remove", "aba", "remaining");
    findAndReplace(root, [
      [/^remove$/, () => null],
      [/a/g, () => "A"],
      [/b/, () => "B"],
    ]);
    expect((root.children as Text[]).map((node) => node.value).join("")).toBe("ABAremAining");
  });

  it("visits nested text without skipping adjacent root nodes", () => {
    const nested = tree("a", "untouched", "a");
    const root = tree("before", "a");
    root.children.splice(1, 0, nested as unknown as Text);

    findAndReplace(root, [[/a/g, () => "A"]]);

    expect(nested.children).toEqual(tree("A", "untouched", "A").children);
    expect(root.children).toEqual([tree("before").children[0], nested, tree("A").children[0]]);
  });

  it("visits children attached to a text node even after replacing it", () => {
    const root = tree("outer", "after");
    const original = root.children[0] as Text & { children?: Text[] };
    const visited: string[] = [];

    findAndReplace(root, [
      [
        /outer|inner|after/g,
        (match) => {
          visited.push(match);
          if (match === "outer") original.children = [{ type: "text", value: "inner" }];
          return match.toUpperCase();
        },
      ],
    ]);

    expect(visited).toEqual(["outer", "inner", "after"]);
    expect(original.children).toEqual([{ type: "text", value: "INNER" }]);
    expect(root.children).toEqual(tree("OUTER", "AFTER").children);
  });

  it("visits nested children added to a later sibling during replacement", () => {
    const root = tree("first", "later");
    const later = root.children[1] as Text & { children?: Text[] };

    findAndReplace(root, [
      [
        /first|nested/g,
        (match) => {
          if (match === "first") later.children = [{ type: "text", value: "nested" }];
          return match.toUpperCase();
        },
      ],
    ]);

    expect(later.children).toEqual([{ type: "text", value: "NESTED" }]);
    expect(root.children[1]).toBe(later);
  });

  it("uses the current root children when a callback replaces the array", () => {
    const root = tree("first", "discarded");
    const first = root.children[0];

    findAndReplace(root, [
      [
        /first|next/g,
        (match) => {
          if (match === "first") root.children = [first, { type: "text", value: "next" }];
          return match.toUpperCase();
        },
      ],
    ]);

    expect(root.children).toEqual(tree("FIRST", "NEXT").children);
  });

  it("retains indexOf behavior for repeated node references", () => {
    const shared: Text = { type: "text", value: "a" };
    const root: Root = { type: "root", children: [shared, shared] };
    let matches = 0;

    findAndReplace(root, [[/a/g, () => (++matches === 1 ? false : "A")]]);

    expect(matches).toBe(3);
    expect(root.children).toEqual(tree("A", "A").children);
  });

  it("walks nested replacements in subsequent passes", () => {
    const root = tree("a");
    const nested = tree("b");

    findAndReplace(root, [
      [/a/g, () => nested as unknown as Text],
      [/b/g, () => "B"],
    ]);

    expect(root.children).toEqual([nested]);
    expect(nested.children).toEqual(tree("B").children);
  });

  it("leaves readonly trees untouched when matches are rejected or absent", () => {
    const nested = tree("rejected");
    const root = tree("unmatched");
    root.children.push(nested as unknown as Text);

    for (const parent of [root, nested]) {
      for (const node of parent.children) Object.freeze(node);
      Object.freeze(parent.children);
      Object.freeze(parent);
    }

    expect(() => findAndReplace(root, [[/rejected/g, () => false]])).not.toThrow();
    expect(root.children[0]).toEqual({ type: "text", value: "unmatched" });
    expect(nested.children[0]).toEqual({ type: "text", value: "rejected" });
  });
});
