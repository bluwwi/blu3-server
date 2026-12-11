import { describe, expect, test } from "bun:test";
import { consumeWsTicket, issueWsTicket } from "../src/lib/tickets";

describe("websocket tickets", () => {
  test("a ticket is single use", () => {
    const { ticket } = issueWsTicket("user-1", "ABCD");
    expect(consumeWsTicket(ticket, "ABCD")).toEqual({ userId: "user-1" });
    expect(consumeWsTicket(ticket, "ABCD")).toBeNull();
  });

  test("a ticket is bound to its room", () => {
    const { ticket } = issueWsTicket("user-2", "ROOM1");
    expect(consumeWsTicket(ticket, "OTHER")).toBeNull();
    expect(consumeWsTicket(ticket, "ROOM1")).toBeNull();
  });

  test("unknown tickets never authenticate", () => {
    expect(consumeWsTicket("not-a-ticket", "ABCD")).toBeNull();
  });
});
