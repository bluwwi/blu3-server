import { describe, expect, test } from "bun:test";
import { MAX_SUGGESTIONS, normalizeSuggestions } from "../src/lib/suggestions";

describe("suggestion normalization", () => {
  test("trims values and drops empties", () => {
    expect(normalizeSuggestions(["  arijit singh ", "", "   "])).toEqual([
      "arijit singh",
    ]);
  });

  test("de-duplicates case-insensitively, keeping the first spelling", () => {
    expect(
      normalizeSuggestions(["Lofi", "lofi", "LOFI", "lofi beats"]),
    ).toEqual(["Lofi", "lofi beats"]);
  });

  test("caps the result list", () => {
    const raw = Array.from({ length: 20 }, (_, i) => `query ${i}`);
    expect(normalizeSuggestions(raw)).toHaveLength(MAX_SUGGESTIONS);
  });

  test("ignores non-string entries", () => {
    expect(normalizeSuggestions(["ok", 42, null, { q: "no" }])).toEqual(["ok"]);
  });

  test("returns an empty list for non-arrays", () => {
    expect(normalizeSuggestions(null)).toEqual([]);
    expect(normalizeSuggestions("nope")).toEqual([]);
    expect(normalizeSuggestions(undefined)).toEqual([]);
  });
});
