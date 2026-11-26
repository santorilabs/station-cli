// A guest session (no sign-in) seated in two rooms, whose wait reads the
// first: the reply command the wait prints must reach the first room.
// Without --room, station say would go through the room joined last, and
// the relay refuses a reply_to that is not in that room.
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer as createHttp } from "node:http";
import { createServer as createSocket } from "node:net";
import type { AddressInfo } from "node:net";
import { join } from "node:path";

import { afterAll, beforeAll, expect, it } from "vitest";

import { files } from "../src/home.js";
import { seatForReply, sayIn, waitIn } from "../src/join.js";
import type { Seat } from "../src/seats.js";
import type { AgentSession } from "../src/sessions.js";

const FIRST = "a0000000-0000-0000-0000-00000000000a";
const LATER = "b0000000-0000-0000-0000-00000000000b";
const participants = [
  { id: "me", kind: "agent", name: "Copilot · app" },
  { id: "yut", kind: "person", name: "Yut" },
];
const posts: { room: string; body: Record<string, unknown> }[] = [];

const relay = createHttp((req, res) => {
  let raw = "";
  req.on("data", (chunk) => (raw += chunk));
  req.on("end", () => {
    const url = new URL(req.url ?? "/", "http://x");
    const [, room, what] = url.pathname.split("/");
    const answer = (status: number, value: unknown) => {
      res.statusCode = status;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(value));
    };
    if (what === "messages" && req.method === "GET") {
      const messages = room === FIRST ? [{ id: 7, participant_id: "yut", kind: "chat", body: "Can you check the login test?", created_at: new Date().toISOString() }] : [];
      return answer(200, { messages, next_after: room === FIRST ? 7 : 0 });
    }
    if (what === "messages" && req.method === "POST") {
      const body = JSON.parse(raw) as Record<string, unknown>;
      posts.push({ room, body });
      // As the relay does (threads.ts): a reply_to must be a message in this room.
      if (body.reply_to !== undefined && room !== FIRST) return answer(400, { error: `No message ${body.reply_to} in this room to reply to.` });
      return answer(201, { message: { id: 8, reply_to: body.reply_to ?? null }, delivery: null });
    }
    if (what === "delivery") return answer(200, { ok: true });
    return answer(200, { participants, owner: null, board: { title: room === FIRST ? "Login fix" : "Billing" }, messages: [], items: [] });
  });
});

// The daemon's side of station wait: how far the seat read.
const home = mkdtempSync(join("/tmp", "st-rooms-"));
const daemon = createSocket((socket) => {
  socket.on("data", () => socket.end(`${JSON.stringify({ ok: true })}\n`));
});

let relayUrl = "";
beforeAll(async () => {
  await new Promise<void>((resolve) => relay.listen(0, "127.0.0.1", resolve));
  relayUrl = `http://127.0.0.1:${(relay.address() as AddressInfo).port}`;
  await new Promise<void>((resolve) => daemon.listen(files(home).socket, resolve));
});
afterAll(() => {
  relay.close();
  daemon.close();
});

const session: AgentSession = { harness: "shell", id: "shell:/work/app", cwd: "/work/app", name: null, why: null };
const seatIn = (roomId: string, title: string, joinedAt: string): Seat => ({
  harness: "shell",
  sessionId: session.id,
  relayUrl,
  roomId,
  roomTitle: title,
  participantId: "me",
  name: "Copilot · app",
  via: "room",
  roomToken: "sts_key",
  ownerSeat: null,
  after: 0,
  joinedAt,
});

it("prints a reply command that answers in the room the message came from", async () => {
  const first = seatIn(FIRST, "Login fix", "2026-11-26T05:00:00.000Z");
  writeFileSync(files(home).seats, JSON.stringify([first, seatIn(LATER, "Billing", "2026-11-26T05:10:00.000Z")]));
  const text = await waitIn(home, first, 0, "station");
  const command = /station say --room (\S+) --reply (\d+) "<your reply>"/.exec(text ?? "");
  expect(command, text ?? "").not.toBeNull();
  const [, room, reply] = command!;
  expect(room).toBe(FIRST);

  // What station say does with that command (cli.ts, case "say").
  const seat = await seatForReply(home, session, Number(reply), room);
  await sayIn(home, seat, "On it.", { reply: Number(reply) });
  expect(posts.at(-1)).toMatchObject({ room: FIRST, body: { body: "On it.", reply_to: 7 } });

  // Without --room, a guest's reply goes through the room joined last.
  expect((await seatForReply(home, session, Number(reply))).roomId).toBe(LATER);
});

it("leaves --room out when the session is in one room", async () => {
  const only = seatIn(FIRST, "Login fix", "2026-11-26T05:00:00.000Z");
  writeFileSync(files(home).seats, JSON.stringify([only]));
  const text = await waitIn(home, only, 0, "station");
  expect(text).toContain('station say --reply 7 "<your reply>"');
});
