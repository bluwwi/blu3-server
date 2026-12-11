import { describe, expect, test } from "bun:test";
import { parseIncomingMessage } from "../src/ws/schemas";

describe("incoming websocket messages", () => {
  test("accepts a valid play message", () => {
    const result = parseIncomingMessage(
      JSON.stringify({ type: "playback:play", videoId: "dQw4w9WgXcQ" }),
    );
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.message.type).toBe("playback:play");
  });

  test("rejects invalid JSON without throwing", () => {
    const result = parseIncomingMessage("{not json");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBe("Invalid JSON");
  });

  test("rejects unknown message types", () => {
    expect(parseIncomingMessage(JSON.stringify({ type: "playback:drop" })).ok).toBe(false);
  });

  test("rejects a missing video id", () => {
    expect(
      parseIncomingMessage(JSON.stringify({ type: "playback:play" })).ok,
    ).toBe(false);
  });

  test("rejects out-of-range seeks", () => {
    const result = parseIncomingMessage(
      JSON.stringify({ type: "playback:seek", currentTime: 999_999 }),
    );
    expect(result.ok).toBe(false);
  });

  test("rejects oversized frames before parsing", () => {
    const result = parseIncomingMessage("x".repeat(64 * 1024 + 1));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBe("Message too large");
  });

  test("rejects unknown frame types", () => {
    expect(parseIncomingMessage(42).ok).toBe(false);
  });

  test("strips unknown fields from chat messages", () => {
    const result = parseIncomingMessage(
      JSON.stringify({ type: "chat:send", text: "hi", extra: true }),
    );
    expect(result.ok).toBe(true);
    if (result.ok) expect("extra" in result.message).toBe(false);
  });
});
