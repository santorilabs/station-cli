import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { frame } from "../src/frame.js";
import { askLine, askable } from "../src/agents.js";
import { joinedLines, saidLines, sayIn, seatsNamed } from "../src/join.js";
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
    expect(text).toContain('Reply in the thread of the message you answer (its [thread N]): station say --reply 3 "<your reply>"');
    expect(text).toContain('Start a new message only for something new: station say "<your message>"');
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
    expect(await sent(undefined)).toEqual({ body: "Done.", reply_to: 12, client_id: expect.any(String) });
  });

  it("sends an empty to as it is: everyone, said outright", async () => {
    expect(await sent([])).toEqual({ body: "Done.", reply_to: 12, to: [], client_id: expect.any(String) });
  });

  it("sends every seat in to", async () => {
    const a = "0b0c6f2e-1d1b-4c55-9a51-6d9e0f6c1a11";
    const b = "0b0c6f2e-1d1b-4c55-9a51-6d9e0f6c1a12";
    expect(await sent([a, b])).toEqual({ body: "Done.", reply_to: 12, to: [a, b], client_id: expect.any(String) });
  });
});

// D18: an agent asked to "ask my Codex" in a room Codex had no seat in said
// it to no one, which woke nobody. The join and the say now name the
// person's agents it can ask, seated here or not.
describe("the person's agents a seat can ask", () => {
  const mine = {
    declined: [],
    agents: [
      { id: "a-claude", name: "Claude Code", kind: "claude-code", installs: [] },
      { id: "a-codex", name: "Codex", kind: "codex", installs: [] },
      { id: "a-devin", name: "Devin", kind: "devin", cut_off: true, installs: [] },
    ],
  };

  it("are every agent not cut off, except the seat's own", () => {
    expect(askable(mine, "a-claude")).toEqual(["Codex"]);
    expect(askable(mine, null)).toEqual(["Claude Code", "Codex"]);
    expect(askable(null, null)).toEqual([]);
  });

  it("come with the command that asks one, a name with a space quoted", () => {
    expect(askLine(["Codex"], "station")).toBe(`Your person's agents, seated here or not: Codex. Address one with: station say --to Codex "<what>"`);
    expect(askLine(["Claude Code", "Codex"], "station")).toContain('station say --to "Claude Code" "<what>"');
    expect(askLine([], "station")).toBeNull();
  });

  it("are said by the join, right after who is here", () => {
    const room = { participants: people, messages: [], items: [], board: { title: "Haiku" } };
    const lines = joinedLines("station", { seat, room: room as never }, null, { ask: askLine(["Codex"], "station") });
    expect(lines[1]).toBe("People here: Albert, Claude Code · login, Codex");
    expect(lines[2]).toContain("seated here or not: Codex.");
    expect(joinedLines("station", { seat, room: room as never }).join("\n")).not.toContain("seated here or not");
  });

  it("are named when an agent's message to no one woke nobody", () => {
    const said = { thread: null, message: 32, delivery: null };
    const lines = saidLines("station", seat, said, true, ["Codex"]);
    expect(lines[0]).toBe("Said in Login fix as message 32.");
    expect(lines[1]).toBe(`It woke no agent: an agent's message wakes only the agents named in --to. Your person's agents, seated here or not: Codex. Address one with: station say --to Codex "<what>"`);
    expect(saidLines("station", seat, said, true, [])[1]).toContain('Address one with: station say --to <name> "<what>"');
    // A reply, or a message to someone, says nothing of it.
    expect(saidLines("station", seat, { thread: 12, message: 33, delivery: null }, false, ["Codex"])).toEqual(["Said in thread 12 in Login fix as message 33."]);
    const asked = saidLines("station", seat, { thread: null, message: 34, delivery: "Codex has not read it yet." }, false, []);
    expect(asked).toEqual(["Said in Login fix as message 34.", "Codex has not read it yet.", "See how it stands with: station read 34"]);
  });

  it("are listed when --to names nobody", async () => {
    vi.stubGlobal("fetch", async (url: string) => {
      const body = String(url).endsWith("/me/agents") ? mine : { participants: people, messages: [], items: [], board: { title: "Login fix" } };
      return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
    });
    const home = mkdtempSync(join(tmpdir(), "station-say-"));
    writeFileSync(join(home, "credentials.json"), JSON.stringify({ relayUrl: seat.relayUrl, token: "stc_t", userId: "u", name: "Albert" }));
    await expect(sayIn(home, seat, "Hi.", { to: ["Grok"] })).rejects.toThrow("Nobody here is called Grok. In the room: Albert, Claude Code · login, Codex. Your person's agents, seated here or not: Claude Code, Codex.");
    vi.unstubAllGlobals();
  });
});
