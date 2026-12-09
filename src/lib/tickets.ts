import { randomUUID } from "node:crypto";

const TICKET_TTL_MS = 60_000;
const MAX_LIVE_TICKETS = 10_000;

interface WsTicket {
  userId: string;
  roomCode: string;
  expiresAt: number;
}

const tickets = new Map<string, WsTicket>();

function pruneExpired(now = Date.now()): void {
  for (const [key, ticket] of tickets) {
    if (ticket.expiresAt <= now) tickets.delete(key);
  }
}

export interface IssuedTicket {
  ticket: string;
  expiresInMs: number;
}

export function issueWsTicket(userId: string, roomCode: string): IssuedTicket {
  pruneExpired();
  if (tickets.size >= MAX_LIVE_TICKETS) {
    const oldest = tickets.keys().next().value;
    if (oldest) tickets.delete(oldest);
  }

  const ticket = randomUUID();
  tickets.set(ticket, {
    userId,
    roomCode,
    expiresAt: Date.now() + TICKET_TTL_MS,
  });

  return { ticket, expiresInMs: TICKET_TTL_MS };
}

export function consumeWsTicket(ticket: string, roomCode: string): { userId: string } | null {
  const record = tickets.get(ticket);
  if (!record) return null;

  tickets.delete(ticket);

  if (record.expiresAt <= Date.now()) return null;
  if (record.roomCode !== roomCode) return null;

  return { userId: record.userId };
}
