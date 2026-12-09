import { describe, expect, test } from "bun:test";
import {
  createPauseSnapshot,
  createResumeSnapshot,
  currentPosition,
  effectiveElapsedMs,
  type TimelineSnapshot,
} from "../src/lib/timeline";

function snapshot(overrides: Partial<TimelineSnapshot> = {}): TimelineSnapshot {
  return {
    videoId: "abc",
    trackName: "track",
    artistName: "artist",
    image: "",
    isPlaying: true,
    positionSec: 10,
    anchorServerTime: 1_000,
    startedAt: 1_000,
    pausedDurationMs: 0,
    durationMs: 100_000,
    ...overrides,
  };
}

describe("timeline math", () => {
  test("playing position advances with server time", () => {
    expect(currentPosition(snapshot(), 11_000)).toBe(20);
  });

  test("paused position is frozen", () => {
    expect(currentPosition(snapshot({ isPlaying: false }), 999_999)).toBe(10);
  });

  test("pause snapshot freezes the computed position", () => {
    const paused = createPauseSnapshot(snapshot(), 6_000);
    expect(paused.isPlaying).toBe(false);
    expect(paused.positionSec).toBe(15);
    expect(paused.anchorServerTime).toBe(6_000);
  });

  test("resume snapshot keeps the position and counts pause time", () => {
    const paused = createPauseSnapshot(snapshot(), 6_000);
    const resumed = createResumeSnapshot(paused, 9_000);
    expect(resumed.isPlaying).toBe(true);
    expect(resumed.positionSec).toBe(15);
    expect(resumed.pausedDurationMs).toBe(3_000);
  });

  test("elapsed playback time ignores paused spans", () => {
    const resumed = createResumeSnapshot(
      createPauseSnapshot(snapshot(), 6_000),
      9_000,
    );
    expect(effectiveElapsedMs(resumed, 12_000)).toBe(8_000);
  });
});
