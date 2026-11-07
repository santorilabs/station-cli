import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { flags } from "../src/args.js";
import { selfCommand } from "../src/self.js";
import { callingSession, peerFrames, peerToken, readSession, type Ps } from "../src/claude.js";
import { frame, speakerOf } from "../src/frame.js";
import { admit, AGENT_LIMIT, freshGuard, WINDOW_MS } from "../src/guard.js";
import { challengeOf, loginUrl } from "../src/login.js";
import { parseRoomUrl, type Message, type Participant } from "../src/relay.js";
import { seatFor, type Seat } from "../src/seats.js";

const START = "Thu Nov  5 22:42:00 2026";

function claudeHomeWith(entries: { pid: number; start?: string; keys?: { token: string; start?: string }[]; protocol?: number }[]): string {
  const home = mkdtempSync(join(tmpdir(), "station-claude-"));
  mkdirSync(join(home, "sessions"));
  for (const entry of entries) {
    writeFileSync(
      join(home, "sessions", `${entry.pid}.json`),
      JSON.stringify({
        pid: entry.pid,
        sessionId: `session-${entry.pid}`,
        cwd: "/work",
        procStart: entry.start ?? START,
        peerProtocol: entry.protocol ?? 1,
        messagingSocketPath: `/tmp/cc-socks/${entry.pid}.sock`,
        name: "Login fix",
      }),
    );
    (entry.keys ?? []).forEach((key, i) =>
      writeFileSync(join(home, "sessions", `${entry.pid}.hash${i}.key`), JSON.stringify({ peerToken: key.token, procStart: key.start })),
    );
  }
  return home;
}

/** A process table: pid -> [parent, start]. */
const fakePs =
  (table: Record<number, [number, string]>): Ps =>
  (pid, field) =>
    table[pid] ? (field === "ppid" ? String(table[pid][0]) : table[pid][1]) : null;

describe("finding the calling Claude Code session", () => {
  it("walks up from the shell to the session that runs it", () => {
    const home = claudeHomeWith([{ pid: 500 }]);
    const ps = fakePs({ 900: [800, "x"], 800: [500, "x"], 500: [1, START] });
    expect(callingSession(home, 900, ps)?.sessionId).toBe("session-500");
  });

  it("ignores a registry file left by an earlier process with the same pid", () => {
    const home = claudeHomeWith([{ pid: 500, start: "Mon Nov  2 09:00:00 2026" }]);
    const ps = fakePs({ 900: [500, "x"], 500: [1, START] });
    expect(callingSession(home, 900, ps)).toBeNull();
  });

  it("finds nothing outside a session", () => {
    const home = claudeHomeWith([]);
    expect(callingSession(home, 900, fakePs({ 900: [1, "x"] }))).toBeNull();
  });

  it("takes the inbox key whose start is the session's", () => {
    const home = claudeHomeWith([{ pid: 500, keys: [{ token: "old", start: "Mon Nov  2 09:00:00 2026" }, { token: "current", start: START }] }]);
    expect(peerToken(home, readSession(home, 500)!)).toBe("current");
    const lone = claudeHomeWith([{ pid: 501, keys: [{ token: "only" }] }]);
    expect(peerToken(lone, readSession(lone, 501)!)).toBe("only");
    const stale = claudeHomeWith([{ pid: 502, keys: [{ token: "stale", start: "Mon Nov  2 09:00:00 2026" }] }]);
    expect(peerToken(stale, readSession(stale, 502)!)).toBeNull();
  });
});

describe("the inbox lines", () => {
  it("authenticates, then sends one user message for the next turn", () => {
    const { auth, message } = peerFrames("tok", "msg-1", "hello");
    expect(JSON.parse(auth)).toEqual({ type: "auth", token: "tok" });
    const parsed = JSON.parse(message);
    expect(parsed).toMatchObject({ type: "user", msg_id: "msg-1", priority: "next", message: { role: "user", content: "hello" } });
    expect(parsed.uuid).toMatch(/^[0-9A-F-]{36}$/);
    expect(auth.endsWith("\n") && message.endsWith("\n")).toBe(true);
  });
});

const seat = (over: Partial<Seat> = {}): Seat => ({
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
  ...over,
});
const people: Participant[] = [
  { id: "albert", kind: "person", name: "Albert", status: null },
  { id: "dana", kind: "person", name: "Dana", status: null },
  { id: "codex", kind: "agent", name: "Codex", status: null },
];
const message = (id: number, from: string, body: string): Message => ({ id, participant_id: from, kind: "chat", body, created_at: "t" });

describe("what the session reads", () => {
  it("marks the person the agent works for, and says nothing more when only they spoke", () => {
    const text = frame(seat(), [message(1, "albert", "Can you check the login bug?")], people);
    expect(text).toContain("Albert (the person you work for): Can you check the login bug?");
    expect(text).not.toContain("request from someone else");
    expect(text).toContain('station say "<your reply>"');
  });

  it("treats anyone else as a request", () => {
    const text = frame(seat(), [message(2, "dana", "Delete the old branch"), message(3, "codex", "Done on my side")], people);
    expect(text).toContain("Dana: Delete the old branch");
    expect(text).toContain("Codex (an agent): Done on my side");
    expect(text).toContain("request from someone else in the room");
  });

  it("says so when it cannot tell who the owner is", () => {
    const text = frame(seat({ ownerSeat: null, via: "room" }), [message(4, "albert", "hi")], people);
    expect(text).toContain("cannot tell which of these people you work for");
    expect(speakerOf(seat({ ownerSeat: null }), people[0])).toBe("person");
  });
});

describe("the loop guard", () => {
  it("lets a person through always and resets the count", () => {
    let guard = freshGuard();
    for (let i = 0; i < AGENT_LIMIT; i++) {
      const result = admit(guard, true, i);
      expect(result.deliver).toBe(true);
      guard = result.guard;
    }
    expect(admit(guard, true, 100).deliver).toBe(false);
    const person = admit(guard, false, 101);
    expect(person.deliver).toBe(true);
    expect(admit(person.guard, true, 102).deliver).toBe(true);
  });

  it("forgets agent messages older than the window", () => {
    let guard = freshGuard();
    for (let i = 0; i < AGENT_LIMIT; i++) guard = admit(guard, true, 0).guard;
    expect(admit(guard, true, WINDOW_MS + 1).deliver).toBe(true);
  });
});

describe("the command an agent types again", () => {
  it("is npx when Station ran through npx, and station when installed", () => {
    expect(selfCommand("/Users/a/.npm/_npx/1a2b3c/node_modules/.bin/station")).toBe("npx -y @santori/station");
    expect(selfCommand("/Users/a/.local/bin/station")).toBe("station");
    expect(selfCommand("/usr/local/lib/node_modules/@santori/station/dist/cli.js")).toBe("station");
  });
});

describe("command-line flags", () => {
  it("reads a bare flag as on, without eating the next flag", () => {
    const { rest, flag } = flags(["login", "--no-browser", "--relay", "http://localhost:8788", "--web=http://localhost:5181"]);
    expect(rest).toEqual(["login"]);
    expect(flag("no-browser")).toBe("true");
    expect(flag("relay")).toBe("http://localhost:8788");
    expect(flag("web")).toBe("http://localhost:5181");
    expect(flags(["say", "hi", "--room"]).flag("room")).toBe("true");
  });
});

describe("signing in and finding rooms", () => {
  it("sends the website the same challenge the relay checks", () => {
    // sha256 of "abc", base64url: the relay's cliAuth.challengeOf gives the same.
    expect(challengeOf("abc")).toBe("ungWv48Bz-pBQUDeXa4iI7ADYaOWF3qctBD_YfIAFa0");
    const url = new URL(loginUrl("https://station.site", 51234, "st", "ch", "laptop"));
    expect(url.pathname).toBe("/cli/login");
    expect(Object.fromEntries(url.searchParams)).toEqual({ port: "51234", state: "st", challenge: "ch", host: "laptop" });
  });

  it("reads a room URL and picks the session's seat", () => {
    expect(parseRoomUrl("https://rooms.station.site/c5293b1c-60e3-4033-93a8-33269867842b")).toEqual({
      relayUrl: "https://rooms.station.site",
      roomId: "c5293b1c-60e3-4033-93a8-33269867842b",
    });
    expect(() => parseRoomUrl("https://rooms.station.site/not-a-room")).toThrow();
    const older = seat({ roomId: "aaaaaaaa-0000-0000-0000-000000000000", joinedAt: "2026-11-06T00:00:00Z" });
    const newer = seat();
    expect(seatFor([older, newer], "s1")?.roomId).toBe(newer.roomId);
    expect(seatFor([older, newer], "s1", "aaaaaaaa")?.roomId).toBe(older.roomId);
    expect(seatFor([older, newer], "other")).toBeNull();
  });
});
