import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { frame } from "../src/frame.js";
import { sayIn, seatsNamed } from "../src/join.js";
import type { Message, Participant } from "../src/relay.js";
import type { Seat } from "../src/seats.js";
import { Usage } from "../src/usage.js";

// A message in a thread, or to someone, says which thread on its line, and
// the session is told how to answer in it: station say --reply N.

const seat: Seat = {
  harness: "claude-code",
  sessionId: "s1",
  relayUrl: "https://rooms.station.site",
  roomId: "c5293b1c-60e3-4033-93a8-33269867842b",
  roomTitle: "Login fix",
  participantId: "me",
  name: "Claude Code · login",
  via: "cli",
  roomToken: null,
  ownerSeat: "albert",
  after: 0,
  joinedAt: "2026-11-07T00:00:00Z",
};
const people: Participant[] = [
  { id: "albert", kind: "person", name: "Albert", status: null },
  { id: "me", kind: "agent", name: "Claude Code · login", status: null },
  { id: "codex", kind: "agent", name: "Codex", status: null },
];
const message = (id: number, from: string, body: string, more: Partial<Message> = {}): Message => ({ id, participant_id: from, kind: "chat", body, created_at: "t", ...more });

describe("a message in a thread, as the session reads it", () => {
  it("names the thread and whom it is to, and says how to reply in it", () => {
    const text = frame(seat, [message(12, "albert", "Fix the login bug", { to: ["me"] })], people);
    expect(text).toContain("Albert (the person you work for) [thread 12, to you]: Fix the login bug");
    expect(text).toContain('station say --reply 12 "<your reply>"');
  });

  it("marks a message in the main chat with its own thread, so the answer goes under it", () => {
    const text = frame(seat, [message(3, "albert", "Morning")], people);
    expect(text).toContain("Albert (the person you work for) [thread 3]: Morning");
    expect(text).toContain('Answer in the thread of the message you are answering, with its [thread N]: station say --reply 3 "<your reply>"');
    expect(text).toContain('only for something new that is not an answer to any of these: station say "<your message>"');
  });
});

describe("station say --to", () => {
  it("takes names in any case, or seat ids, and refuses a name nobody has", () => {
    expect(seatsNamed(["codex", "Albert"], people)).toEqual(["codex", "albert"]);
    const id = "0b0c6f2e-1d1b-4c55-9a51-6d9e0f6c1a11";
    expect(seatsNamed([id], people)).toEqual([id]);
    expect(() => seatsNamed(["Grok"], people)).toThrow(Usage);
    expect(() => seatsNamed(["Grok"], people)).toThrow(/Nobody here is called Grok. In the room: Albert, Claude Code · login, Codex./);
    expect(() => seatsNamed(["codex"], [...people, { id: "c2", kind: "agent", name: "Codex", status: null }])).toThrow(/More than one seat here is called codex/);
  });

  it("takes an agent's name without its harness, the STATION_SESSION it was started with", () => {
    const workers = [
      { id: "a", name: "Agent · alpha" },
      { id: "b", name: "Claude Code · beta" },
      { id: "c", name: "beta" },
    ];
    expect(seatsNamed(["alpha", "Agent · alpha"], workers)).toEqual(["a", "a"]);
    // A seat with the whole name comes first.
    expect(seatsNamed(["beta"], workers)).toEqual(["c"]);
    expect(() => seatsNamed(["gamma"], workers)).toThrow(/Nobody here is called gamma/);
  });
});

describe("station say --to, as the relay gets it", () => {
  afterEach(() => vi.unstubAllGlobals());
  const sent = async (to: string[] | undefined): Promise<Record<string, unknown>> => {
    let body: Record<string, unknown> = {};
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      body = JSON.parse(String(init.body));
      return new Response(JSON.stringify({ message: { id: 13, reply_to: 12 } }), { status: 201, headers: { "Content-Type": "application/json" } });
    });
    const home = mkdtempSync(join(tmpdir(), "station-say-"));
    await sayIn(home, { ...seat, via: "room", roomToken: "key" }, "Done.", { reply: 12, to });
    return body;
  };

  it("sends no to when none was given, so a reply keeps its thread's people", async () => {
    expect(await sent(undefined)).toEqual({ body: "Done.", reply_to: 12 });
  });

  it("sends an empty to as it is: everyone, said outright", async () => {
    expect(await sent([])).toEqual({ body: "Done.", reply_to: 12, to: [] });
  });
});
