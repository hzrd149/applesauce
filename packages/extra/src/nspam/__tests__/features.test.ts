import type { NostrEvent } from "applesauce-core/helpers";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { charWbNgrams, extractNspamFeatures, hashNgrams, NSPAM_HASH_BUCKETS, wordNgrams } from "../features.js";

// Generated from the Python reference (barrydeen/nostrarchives-api scripts/nspam) with the upstream
// hash and parity fixtures, plus extra bundles covering Unicode whitespace, casefolding and URL edge cases
const fixtures = join(__dirname, "fixtures");
const { hashes, bundles } = JSON.parse(readFileSync(join(fixtures, "nspam-v2.4.json"), "utf8")) as {
  hashes: { token: string; word_buckets: Bucket[]; char_wb_buckets: Bucket[] }[];
  bundles: { notes: NostrEvent[]; hashed: string; dense: number[]; raw: number; score: number }[];
};
type Bucket = { index: number; value: number };

const buckets = (grams: string[]) => {
  const features = new Map<number, number>();
  hashNgrams(features, 0, grams);
  return [...features].map(([index, value]) => ({ index, value })).sort((a, b) => a.index - b.index);
};

describe("nspam features", () => {
  it("preserves signed UTF-8 hashes when a reused buffer grows and then shrinks", () => {
    // Golden buckets from the original TextEncoder.encode-based implementation.
    const cases: [string, number, number][] = [
      ["", 0, 1],
      ["a", 92594, 1],
      ["ab", 10401, -1],
      ["abc", 27654, -1],
      ["abcd", 92010, 1],
      ["abcde", 25866, -1],
      ["é", 67463, 1],
      ["日本語", 101737, -1],
      ["💜", 126606, 1],
      ["a💜b", 117691, -1],
      ["\ud800", 88383, -1],
      ["\udc00", 88383, -1],
      ["\ud800x\udc00", 25902, -1],
      ["\u0800".repeat(100), 10402, -1],
      ["x", 39707, 1],
      ["", 0, 1],
      ["😀".repeat(1000), 6089, 1],
      ["z", 91625, -1],
    ];
    const expected = new Map<number, number>([[NSPAM_HASH_BUCKETS, 7]]);
    for (const [, index, value] of cases) {
      const bucket = NSPAM_HASH_BUCKETS + index;
      expected.set(bucket, (expected.get(bucket) ?? 0) + value);
    }

    const features = new Map<number, number>([[NSPAM_HASH_BUCKETS, 7]]);
    hashNgrams(features, NSPAM_HASH_BUCKETS, cases.map(([gram]) => gram).values());
    expect(features).toEqual(expected);
  });

  it("preserves the original hash map across deterministic UTF-16 gram sets", () => {
    const features = new Map<number, number>();
    for (let i = 0; i < 300; i++) {
      const grams = Array.from({ length: 20 }, (_, j) =>
        Array.from({ length: (i + j) % 40 }, (_, k) =>
          String.fromCharCode((i * 2347 + j * 831 + k * 173) & 65535),
        ).join(""),
      );
      hashNgrams(features, NSPAM_HASH_BUCKETS, grams);
    }

    // Includes map insertion order, bucket collisions, weights and surrogate replacement.
    expect(
      createHash("sha256")
        .update(JSON.stringify([...features]))
        .digest("hex"),
    ).toBe("4eceae7da0dd8bbb44dbaef03580c6eacb50bcc67668d6a6ce9cba344c1b20c0");
  });

  it.each(hashes)("hashes $token like sklearn", ({ token, word_buckets, char_wb_buckets }) => {
    expect(buckets(wordNgrams(token))).toEqual(word_buckets);
    // The upstream fixture truncates char buckets at 32 entries
    expect(buckets(charWbNgrams(token)).slice(0, char_wb_buckets.length)).toEqual(char_wb_buckets);
  });

  it.each(bundles.map((b, i) => [i, b] as const))("matches the reference features for bundle %i", (_, bundle) => {
    const features = extractNspamFeatures(bundle.notes);
    const hashed = [...features]
      .filter(([i, v]) => i < NSPAM_HASH_BUCKETS * 2 && v !== 0)
      .sort((a, b) => a[0] - b[0])
      .map(([i, v]) => `${i}:${v}`)
      .join("\n");

    expect(createHash("sha256").update(hashed).digest("hex")).toBe(bundle.hashed);
    expect(bundle.dense.map((_, i) => features.get(NSPAM_HASH_BUCKETS * 2 + i) ?? 0)).toEqual(bundle.dense);
  });
});
