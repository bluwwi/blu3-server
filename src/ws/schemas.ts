import { z } from "zod";

const MAX_MESSAGE_BYTES = 64 * 1024;
const MAX_ID_LENGTH = 64;
const MAX_NAME_LENGTH = 200;
const MAX_TEXT_LENGTH = 500;
const MAX_URL_LENGTH = 2048;
const MAX_DURATION_MS = 24 * 60 * 60 * 1000;
const MAX_SEEK_SEC = 60 * 60 * 24;

const id = z.string().trim().min(1).max(MAX_ID_LENGTH);
const optionalTimestamp = z.number().min(0).max(Number.MAX_SAFE_INTEGER).optional();
const positionSec = z.number().min(0).max(MAX_SEEK_SEC);
const durationMs = z.number().min(0).max(MAX_DURATION_MS);

const queueTrackSchema = z.object({
  id: z.string().trim().min(1).max(MAX_ID_LENGTH),
  source: z.string().trim().max(32).optional(),
  videoId: z.string().trim().min(1).max(MAX_ID_LENGTH),
  name: z.string().max(MAX_NAME_LENGTH).optional().default(""),
  artists: z
    .array(z.object({ name: z.string().max(MAX_NAME_LENGTH) }))
    .max(20)
    .optional()
    .default([]),
  image: z.string().max(MAX_URL_LENGTH).optional().default(""),
  duration_ms: durationMs.optional(),
});

export const incomingMessageSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("clock_sync_request") }),
  z.object({
    type: z.literal("chat:send"),
    text: z.string().trim().min(1).max(MAX_TEXT_LENGTH),
  }),
  z.object({
    type: z.literal("playback:play"),
    id: z.string().max(MAX_ID_LENGTH).optional(),
    source: z.string().max(32).optional(),
    videoId: id,
    trackName: z.string().max(MAX_NAME_LENGTH).optional(),
    artistName: z.string().max(MAX_NAME_LENGTH).optional(),
    image: z.string().max(MAX_URL_LENGTH).optional(),
    currentTime: positionSec.optional(),
    duration_ms: durationMs.optional(),
  }),
  z.object({
    type: z.literal("playback:pause"),
    currentTime: positionSec.optional(),
  }),
  z.object({
    type: z.literal("playback:seek"),
    currentTime: positionSec.optional(),
  }),
  z.object({
    type: z.literal("playback:ended"),
    videoId: id.optional(),
    startedAt: optionalTimestamp,
    currentTime: positionSec.optional(),
  }),
  z.object({
    type: z.literal("playback:mode"),
    shuffle: z.boolean().optional(),
    repeatMode: z.enum(["off", "all", "one"]).optional(),
  }),
  z.object({ type: z.literal("playback:sync_request") }),
  z.object({
    type: z.literal("queue:add"),
    track: queueTrackSchema,
  }),
  z.object({ type: z.literal("queue:remove"), trackId: id }),
  z.object({ type: z.literal("queue:cycle_current"), trackId: id }),
  z.object({ type: z.literal("queue:clear") }),
  z.object({
    type: z.literal("progress"),
    currentTime: positionSec,
  }),
]);

export type IncomingMessage = z.infer<typeof incomingMessageSchema>;

export type ParseResult =
  | { ok: true; message: IncomingMessage }
  | { ok: false; error: string };

export function parseIncomingMessage(data: unknown): ParseResult {
  let raw: string;

  if (typeof data === "string") {
    raw = data;
  } else if (data instanceof Uint8Array) {
    raw = Buffer.from(data).toString("utf8");
  } else {
    return { ok: false, error: "Unsupported frame type" };
  }

  if (Buffer.byteLength(raw, "utf8") > MAX_MESSAGE_BYTES) {
    return { ok: false, error: "Message too large" };
  }

  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return { ok: false, error: "Invalid JSON" };
  }

  const parsed = incomingMessageSchema.safeParse(json);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = issue?.path?.join(".");
    return {
      ok: false,
      error: path ? `${path}: ${issue.message}` : issue?.message ?? "Invalid message",
    };
  }

  return { ok: true, message: parsed.data };
}
