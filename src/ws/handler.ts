import { consumeWsTicket } from "../lib/tickets.js";
import {
  getOrCreateRoom,
  addClient,
  removeClient,
  broadcast,
  sendTo,
  getRoomMembers,
  isHostInRoom,
  type WSClient,
  type ChatMessage,
  getRecentTracks,
  pushRecentTrack,
  getQueue,
  addToQueue,
  removeFromQueue,
  insertQueueTop,
  getPlaybackMode,
  moveQueueTrackToEnd,
  type QueueTrack,
  type PlaybackState,
  clearQueue,
  getPlayback,
  setPlayback,
  getTimeline,
} from "./roomManager.js";
import { parseIncomingMessage, type IncomingMessage } from "./schemas.js";
import { createPauseSnapshot, createResumeSnapshot, currentPosition } from "../lib/timeline.js";
import { nanoid } from "nanoid";
import { db } from "../db/index.js";
import { rooms, roomQueue, users } from "../db/schema.js";
import { eq, asc, sql } from "drizzle-orm";
import { pushTrackHistory } from "../db/trackHistory.js";
import { getYouTubeAudioUrl } from "../lib/ytAudio.js";
import { resolveJioSaavn } from "../lib/jiosaavnAudio.js";

const MAX_SEEK_SEC = 3600;
const ROOM_CODE_PATTERN = /^[A-Z0-9]{4,8}$/;
const MAX_TIMER_MS = 24 * 60 * 60 * 1000;
const UNKNOWN_TRACK_FALLBACK_MS = 4 * 60 * 1000;

function clampTime(v: number | undefined | null, max = MAX_SEEK_SEC): number {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? Math.max(0, Math.min(n, max)) : 0;
}

function rejectSocket(ws: any, message: string, code = 4001): null {
  try {
    ws.send(JSON.stringify({ type: "error", message }));
  } catch {}
  try {
    ws.close(code, message);
  } catch {}
  return null;
}

function sendError(ws: any, code: string, message?: string): void {
  try {
    ws.send(JSON.stringify({ type: "error", code, ...(message ? { message } : {}) }));
  } catch {}
}

function preResolveTrack(roomCode: string, nt: QueueTrack | null | undefined): void {
  if (!nt?.videoId) return;
  (async () => {
    let url: string | null = null;
    const preferYoutube = nt.source === "youtube";

    if (!preferYoutube && nt.name?.trim()) {
      const jr = await resolveJioSaavn(nt.videoId, nt.name, nt.artists?.[0]?.name, nt.duration_ms).catch(() => null);
      if (jr?.url) url = `/api/audio/${nt.videoId}`;
    }
    if (!url && /^[a-zA-Z0-9_-]{11}$/.test(nt.videoId)) {
      const yt = await getYouTubeAudioUrl(nt.videoId).catch(() => null);
      if (yt) url = `/api/audio/${nt.videoId}`;
    }
    if (url) broadcast(roomCode, { type: "track:preresolved", videoId: nt.videoId, audioUrl: url });
  })();
}

// ── Server-side auto-advance timers ──────────────────────
const advanceTimers = new Map<string, ReturnType<typeof setTimeout>>();
const roomsAdvancing = new Set<string>();

function cancelTrackEnd(roomCode: string) {
  const existing = advanceTimers.get(roomCode);
  if (existing) {
    clearTimeout(existing);
    advanceTimers.delete(roomCode);
  }
}

interface AdvanceExpectation {
  videoId?: string | null;
  startedAt?: number;
  fromTimer: boolean;
}

function scheduleTrackEnd(
  roomCode: string,
  delayMs: number,
  videoId: string | null,
  startedAt: number,
): void {
  cancelTrackEnd(roomCode);
  if (delayMs <= 0 || delayMs > MAX_TIMER_MS) return;

  advanceTimers.set(roomCode, setTimeout(() => {
    advanceTimers.delete(roomCode);
    void advanceFromTrackEnd(roomCode, { videoId, startedAt, fromTimer: true })
      .catch((err) => console.error("[WS] auto-advance failed:", err));
  }, delayMs));
}

async function advanceFromTrackEnd(roomCode: string, expected: AdvanceExpectation): Promise<void> {
  if (roomsAdvancing.has(roomCode)) return;
  roomsAdvancing.add(roomCode);

  try {
    cancelTrackEnd(roomCode);

    const tl = await getTimeline(roomCode);
    if (!tl.isPlaying || !tl.videoId) return;

    if (expected.videoId && expected.videoId !== tl.videoId) return;
    if (expected.startedAt && tl.startedAt && expected.startedAt !== tl.startedAt) return;

    const serverNow = Date.now();

    if (tl.durationMs > 0) {
      const remainingMs = tl.durationMs - currentPosition(tl, serverNow) * 1000;
      const toleranceMs = expected.fromTimer ? 1000 : 2000;

      if (remainingMs > toleranceMs) {
        if (expected.fromTimer) {
          scheduleTrackEnd(roomCode, remainingMs, tl.videoId, tl.startedAt);
        }
        return;
      }
    }

    const [roomRow] = await db.select().from(rooms).where(eq(rooms.code, roomCode)).limit(1);
    if (!roomRow) return;

    await pushTrackHistory(roomRow.id, {
      videoId: tl.videoId,
      trackName: tl.trackName ?? "",
      artistName: tl.artistName ?? "",
      image: tl.image ?? "",
    }).catch(console.error);

    pushRecentTrack(roomCode, {
      videoId: tl.videoId,
      source: tl.source ?? "youtube",
      trackName: tl.trackName ?? "",
      artistName: tl.artistName ?? "",
      image: tl.image ?? "",
      playedAt: serverNow,
    });

    const mode = await getPlaybackMode(roomCode);
    const queue = await getQueue(roomCode);
    const endedIndex = queue.findIndex((t) => t.videoId === tl.videoId || t.id === tl.videoId);
    const endedTrack = endedIndex >= 0 ? queue[endedIndex] : null;

    let nextTrack: QueueTrack | null = null;

    if (mode.repeatMode === "one" && endedTrack) {
      nextTrack = endedTrack;
    } else {
      const remaining = queue.filter((_, index) => index !== endedIndex);
      if (mode.shuffle) {
        const pool = remaining.length > 0 ? remaining : mode.repeatMode === "all" ? queue : [];
        nextTrack = pool.length > 0 ? pool[Math.floor(Math.random() * pool.length)] : null;
      } else {
        nextTrack = remaining[0] ?? (mode.repeatMode === "all" ? endedTrack ?? queue[0] ?? null : null);
      }
    }

    if (nextTrack && endedTrack && nextTrack !== endedTrack) {
      await moveQueueTrackToEnd(roomCode, endedTrack.id);
    }

    if (nextTrack?.videoId) {
      const nextDurationMs = nextTrack.duration_ms && nextTrack.duration_ms > 0
        ? nextTrack.duration_ms
        : UNKNOWN_TRACK_FALLBACK_MS;

      await setPlayback(roomCode, {
        videoId: nextTrack.videoId,
        source: nextTrack.source ?? "youtube",
        trackName: nextTrack.name ?? "",
        artistName: nextTrack.artists?.[0]?.name ?? "",
        image: nextTrack.image ?? "",
        isPlaying: true,
        currentTime: 0,
        startedAt: serverNow,
        pausedDurationMs: 0,
        durationMs: nextTrack.duration_ms ?? 0,
        updatedAt: serverNow,
      });

      scheduleTrackEnd(roomCode, nextDurationMs, nextTrack.videoId, serverNow);

      broadcast(roomCode, {
        type: "play",
        videoId: nextTrack.videoId,
        source: nextTrack.source ?? "youtube",
        seekTo: 0,
        serverTime: serverNow,
        anchorServerTime: serverNow,
        startedAt: serverNow,
        id: nextTrack.id || `room-${nextTrack.videoId}`,
        trackName: nextTrack.name ?? "",
        artistName: nextTrack.artists?.[0]?.name ?? "",
        image: nextTrack.image ?? "",
        duration_ms: nextTrack.duration_ms ?? 0,
        recentTracks: getRecentTracks(roomCode),
      });

      const refreshed = await getQueue(roomCode);
      preResolveTrack(roomCode, refreshed[1] ?? null);
    } else {
      const endPositionSec = tl.durationMs > 0
        ? tl.durationMs / 1000
        : currentPosition(tl, serverNow);

      await setPlayback(roomCode, {
        isPlaying: false,
        currentTime: endPositionSec,
        updatedAt: serverNow,
      });

      broadcast(roomCode, {
        type: "pause",
        serverTime: serverNow,
        anchorServerTime: serverNow,
        positionSec: endPositionSec,
      });
    }

    broadcast(roomCode, {
      type: "room:queue_update",
      queue: await getQueue(roomCode),
      recentTracks: getRecentTracks(roomCode),
    });
    scheduleQueueSync(roomRow.id, roomCode);
  } finally {
    roomsAdvancing.delete(roomCode);
  }
}

export type WSMessage =
  | { type: "clock_sync"; serverTime: number }
  | { type: "play"; videoId: string; source: string; seekTo: number; serverTime: number; anchorServerTime: number; startedAt: number; id?: string; trackName?: string; artistName?: string; image?: string; duration_ms?: number; recentTracks?: any[] }
  | { type: "pause"; serverTime: number; anchorServerTime: number; positionSec: number }
  | { type: "seek"; seekTo: number; serverTime: number; anchorServerTime: number };

function canControlPlayback(roomCode: string, hostId: string, userId: string, userRole?: string) {
  if (userRole === "admin") return true;
  const isHostActive = isHostInRoom(roomCode);
  return !isHostActive || hostId === userId;
}

const syncDebounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
const syncLocks = new Map<string, Promise<void>>();

async function syncQueueToDb(roomId: string, queue: QueueTrack[]) {
  while (syncLocks.has(roomId)) {
    try { await syncLocks.get(roomId); } catch { }
  }
  const promise = (async () => {
    try {
      const isUuid = (s: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(s);
      const values = queue.map((track, index) => ({
        id: isUuid(track.id) ? track.id : crypto.randomUUID(),
        roomId,
        videoId: track.videoId,
        source: track.source ?? "youtube",
        trackName: track.name,
        artistName: track.artists?.[0]?.name ?? "Unknown",
        image: track.image ?? "",
        durationMs: track.duration_ms ?? 0,
        position: index,
      }));

      await db.transaction(async (tx) => {
        await tx.delete(roomQueue).where(eq(roomQueue.roomId, roomId));
        if (values.length > 0) {
          await tx.insert(roomQueue).values(values);
        }
      });
    } catch (err) {
      console.error("Failed to sync queue to database:", err);
    } finally {
      syncLocks.delete(roomId);
    }
  })();
  syncLocks.set(roomId, promise);
  await promise;
}

function scheduleQueueSync(roomId: string, roomCode: string) {
  const existing = syncDebounceTimers.get(roomId);
  if (existing) clearTimeout(existing);
  syncDebounceTimers.set(roomId, setTimeout(async () => {
    syncDebounceTimers.delete(roomId);
    const q = await getQueue(roomCode);
    syncQueueToDb(roomId, q).catch(console.error);
  }, 10_000));
}

const MESSAGE_BURST = 30;
const MESSAGE_REFILL_PER_SEC = 15;
const messageBuckets = new Map<string, { tokens: number; updatedAt: number }>();

function allowMessage(socketId: string, cost: number): boolean {
  const now = Date.now();
  const bucket = messageBuckets.get(socketId) ?? { tokens: MESSAGE_BURST, updatedAt: now };
  const elapsedSec = Math.max(0, (now - bucket.updatedAt) / 1000);
  bucket.tokens = Math.min(MESSAGE_BURST, bucket.tokens + elapsedSec * MESSAGE_REFILL_PER_SEC);
  bucket.updatedAt = now;

  if (bucket.tokens < cost) {
    messageBuckets.set(socketId, bucket);
    return false;
  }

  bucket.tokens -= cost;
  messageBuckets.set(socketId, bucket);
  return true;
}

function messageCost(message: IncomingMessage): number {
  switch (message.type) {
    case "chat:send":
    case "queue:add":
      return 5;
    case "progress":
      return 1;
    default:
      return 2;
  }
}

export async function handleWS(ws: any, url: URL) {
  const ticket = url.searchParams.get("ticket");
  const roomCode = url.searchParams.get("room")?.toUpperCase();

  if (!ticket || !roomCode || !ROOM_CODE_PATTERN.test(roomCode)) {
    return rejectSocket(ws, "Unauthorized");
  }

  const claim = consumeWsTicket(ticket, roomCode);
  if (!claim) {
    return rejectSocket(ws, "Unauthorized");
  }

  const [user] = await db
    .select({
      id: users.id,
      name: users.name,
      email: users.email,
      image: users.image,
      role: users.role,
    })
    .from(users)
    .where(eq(users.id, claim.userId))
    .limit(1);

  if (!user) {
    return rejectSocket(ws, "Unauthorized");
  }

  const socketId = nanoid();
  const client: WSClient = {
    id: socketId,
    userId: user.id,
    name: user.name,
    avatar: user.image ?? undefined,
    roomCode,
    ws,
  };

  const [dbRoom] = await db
    .select()
    .from(rooms)
    .where(eq(rooms.code, roomCode))
    .limit(1);

  if (!dbRoom) {
    return rejectSocket(ws, "Room not found", 4004);
  }

  const room = getOrCreateRoom(roomCode, dbRoom.hostId);
  await addClient(client);
  console.log(`ws. ${(user.email ?? user.name ?? user.id).split("@")[0]} connected`);

  const queueFromDb = await db
    .select()
    .from(roomQueue)
    .where(eq(roomQueue.roomId, dbRoom.id))
    .orderBy(asc(roomQueue.position));

  const loadedQueue: QueueTrack[] = queueFromDb.map((item) => ({
    id: item.id,
    source: item.source ?? "youtube",
    videoId: item.videoId,
    name: item.trackName,
    artists: [{ name: item.artistName }],
    image: item.image,
    duration_ms: item.durationMs,
  }));

  const existingQueue = await getQueue(roomCode);
  if (existingQueue.length === 0 && loadedQueue.length > 0) {
    for (const t of loadedQueue) await addToQueue(roomCode, t);
  }

  const serverNow = Date.now();
  ws.send(JSON.stringify({
    type: "clock_sync",
    serverTime: serverNow,
  } satisfies Extract<WSMessage, { type: "clock_sync" }>));

  const tl = await getTimeline(roomCode);
  const [playback, playMode, members, recent, q] = await Promise.all([
    Promise.resolve(getPlayback(roomCode)),
    getPlaybackMode(roomCode),
    getRoomMembers(roomCode),
    getRecentTracks(roomCode),
    getQueue(roomCode),
  ]);

  const resolvedPlayback = await playback;
  if (resolvedPlayback && tl.videoId) {
    resolvedPlayback.anchorServerTime = tl.anchorServerTime;
  }

  ws.send(JSON.stringify({
    type: "room:joined",
    roomCode,
    isHost: room.hostId === user.id,
    isHostActive: isHostInRoom(roomCode),
    members,
    playback: resolvedPlayback,
    playbackMode: playMode,
    recentTracks: recent,
    queue: q,
  }));

  if (room.hostId === user.id) {
    broadcast(roomCode, {
      type: "host:active_changed",
      isHostActive: true,
    });
  }

  broadcast(roomCode, {
    type: "room:member_joined",
    members: await getRoomMembers(roomCode),
    user: { userId: user.id, name: user.name, avatar: user.image },
  }, socketId);

  return {
    async onMessage(event: any) {
      const parsed = parseIncomingMessage(event?.data);
      if (!parsed.ok) {
        sendError(ws, "invalid_message", parsed.error);
        return;
      }

      const msg = parsed.message;

      if (!allowMessage(socketId, messageCost(msg))) {
        sendError(ws, "rate_limited");
        return;
      }

      const serverNow = Date.now();

      try {
        switch (msg.type) {
          case "clock_sync_request": {
            ws.send(JSON.stringify({
              type: "clock_sync",
              serverTime: Date.now(),
            }));
            break;
          }
          case "chat:send": {
            const chatMsg: ChatMessage = {
              id: nanoid(),
              userId: user.id,
              name: user.name,
              avatar: user.image ?? undefined,
              text: msg.text.slice(0, 500),
              ts: serverNow,
            };
            broadcast(roomCode, { type: "chat:message", message: chatMsg });
            break;
          }
          case "playback:play": {
            if (!canControlPlayback(roomCode, room.hostId, user.id, user.role)) return;

            const currentTl = await getPlayback(roomCode);
            const isResume = currentTl?.videoId === msg.videoId && !currentTl?.isPlaying;

            const seekTo = isResume
              ? currentTl!.currentTime
              : clampTime(msg.currentTime);

            if (currentTl?.videoId && currentTl.videoId !== msg.videoId && currentTl.isPlaying) {
              pushTrackHistory(dbRoom.id, {
                videoId: currentTl.videoId,
                trackName: currentTl.trackName ?? "",
                artistName: currentTl.artistName ?? "",
                image: currentTl.image ?? "",
              }).catch(console.error);

              pushRecentTrack(roomCode, {
                videoId: currentTl.videoId,
                source: currentTl.source ?? "youtube",
                trackName: currentTl.trackName ?? "",
                artistName: currentTl.artistName ?? "",
                image: currentTl.image ?? "",
                playedAt: serverNow,
              });

              const oldTrack = (await getQueue(roomCode)).find(
                (t) => t.videoId === currentTl.videoId || t.id === currentTl.videoId,
              );
              if (oldTrack) await moveQueueTrackToEnd(roomCode, oldTrack.id);
            }

            const isNewTrack = !currentTl?.videoId || currentTl.videoId !== msg.videoId;
            const source = msg.source ?? (await getQueue(roomCode).then(q => q.find(t => t.videoId === msg.videoId)?.source).catch(() => null)) ?? "youtube";

            cancelTrackEnd(roomCode);

            const reportedDurationMs = msg.duration_ms && msg.duration_ms > 0
              ? msg.duration_ms
              : currentTl?.videoId === msg.videoId
                ? currentTl.durationMs
                : 0;
            const scheduleDurationMs = reportedDurationMs > 0 ? reportedDurationMs : UNKNOWN_TRACK_FALLBACK_MS;

            const setState: Partial<PlaybackState> & { updatedAt?: number } = {
              videoId: msg.videoId,
              source,
              trackName: msg.trackName ?? "",
              artistName: msg.artistName ?? "",
              image: msg.image ?? "",
              isPlaying: true,
              currentTime: seekTo,
              durationMs: reportedDurationMs,
              updatedAt: serverNow,
            };

            let effectiveStartedAt = serverNow;

            if (isNewTrack) {
              setState.startedAt = serverNow;
              setState.pausedDurationMs = 0;
            } else {
              const resumeSnapshot = createResumeSnapshot(
                {
                  videoId: currentTl!.videoId,
                  trackName: currentTl!.trackName ?? "",
                  artistName: currentTl!.artistName ?? "",
                  image: currentTl!.image ?? "",
                  isPlaying: false,
                  positionSec: currentTl!.currentTime,
                  anchorServerTime: currentTl!.anchorServerTime ?? currentTl!.updatedAt,
                  startedAt: currentTl!.startedAt,
                  pausedDurationMs: currentTl!.pausedDurationMs,
                  durationMs: currentTl!.durationMs,
                },
                serverNow,
              );
              setState.startedAt = resumeSnapshot.startedAt;
              setState.pausedDurationMs = resumeSnapshot.pausedDurationMs;
              effectiveStartedAt = resumeSnapshot.startedAt;
            }

            await setPlayback(roomCode, setState);

            if (isNewTrack) {
              await insertQueueTop(roomCode, {
                id: msg.id || `room-${msg.videoId}`,
                source,
                videoId: msg.videoId,
                name: msg.trackName ?? "",
                artists: msg.artistName ? [{ name: msg.artistName }] : [],
                image: msg.image ?? "",
                duration_ms: msg.duration_ms,
              });
            }

            const remainingMs = Math.max(1000, scheduleDurationMs - seekTo * 1000);
            scheduleTrackEnd(roomCode, remainingMs, msg.videoId, effectiveStartedAt);

            scheduleQueueSync(dbRoom.id, roomCode);

            broadcast(roomCode, { type: "room:queue_update", queue: await getQueue(roomCode) });

            broadcast(roomCode, {
              type: "play",
              videoId: msg.videoId,
              source,
              seekTo,
              serverTime: serverNow,
              anchorServerTime: serverNow,
              startedAt: effectiveStartedAt,
              id: msg.id || `room-${msg.videoId}`,
              trackName: msg.trackName ?? "",
              artistName: msg.artistName ?? "",
              image: msg.image ?? "",
              duration_ms: reportedDurationMs,
              recentTracks: getRecentTracks(roomCode),
            });

            getQueue(roomCode).then(q => {
              const nextTrack = q.length > 1 ? q[1] ?? q[0] : q[0];
              preResolveTrack(roomCode, nextTrack);
            }).catch(() => {});
            break;
          }
          case "playback:pause": {
            if (!canControlPlayback(roomCode, room.hostId, user.id, user.role)) return;

            cancelTrackEnd(roomCode);

            const currentTl = await getPlayback(roomCode);
            const pauseSnapshot = createPauseSnapshot(
              {
                videoId: currentTl?.videoId ?? null,
                trackName: currentTl?.trackName ?? "",
                artistName: currentTl?.artistName ?? "",
                image: currentTl?.image ?? "",
                isPlaying: currentTl?.isPlaying ?? false,
                positionSec: currentTl?.currentTime ?? 0,
                anchorServerTime: currentTl?.updatedAt ?? serverNow,
                startedAt: currentTl?.startedAt ?? 0,
                pausedDurationMs: currentTl?.pausedDurationMs ?? 0,
                durationMs: currentTl?.durationMs ?? 0,
              },
              serverNow,
            );

            await setPlayback(roomCode, {
              isPlaying: false,
              currentTime: pauseSnapshot.positionSec,
              updatedAt: pauseSnapshot.anchorServerTime,
            });

            broadcast(roomCode, {
              type: "pause",
              serverTime: serverNow,
              anchorServerTime: pauseSnapshot.anchorServerTime,
              positionSec: pauseSnapshot.positionSec,
            } satisfies Extract<WSMessage, { type: "pause" }>);
            break;
          }
          case "playback:seek": {
            if (!canControlPlayback(roomCode, room.hostId, user.id, user.role)) return;

            const seekTo = clampTime(msg.currentTime);

            await setPlayback(roomCode, {
              currentTime: seekTo,
              updatedAt: serverNow,
            });

            const timeline = await getTimeline(roomCode);
            if (timeline.isPlaying && timeline.videoId && timeline.durationMs > 0) {
              const remainingMs = timeline.durationMs - seekTo * 1000;
              if (remainingMs > 1000) {
                scheduleTrackEnd(roomCode, remainingMs, timeline.videoId, timeline.startedAt);
              }
            }

            broadcast(roomCode, {
              type: "seek",
              seekTo,
              serverTime: serverNow,
              anchorServerTime: serverNow,
            } satisfies Extract<WSMessage, { type: "seek" }>);
            break;
          }
          case "progress": {
            const tl = await getTimeline(roomCode);
            if (tl && tl.isPlaying && tl.videoId) {
              await setPlayback(roomCode, {
                currentTime: clampTime(msg.currentTime),
                updatedAt: serverNow,
              });
            }
            break;
          }
          case "playback:ended": {
            if (!canControlPlayback(roomCode, room.hostId, user.id, user.role)) return;

            await advanceFromTrackEnd(roomCode, {
              videoId: msg.videoId,
              startedAt: msg.startedAt,
              fromTimer: false,
            });
            break;
          }
          case "playback:mode": {
            if (!canControlPlayback(roomCode, room.hostId, user.id, user.role)) return;
            const mode = await getPlaybackMode(roomCode);
            const next = {
              ...mode,
              ...(typeof msg.shuffle === "boolean" ? { shuffle: msg.shuffle } : {}),
              ...(msg.repeatMode ? { repeatMode: msg.repeatMode } : {}),
            };
            await setPlayback(roomCode, {
              ...(next.shuffle !== undefined ? { shuffle: next.shuffle } : {}),
              ...(next.repeatMode ? { repeatMode: next.repeatMode } : {}),
            } as any);
            broadcast(roomCode, {
              type: "room:playback_mode",
              playbackMode: await getPlaybackMode(roomCode),
            });
            break;
          }
          case "playback:sync_request": {
            const pb = await getPlayback(roomCode);
            sendTo(socketId, roomCode, {
              type: "playback:sync",
              ...pb,
              playbackMode: await getPlaybackMode(roomCode),
              recentTracks: getRecentTracks(roomCode),
              queue: await getQueue(roomCode),
            });

            const tl = await getTimeline(roomCode);
            if (tl.isPlaying && tl.videoId && tl.durationMs > 0) {
              const remainingMs = tl.durationMs - currentPosition(tl, Date.now()) * 1000;
              if (remainingMs > 1000) {
                scheduleTrackEnd(roomCode, remainingMs, tl.videoId, tl.startedAt);
              }
            }
            break;
          }
          case "queue:add": {
            const track: QueueTrack = {
              id: msg.track.id,
              source: msg.track.source ?? "youtube",
              videoId: msg.track.videoId,
              name: msg.track.name ?? "",
              artists: msg.track.artists ?? [],
              image: msg.track.image ?? "",
              duration_ms: msg.track.duration_ms,
            };

            if (track.name.trim()) {
              const jio = await resolveJioSaavn(
                track.videoId,
                track.name,
                track.artists?.[0]?.name,
                track.duration_ms,
              ).catch(() => null);
              if (jio?.url) {
                track.source = "jiosaavn";
                track.videoId = jio.videoId;
              }
            }
            await addToQueue(roomCode, track);
            broadcast(roomCode, { type: "room:queue_update", queue: await getQueue(roomCode) });
            scheduleQueueSync(dbRoom.id, roomCode);
            break;
          }
          case "queue:remove": {
            if (!canControlPlayback(roomCode, room.hostId, user.id, user.role)) return;
            await removeFromQueue(roomCode, msg.trackId);
            broadcast(roomCode, { type: "room:queue_update", queue: await getQueue(roomCode) });
            scheduleQueueSync(dbRoom.id, roomCode);
            break;
          }
          case "queue:cycle_current": {
            if (!canControlPlayback(roomCode, room.hostId, user.id, user.role)) return;
            await moveQueueTrackToEnd(roomCode, msg.trackId);
            broadcast(roomCode, { type: "room:queue_update", queue: await getQueue(roomCode) });
            scheduleQueueSync(dbRoom.id, roomCode);
            break;
          }
          case "queue:clear": {
            if (!canControlPlayback(roomCode, room.hostId, user.id, user.role)) return;
            await clearQueue(roomCode);
            broadcast(roomCode, { type: "room:queue_update", queue: await getQueue(roomCode) });
            scheduleQueueSync(dbRoom.id, roomCode);
            break;
          }
        }
      } catch (err) {
        console.error(`[WS] failed to handle ${msg.type}:`, err);
        sendError(ws, "internal_error");
      }
    },

    async onClose() {
      try {
        messageBuckets.delete(socketId);
        const wasHost = room.hostId === user.id;
        removeClient(socketId, roomCode);
        const timer = syncDebounceTimers.get(dbRoom.id);
        if (timer) {
          clearTimeout(timer);
          syncDebounceTimers.delete(dbRoom.id);
          syncQueueToDb(dbRoom.id, await getQueue(roomCode)).catch(console.error);
        }
        broadcast(roomCode, {
          type: "room:member_left",
          members: await getRoomMembers(roomCode),
          userId: user.id,
        });
        if (wasHost) {
          broadcast(roomCode, {
            type: "host:active_changed",
            isHostActive: false,
          });
        }
        console.log(`ws. ${(user.email ?? user.name ?? user.id).split("@")[0]} disconnected`);
      } catch (err) {
        console.error("[WS] onClose error:", err);
      }
    },
  };
}
