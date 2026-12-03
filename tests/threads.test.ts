import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { frame } from "../src/frame.js";
import { askLine, askable } from "../src/agents.js";
import { files, writeJson } from "../src/home.js";
import { joinedLines, readIn, readRunsIn, saidLines, sayIn } from "../src/join.js";
import type { Message, Participant } from "../src/relay.js";
import type { Seat } from "../src/seats.js";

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

describe("receipts from an unfollowed session", () => {
  afterEach(() => vi.unstubAllGlobals());
  it.each([false, true])("reports exactly what it showed (numbered read: %s)", async (numbered) => {
    const home = mkdtempSync(join(tmpdir(), "station-read-"));
    writeJson(files(home).credentials, { relayUrl: seat.relayUrl, token: "cli-token" });
    const direct = { ...seat, participantId: "", left: true, sessionHeaders: { "X-Station-Session": seat.sessionId } };
    const posted: unknown[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      const path = new URL(url).pathname;
      if (path.endsWith("/messages")) return Response.json({ messages: [message(12, "albert", "Read this", { to: ["me"] }), message(13, "albert", "And this")], next_after: 13 });
      if (path.endsWith("/delivery")) {
        expect(new Headers(init.headers).get("x-station-session")).toBe("s1");
        expect(new Headers(init.headers).get("x-participant")).toBeNull();
        posted.push(JSON.parse(String(init.body)));
        return Response.json({});
      }
      return Response.json({ you: "me", owner: "albert", board: { title: seat.roomTitle }, participants: people });
    });
    if (numbered) await readRunsIn(home, direct, [{ from: 12, to: 12 }], "station");
    else await readIn(home, direct, 0, "station");
    expect(posted).toEqual([{ through: 0, state: "delivered", messages: numbered ? [12] : [12, 13] }]);
  });

  it.each([false, true])("uses the room's title and authors with no saved seat (numbered read: %s)", async (numbered) => {
    const home = mkdtempSync(join(tmpdir(), "station-read-"));
    writeJson(files(home).credentials, { relayUrl: seat.relayUrl, token: "cli-token" });
    const direct = { ...seat, participantId: "", ownerSeat: null, roomTitle: null, left: true, sessionHeaders: { "X-Station-Session": seat.sessionId } };
    const participants = people.map((person) => person.id === "codex" ? { ...person, for: { participant_id: "albert", you: true, name: "Albert" } } : person);
    const messages = [message(12, "albert", "From my person"), message(13, "me", "From this session"), message(14, "codex", "From the other agent")];
    vi.stubGlobal("fetch", async (url: string) => {
      const path = new URL(url).pathname;
      if (path.endsWith("/messages")) return Response.json({ messages, next_after: 14 });
      if (path.endsWith("/delivery")) return Response.json({});
      return Response.json({ you: "me", owner: "albert", board: { title: seat.roomTitle }, participants });
    });
    const output = numbered
      ? await readRunsIn(home, direct, [{ from: 12, to: 14 }], "station")
      : await readIn(home, direct, 0, "station");
    expect(output).toContain("[Station · Login fix]");
    expect(output).toContain("Albert (the person you work for)");
    expect(output).toContain("Claude Code · login (you)");
    expect(output).toContain("Codex (an agent of the person you work for)");
    expect(output).not.toMatch(/^\| /m);
    if (numbered) expect(output).toContain(`station say --room ${seat.roomId} --reply 14`);
  });
});

describe("a message in a thread, as the session reads it", () => {
  it("names the thread and whom it is to, and says how to reply in it", () => {
    const text = frame(seat, [message(12, "albert", "Fix the login bug", { to: ["me"] })], people);
    expect(text).toContain("Albert (the person you work for)");
    expect(text).toContain("[thread 12, to you]: Fix the login bug");
    expect(text).toContain('station say --reply 12 "<your reply>"');
  });

  it("marks a message in the main chat with its own thread, so the answer goes under it", () => {
    const text = frame(seat, [message(3, "albert", "Morning")], people);
    expect(text).toContain("Albert (the person you work for)");
    expect(text).toContain("[thread 3]: Morning");
    expect(text).toContain("[thread N]");
    expect(text).toContain('station say --reply 3 "<your reply>"');
    expect(text).toContain('station say "<your message>"');
  });

  it.each([
    ["former seat first", ["former", "other", "me"]],
    ["current seat first", ["me", "other", "former"]],
  ] as const)("prints the reader once with a departed seat and a same-named peer (%s)", (_order, to) => {
    const reader: Participant = { id: "me", kind: "agent", agent_id: "agent-a", name: "Claude Code", status: null };
    const former = { ...reader, id: "former", left_at: "2026-12-01T00:00:00Z" };
    const peer = { ...reader, id: "other", agent_id: "agent-b" };
    const reply = message(13, "albert", "Ready?", { reply_to: 12, to: [...to] });

    const text = frame(seat, [reply], [people[0], former, reader, peer]);
    expect(text).toContain("[thread 12, to you and Claude Code]: Ready?");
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

  it("sends names as they were given: the relay reads them, so a name means the same on every path", async () => {
    expect(await sent(["Claude Code", "codex"])).toEqual({ body: "Done.", reply_to: 12, to: ["Claude Code", "codex"], client_id: expect.any(String) });
  });

  it("says the relay's refusal of a name that fits nobody, word for word", async () => {
    const refusal = "Nobody you can reach is called Grok. You can reach: Albert, Claude Code, Codex.";
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ error: refusal }), { status: 400, headers: { "Content-Type": "application/json" } }));
    const home = mkdtempSync(join(tmpdir(), "station-say-"));
    await expect(sayIn(home, { ...seat, via: "room", roomToken: "key" }, "Hi.", { to: ["Grok"] })).rejects.toThrow(refusal);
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
    expect(askable(mine, "a-claude")).toEqual(["Codex <@a-codex>"]);
    expect(askable(mine, null)).toEqual(["Claude Code <@a-claude>", "Codex <@a-codex>"]);
    expect(askable(null, null)).toEqual([]);
  });

  it("come with their <@id> and how to tag one with it", () => {
    const codex = askLine(["Codex <@a-codex>"], "station");
    expect(codex).toContain("Codex <@a-codex>");
    expect(codex).toContain('put its <@id> in your message: station say "<@id> <what>"');
    expect(codex).not.toContain("--to");
    expect(askLine([], "station")).toBeNull();
  });

  it("are said by the join, right after who is here", () => {
    const room = { participants: people, messages: [], items: [], board: { title: "Haiku" } };
    const lines = joinedLines("station", { seat, room: room as never }, null, { ask: askLine(["Codex"], "station") });
    // Each other seat as --to takes it; an agent's with whose it is.
    expect(lines[1]).toMatch(/^People here:/);
    for (const entry of ["Albert", "Claude Code · login", "Codex"]) expect(lines[1]).toContain(entry);
    const others = [...people, { id: "c9", kind: "agent" as const, name: "Claude Code · cadmate", status: null, for: { participant_id: null, name: "Albert Sheu", you: false } }, { id: "c8", kind: "agent" as const, name: "Codex · mine", status: null, for: { participant_id: "albert", name: "Albert", you: true } }];
    const withOthers = joinedLines("station", { seat, room: { ...room, participants: others } as never })[1];
    expect(withOthers).toMatch(/^People here:/);
    for (const entry of ["Albert", "Claude Code · login", "Codex", "Claude Code · cadmate (Albert's)", "Codex · mine (your person's)"]) {
      expect(withOthers).toContain(entry);
    }
    expect(lines[2]).toContain("seated here or not: Codex.");
    expect(joinedLines("station", { seat, room: room as never }).join("\n")).not.toContain("seated here or not");
  });

});

// What a post reached is the relay's to say, in one line that is the same
// over HTTP and in the tools (the relay's tags.ts). station say prints it.
describe("station say prints the relay's line about whom it reached", () => {
  it.each([
    "Codex has not read it yet.",
    "This woke no agent. To wake one, put its name in to: Codex.",
    "@Claude fits 2 agents: Claude Code (your person's), Claude Code · cadmate (Albert's). It woke none of them: put one in to.",
  ])("%s", (delivery) => {
    expect(saidLines(seat, { thread: null, message: 34, delivery })).toEqual(["Said in Login fix as message 34.", delivery]);
  });

  it("says only where it went when the relay has nothing to add", () => {
    const lines = saidLines(seat, { thread: 12, message: 33, delivery: null });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("thread 12");
    expect(lines[0]).toContain("Login fix");
    expect(lines[0]).toContain("message 33");
  });
});
