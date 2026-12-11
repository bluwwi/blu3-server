import { describe, expect, test } from "bun:test";
import { normalizeThumbnail } from "../src/lib/ytAudio";

describe("thumbnail normalization", () => {
  test("keeps the best YouTube URL the API reported", () => {
    expect(
      normalizeThumbnail("https://i.ytimg.com/vi/abc/hqdefault.jpg"),
    ).toBe("https://i.ytimg.com/vi/abc/hqdefault.jpg");
  });

  test("does not force maxresdefault onto lower-resolution thumbnails", () => {
    expect(
      normalizeThumbnail("https://i.ytimg.com/vi/abc/sddefault.jpg"),
    ).not.toContain("maxresdefault");
  });

  test("keeps maxresdefault when the API reports it", () => {
    expect(
      normalizeThumbnail("https://i.ytimg.com/vi/abc/maxresdefault.jpg"),
    ).toBe("https://i.ytimg.com/vi/abc/maxresdefault.jpg");
  });

  test("upscales googleusercontent avatars", () => {
    expect(
      normalizeThumbnail("https://lh3.googleusercontent.com/a/abc=s96-c"),
    ).toContain("=s1080");
  });

  test("passes empty values through", () => {
    expect(normalizeThumbnail("")).toBe("");
  });
});
