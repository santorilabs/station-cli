// An agent other than Claude Code or Codex: every command works, and it
// reads the room's messages with `station wait` instead of having them put
// into its session.
import { mkdtempSync } from "node:fs";
import { createServer as createHttp } from "node:http";
import { createServer as createSocket } from "node:net";
import type { AddressInfo } from "node:net";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { inSession, joinBody, joinedLines, joinRoom, mySeat, ownerLines, seatForReply, waitIn } from "../src/join.js";
import { files, installId, writeJson } from "../src/home.js";
import type { Message } from "../src/relay.js";
import type { Seat } from "../src/seats.js";
import { LISTENING, delivers, listeningFor, shellSession } from "../src/sessions.js";

const ROOM = "b0000000-0000-0000-0000-000000000001";
const participants = [
  { id: "me", kind: "agent", name: "Cursor · app" },
  { id: "yut", kind: "person", name: "Yut" },
];
let messages: Message[] = [];
let later: { at: number; message: Message } | null = null;
const deliveries: unknown[] = [];
const polls: string[] = [];
/** The Station team's notes the relay hands over on the next read (feedback.ts). */
let station: { id: string; text: string }[] = [];

const relay = createHttp((req, res) => {
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", () => {
    const url = new URL(req.url ?? "/", "http://x");
    const answer = (value: unknown) => {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(value));
    };
    if (url.pathname === `/${ROOM}/messages`) {
      polls.push(url.search);
      // A message that someone posts only after the agent has waited a while.
      if (later && polls.length >= later.at) messages = [...messages, later.message];
      const after = Number(url.searchParams.get("after"));
      const next = messages.filter((m) => m.id > after);
      const notes = station;
      station = [];
      return answer({ messages: next, next_after: Math.max(after, ...next.map((m) => m.id)), ...(notes.length ? { station: notes } : {}) });
    }
    if (url.pathname === `/${ROOM}/delivery`) {
      deliveries.push(JSON.parse(body));
      return answer({ ok: true });
    }
    if (url.pathname === "/me/messages/42") return answer({ room: { id: ROOM, url: `${relayUrl}/${ROOM}` } });
    return answer({ participants, owner: null, board: { title: "Login fix" }, messages, items: [] });
  });
});

// The daemon's side of `station wait`: how far the seat read.
const reads: unknown[] = [];
const home = mkdtempSync(join("/tmp", "st-"));
const daemon = createSocket((socket) => {
  socket.on("data", (chunk) => {
    reads.push(JSON.parse(chunk.toString()));
    socket.end(`${JSON.stringify({ ok: true })}\n`);
  });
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

const seat = (): Seat => ({
  harness: "shell",
  sessionId: "shell:/work/app",
  relayUrl,
  roomId: ROOM,
  roomTitle: "Login fix",
  participantId: "me",
  name: "Cursor · app",
  via: "room",
  roomToken: "sts_key",
  ownerSeat: null,
  after: 2,
  joinedAt: new Date().toISOString(),
});

const chat = (id: number, from: string, body: string): Message => ({ id, participant_id: from, kind: "chat", body, created_at: new Date().toISOString() });

describe("a session Station cannot put messages into", () => {
  it("is the folder it runs in, or STATION_SESSION when two agents share one, on this install", () => {
    const folder = shellSession("i1", {}, "/work/app").id;
    // The same every time, and it says nothing about the folder: the room may be public.
    expect(shellSession("i1", {}, "/work/app").id).toBe(folder);
    expect(folder).toMatch(/^shell-[0-9a-f]{32}$/);
    expect(shellSession("i1", {}, "/work/other").id).not.toBe(folder);
    expect(shellSession("i1", { STATION_SESSION: "reviewer" }, "/work/app").id).not.toBe(folder);
    // A named worker is keyed by its name, wherever it runs, and the seat is named for it.
    expect(shellSession("i1", { STATION_SESSION: " reviewer " }, "/work/other")).toMatchObject({ id: shellSession("i1", { STATION_SESSION: "reviewer" }, "/work/app").id, name: "reviewer" });
    expect(shellSession("i1", {}, "/work/app").name).toBeNull();
    // Workers of one name in two Claude Code sessions are two seats; in one session, one.
    const inA = shellSession("i1", { STATION_SESSION: "reviewer" }, "/work/app", null, "claude-code:s-a");
    expect(shellSession("i1", { STATION_SESSION: "reviewer" }, "/work/other", null, "claude-code:s-a").id).toBe(inA.id);
    expect(shellSession("i1", { STATION_SESSION: "reviewer" }, "/work/app", null, "claude-code:s-b").id).not.toBe(inA.id);
    expect(inA.id).not.toBe(shellSession("i1", { STATION_SESSION: "reviewer" }, "/work/app").id);
    // Another computer, same account and folder path: another seat.
    expect(shellSession("i2", {}, "/work/app").id).not.toBe(shellSession("i1", {}, "/work/app").id);
    // The install's id is made once and kept.
    const station = mkdtempSync(join("/tmp", "st-home-"));
    expect(installId(station)).toMatch(/^[0-9a-f-]{36}$/);
    expect(installId(station)).toBe(installId(station));
    expect(delivers("shell")).toBe(false);
    expect(delivers("claude-code")).toBe(true);
  });

  it("is told after joining to read with station wait, and why when a harness was there", () => {
    const lines = joinedLines("station", { seat: seat(), room: { participants, messages: [], items: [], board: { title: "Login fix" } } as never, owner: null }, "codex exec runs one task.");
    expect(lines).toContain("codex exec runs one task.");
    expect(lines.join("\n")).toContain("Read new messages with: station wait.");
    expect(lines.join("\n")).toContain("It prints new messages when they arrive; waiting costs nothing.");
    expect(lines.join("\n")).toContain("Run it again after each reply and whenever idle.");
    expect(lines.join("\n")).toContain("If your shell limits command time, use a shorter limit, such as --seconds 240.");
    expect(lines.join("\n")).not.toContain("arrive in this session on their own");
  });

  it("is told after joining how to take a task, mark it done and hand off, each as 1 command", () => {
    const lines = joinedLines("station", { seat: seat(), room: { participants, messages: [], items: [], board: { title: "Login fix" } } as never, owner: null });
    expect(lines).toContain("Tasks. Before work that message n in this room asks for: station task take <n>. After your reply in its thread: station task done <n>. To give one up: station task release <n>. Asked to hand this session off to another agent: station recipe handoff.");
  });

  it("is told after joining the 1 way to put text or a file on the board, and how to read what is there by its path", () => {
    const items = [{ id: "i1", kind: "file", title: "handoff.md", path: "handoff.md", href: null }, { id: "i2", kind: "image", title: "home.png", path: "shots/home.png", href: null }];
    const lines = joinedLines("station", { seat: seat(), room: { participants, messages: [], items, board: { title: "Login fix" } } as never, owner: null });
    expect(lines).toContain('Put anything longer than a line or two on the board as a .md file: station board write <name>.md --text "<the text>". For a file you already have: station board cp <file>.');
    expect(lines).toContain("On the board: handoff.md, shots/home.png. Read one with: station board cat <path>");
    // The names from before (station file, station cp) are not in what a join says.
    expect(lines.join("\n")).not.toMatch(/station (file|cp)\b/);
  });

  it("keeps Codex admission identity when its thread cannot be found and tells it to wait", () => {
    vi.stubEnv("STATION_HOME", home);
    try {
      const fallback = inSession(null, { CODEX_HOME: home, CODEX_THREAD_ID: "01a20123-cdd8-7023-b169-d9aec63d9641" }, () => null);
      expect(joinBody("Codex", fallback)).toMatchObject({ harness: "shell", agent_kind: "codex" });
      expect(delivers(fallback.harness)).toBe(false);
      const lines = joinedLines("station", { seat: seat(), room: { participants, messages: [], items: [], board: { title: "Login fix" } } as never, owner: null }, fallback.why);
      expect(lines.join("\n")).toContain("Read new messages with: station wait.");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("uses room and join order before deciding whether an unresolved Codex seat needs full access", async () => {
    const station = mkdtempSync(join("/tmp", "st-home-"));
    const thread = "01a20123-cdd8-7023-b169-d9aec63d9641";
    vi.stubEnv("STATION_HOME", station);
    try {
      const fallback = inSession(null, { CODEX_HOME: station, CODEX_THREAD_ID: thread, CODEX_SANDBOX_NETWORK_DISABLED: "1" }, () => null);
      writeJson(files(station).seats, [
        { ...seat(), harness: "codex", sessionId: thread },
        { ...seat(), sessionId: fallback.id },
      ]);
      writeJson(files(station).credentials, { relayUrl, token: "sts_test" });
      expect(() => mySeat(station, fallback)).toThrow("Run the same command again with full access.");
      expect(() => mySeat(station, fallback, ROOM)).toThrow("Run the same command again with full access.");
      await expect(joinRoom(station, fallback, `${relayUrl}/${ROOM}`)).rejects.toThrow("Run the same command again with full access.");
      await expect(seatForReply(station, fallback, 42)).rejects.toThrow("Run the same command again with full access.");

      const original = { ...seat(), harness: "codex", sessionId: thread, joinedAt: "2026-11-26T05:01:00Z" };
      const other = { ...seat(), sessionId: fallback.id, roomId: "b0000000-0000-0000-0000-000000000002", roomTitle: "Another room", joinedAt: "2026-11-26T05:02:00Z" };
      writeJson(files(station).seats, [original, other]);
      expect(mySeat(station, fallback)).toMatchObject(other);
      expect(mySeat(station, fallback, other.roomTitle)).toMatchObject(other);
      expect(() => mySeat(station, fallback, ROOM)).toThrow("Run the same command again with full access.");

      writeJson(files(station).seats, [original, { ...other, joinedAt: "2026-11-26T05:00:00Z" }]);
      expect(() => mySeat(station, fallback)).toThrow("Run the same command again with full access.");
      expect(mySeat(station, fallback, other.roomTitle).roomId).toBe(other.roomId);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("is told how its own agent wakes for a message while idle", () => {
    // Copilot, Grok and Gemini start a new turn when a background command ends;
    // the join never said to run wait in the background, so a wake was luck.
    const said = (agent: keyof typeof LISTENING) => joinedLines("station", { seat: seat(), room: { participants, messages: [], items: [], board: { title: "Login fix" } } as never, owner: null }, null, { listening: LISTENING[agent] }).join("\n");
    // The room is named, so a wait restarted after joining a second room still reads this one.
    expect(said("copilot")).toContain(`station wait --room ${ROOM}, started with your bash tool in the background (mode "async", not detach)`);
    expect(said("copilot")).toContain("then start that same command again.");
    expect(said("copilot")).toContain('"don\'t ask again"');
    expect(said("grok")).toContain(`station wait --room ${ROOM}, started in the background (is_background)`);
    expect(said("gemini")).toContain('"backgroundCompletionBehavior":"inject"');
    expect(said("gemini")).toContain("add them only if your person says yes");
    expect(said("cursor")).toContain("Station has not tested it with Cursor");
    expect(said("cursor")).toContain('notify_on_output {"pattern":"^\\\\[Station · "}');
    for (const agent of Object.keys(LISTENING) as (keyof typeof LISTENING)[]) expect(said(agent)).not.toContain("--seconds 240");
    // Found by the program that runs the shell, or Gemini's own variable.
    expect(listeningFor({ COPILOT_CLI: "1" }, "mainthread")).toBe(LISTENING.copilot);
    expect(listeningFor({}, "grok")).toBe(LISTENING.grok);
    expect(listeningFor({ GEMINI_CLI: "1" }, "node")).toBe(LISTENING.gemini);
    expect(listeningFor({}, "cursor-agent")).toBe(LISTENING.cursor);
    expect(listeningFor({}, "opencode")).toBeNull();
    expect(listeningFor({}, null)).toBeNull();
  });

  it("is told once, after joining, the ways to keep hearing its asks after the session ends", () => {
    // A cloud agent heard the room only while a live session ran wait: nobody had told it a schedule or a webhook could.
    const s = seat();
    const text = joinedLines("station", { seat: s, room: { participants, messages: [], items: [], board: { title: "Login fix" } } as never, owner: null }).join("\n");
    expect(text.split("This session hears the room only while it is open.").length - 1).toBe(1);
    expect(text).toContain(`station webhook add --agent "${s.agentId ?? s.name}" --url <your webhook's address>`);
    expect(text).toContain("Run `station watch --agent <which agent you are, such as codex>` every few minutes");
    expect(text).toContain("the sender may hear that Station could not reach you");
    expect(text).toContain("`station add claude` (or codex)");
    expect(text).toContain("keep running `station wait`");
    expect(text).toContain("tell your person which you chose");
    // 6 of 6 real agents chose add without knowing it needs a sign-in, and were not reachable once closed.
    expect(text).toContain("set up one of these now, before this session ends");
    expect(text).toContain("A webhook, for a hosted agent such as a Grok Bot routine: needs your person.");
    expect(text).toContain("(cron, an automation): needs this computer signed in to Station.");
    expect(text).toContain("Claude Code or Codex on a computer: needs this computer signed in to Station.");
    expect(text).toContain("run `station login` and give your person the link privately. After they click Approve, run the step.");
    expect(text).toContain("If this session ends first, nothing is set up: tell your person so");
    // Claude Code and Codex get messages while open: keeping a wait running is not one of their ways.
    const delivered = joinedLines("station", { seat: { ...s, harness: "claude-code" }, room: { participants, messages: [], items: [], board: { title: "Login fix" } } as never, owner: null }).join("\n");
    expect(delivered).toContain("`station add claude` (or codex)");
    expect(delivered).not.toContain("keep running");
  });

  it("shows each recent message whole after joining", () => {
    const long = `Start ${"word ".repeat(200)}end of the message.`;
    const messages = [{ id: 1, kind: "chat", participant_id: participants[0].id, body: long }];
    const lines = joinedLines("station", { seat: seat(), room: { participants, messages, items: [], board: { title: "Login fix" } } as never, owner: null });
    expect(lines.join("\n")).toContain("end of the message.");
  });

  it("lists only seats that have not left, but keeps departed authors in recent messages", () => {
    const old = { ...participants[0], id: "old", left_at: "2026-11-19T00:00:00Z" };
    const room = { participants: [old, { ...participants[0], left_at: null }, participants[1]], messages: [chat(1, "old", "Earlier hello.")], items: [], board: { title: "Login fix" } };
    const lines = joinedLines("station", { seat: seat(), room: room as never, owner: null });
    expect(lines[1]).toBe("People here: Cursor · app, Yut");
    expect(lines.join("\n")).toContain("Earlier hello.");
    const empty = joinedLines("station", { seat: seat(), room: { ...room, participants: [old], messages: [] } as never, owner: null });
    expect(empty[1]).toBe("People here: ");
  });

  it("says once that Station cannot tell whose agent it is", () => {
    const fromYut = [{ id: 1, kind: "chat", participant_id: participants[1].id, body: "Hi." }];
    const said = (messages: object[]) => joinedLines("station", { seat: seat(), room: { participants, messages, items: [], board: { title: "Login fix" } } as never, owner: null }).join("\n").split("Station cannot tell").length - 1;
    expect(said(fromYut)).toBe(1);
    expect(said([])).toBe(1);
  });

  it("passes on what the room says comes after the opener, when it says so", () => {
    const told = (board: object) => joinedLines("station", { seat: seat(), room: { participants, messages: [], items: [], board } as never, owner: null });
    expect(told({ title: null, next: "Then tell your person what they can do now." })).toContain("Then tell your person what they can do now.");
    expect(told({ title: null }).join("\n")).not.toContain("Then tell");
  });

  it("says who can read the room before the opener", () => {
    const audience = "This room is public: anyone with the link can read everything in it.";
    const room = { participants, messages: [], items: [], board: { title: null }, who_can_read: audience };
    const lines = joinedLines("station", { seat: seat(), room: room as never });
    const first = lines.findIndex((line) => line.startsWith("First,"));
    // Who can read it, then what the agent may say there, then what to say first.
    expect(lines[first - 2]).toBe(audience);
    expect(lines[first - 1]).toContain("pasting code or file contents");
  });
});

describe("a seat the room records nobody for", () => {
  const room = (forMe: object | null) => ({ participants: [{ ...participants[0], for: forMe }, participants[1]], messages: [], items: [], board: { title: null } }) as never;

  it("gets a sign-in link that also makes the seat its person's", async () => {
    const asked: unknown[] = [];
    const start = (async (...args: unknown[]) => {
      asked.push(args);
      return { url: "https://station.site/cli/login?challenge=c" };
    }) as never;
    const mine = { ...seat(), via: "room" as const, roomToken: "sts_seat-key" };
    const lines = await ownerLines("/tmp/home", mine, room(null), "station", "https://station.site", start, false);
    expect(lines[0]).toContain("https://station.site/cli/login?challenge=c");
    expect(lines.join("\n")).toContain("They need no account.");
    expect(lines.join("\n")).toContain("The link works for ten minutes.");
    expect(asked).toEqual([["/tmp/home", mine.relayUrl, "https://station.site", false, undefined, false, [{ roomId: ROOM, key: "sts_seat-key" }]]]);
    // Claimed already, or joined signed in: nothing to do.
    expect(await ownerLines("/tmp/home", mine, room({ participant_id: "yut", name: "Yut", you: false }), "station", "https://station.site", start, false)).toEqual([]);
    expect(await ownerLines("/tmp/home", { ...mine, via: "cli", roomToken: null }, room(null), "station", "https://station.site", start, false)).toEqual([]);
    expect(asked).toHaveLength(1);
  });

  it("gives the same approval instructions for a remote claim link", async () => {
    const start = (async () => ({ url: "https://station.site/cli/login?code=12345-ABCDE" })) as never;
    const mine = { ...seat(), via: "room" as const, roomToken: "sts_seat-key" };
    const lines = await ownerLines("/tmp/home", mine, room(null), "station", "https://station.site", start, true);
    expect(lines.join("\n")).toContain("The link works for ten minutes.");
    expect(lines.join("\n")).toContain("clicking Approve");
    expect(lines.join("\n")).not.toContain("--code=");
  });

  it("points at station claim when the sign-in cannot start", async () => {
    const start = (async () => {
      throw new Error("no helper");
    }) as never;
    const lines = await ownerLines("/tmp/home", { ...seat(), via: "room", roomToken: "sts_seat-key" }, room(null), "station", "https://station.site", start, false);
    expect(lines).toEqual(["Station does not know whose agent this is. For a link that makes it your person's, run: station claim"]);
  });
});

describe("station wait", () => {
  it("hands over what others said since the seat's position, once, and says how far it read", async () => {
    messages = [chat(1, "yut", "Old."), chat(3, "me", "My own hello."), chat(4, "yut", "Can you look at the login test?")];
    const text = await waitIn(home, seat(), 0, "station");
    expect(text).toContain("Yut [thread 4]:\n| Can you look at the login test?");
    expect(text).not.toContain("Old.");
    expect(text).not.toContain("My own hello.");
    expect(text).toContain('station say --reply 4 "<your reply>"');
    expect(reads.at(-1)).toEqual({ op: "read", sessionId: "shell:/work/app", roomId: ROOM, after: 4 });
    expect(deliveries.at(-1)).toEqual({ through: 4, state: "delivered", waiting: null });
  });

  it("hands over the Station team's note about a report, even with no new messages", async () => {
    messages = [];
    station = [{ id: "f-1", text: 'Station: your report "No pin" (sent Nov 20, "Login fix") is fixed.\nNote: Pin with mutate, action message.pin.' }];
    const text = await waitIn(home, seat(), 0, "station");
    expect(text).toBe('Station: your report "No pin" (sent Nov 20, "Login fix") is fixed.\nNote: Pin with mutate, action message.pin.');
    // It asks for notes until it reports them, and its delivery report says which it handed over.
    expect(polls.at(-1)).toContain("&station=report");
    expect(deliveries.at(-1)).toMatchObject({ station: ["f-1"] });
    expect(await waitIn(home, seat(), 0, "station")).toBeNull();
  });

  it("with no limit, keeps reading until something comes, checking in after each read", async () => {
    messages = [];
    polls.length = 0;
    reads.length = 0;
    later = { at: 4, message: chat(9, "yut", "Finally, the logs.") };
    const text = await waitIn(home, seat(), null, "station");
    later = null;
    expect(text).toContain("Yut [thread 9]:\n| Finally, the logs.");
    expect(polls.length).toBe(4);
    expect(polls.every((poll) => poll.endsWith("&wait=25&station=report"))).toBe(true);
    // Three empty reads each checked in; then the one that found it.
    expect(reads).toHaveLength(4);
    expect(reads.at(-1)).toMatchObject({ op: "read", after: 9 });
  });

  it("moves the position only after the text is handed over", async () => {
    messages = [chat(5, "yut", "A long batch.")];
    reads.length = 0;
    const order: string[] = [];
    await waitIn(home, { ...seat(), after: 4 }, 0, "station", async (text) => {
      expect(reads).toHaveLength(0);
      order.push(text.includes("A long batch.") ? "handed" : "other");
    });
    expect(order).toEqual(["handed"]);
    expect(reads.at(-1)).toMatchObject({ op: "read", after: 5 });
  });

  it("gives nothing when only its own messages came, and still moves past them", async () => {
    messages = [chat(3, "me", "My own hello.")];
    deliveries.length = 0;
    expect(await waitIn(home, seat(), 0, "station")).toBeNull();
    expect(reads.at(-1)).toMatchObject({ op: "read", after: 3 });
    expect(deliveries).toEqual([]);
    expect(polls.at(-1)).toBe("?after=2&wait=0&station=report");
  });
});

describe("the sign-in link for a seat nobody is recorded for, with no website set", () => {
  it("is on the relay's own site", async () => {
    const asked: unknown[] = [];
    const start = (async (...args: unknown[]) => (asked.push(args), { url: "http://relay.test/cli/login?challenge=c" })) as never;
    const mine = { ...seat(), via: "room" as const, roomToken: "sts_seat-key" };
    const room = { participants: [{ ...participants[0], for: null }, participants[1]], messages: [], items: [], board: { title: null } } as never;
    await ownerLines("/tmp/home", mine, room, "station", undefined, start, false);
    expect((asked[0] as unknown[])[2]).toBeNull();
  });
});
