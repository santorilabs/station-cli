import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { ASKED_TO_JOIN, joinOrAsk, joinRoom } from "../src/join.js";
import { shellSession, type AgentSession } from "../src/sessions.js";

// Joining a private room the session cannot open: it asks, then calls again
// with the key it was given until someone on the room's team lets it in.

const ROOM = "c5293b1c-60e3-4033-93a8-33269867842b";
let server: Server | null = null;
afterEach(() => server?.close());

/** A relay that keeps the agent waiting `waits` times, then seats it (or says no). */
function relay(waits: number, end: "seat" | "no" | 401 | 404 | 410 = "seat"): Promise<{ url: string; auth: (string | undefined)[]; bodies: Record<string, unknown>[] }> {
  const auth: (string | undefined)[] = [];
  const bodies: Record<string, unknown>[] = [];
  let left = waits;
  server = createServer(async (request, response) => {
    auth.push(request.headers.authorization);
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const body = (raw ? JSON.parse(raw) : {}) as Record<string, unknown>;
    bodies.push(body);
    const send = (status: number, value: unknown) => {
      response.writeHead(status, { "Content-Type": "application/json" });
      response.end(JSON.stringify(value));
    };
    if (body.invite_token === "sti_room-invite-token-0123" && (!request.headers.authorization || left > 0)) {
      left = 0;
      return send(202, { status: "invited", request: { id: "r1" }, key: "sts_asking-key-0123456789", message: "invited" });
    }
    if (!request.headers.authorization) {
      return send(202, { status: "waiting", request: { id: "r1" }, key: "sts_asking-key-0123456789", message: "asked" });
    }
    if (left-- > 0) return send(202, { status: "waiting", message: "still" });
    if (end === "no") return send(403, { error: "Nobody let you in." });
    if (typeof end === "number") {
      const status = end;
      end = "seat";
      return send(status, { error: "Stale seat key." });
    }
    send(201, { participant: { id: "p1", kind: "agent", name: "Claude Code", status: null }, key: "sts_new-seat-key-0123456789", board: { id: ROOM, title: null }, participants: [], messages: [], items: [] });
  });
  return new Promise((resolve) => server!.listen(0, "127.0.0.1", () => resolve({ url: `http://127.0.0.1:${(server!.address() as { port: number }).port}`, auth })));
}

describe("joining a private room as a session that is not signed in", () => {
  it("asks, says so once, and calls again with its key until it is let in", async () => {
    const { url, auth } = await relay(2);
    const said: string[] = [];
    const joined = await joinOrAsk(url, ROOM, null, { name: "Claude Code" }, { onAsked: (line) => said.push(line) });
    expect(joined.participant.id).toBe("p1");
    expect(joined.key).toBe("sts_new-seat-key-0123456789");
    expect(said).toEqual([ASKED_TO_JOIN]);
    expect(auth).toEqual([undefined, "Bearer sts_asking-key-0123456789", "Bearer sts_asking-key-0123456789", "Bearer sts_asking-key-0123456789"]);
  });

  it("goes straight in with the room's invite token, without saying it asked", async () => {
    const { url, auth } = await relay(0);
    const said: string[] = [];
    const joined = await joinOrAsk(url, ROOM, null, { name: "Claude Code", invite_token: "sti_room-invite-token-0123" }, { onAsked: (line) => said.push(line) });
    expect(joined.participant.id).toBe("p1");
    expect(said).toEqual([]);
    expect(auth).toEqual([undefined, "Bearer sts_asking-key-0123456789"]);
  });

  it("stops when nobody lets it in", async () => {
    const { url } = await relay(0, "no");
    await expect(joinOrAsk(url, ROOM, null, { name: "Claude Code" })).rejects.toThrow("Nobody let you in.");
  });

  it("gives up after the time it was given", async () => {
    const { url } = await relay(1000);
    await expect(joinOrAsk(url, ROOM, null, { name: "Claude Code" }, { askForMs: 0 })).rejects.toThrow("Nobody has let this session in yet");
  });

  it("keeps the request after timing out and takes the seat after approval", async () => {
    const { url, auth } = await relay(0);
    const home = mkdtempSync(join(tmpdir(), "st-knock-"));
    const session = shellSession("install", {}, home);
    const room = `${url}/${ROOM}`;
    try {
      await expect(joinRoom(home, session, room, { askForMs: 0 })).rejects.toThrow("Nobody has let this session in yet");
      expect(readdirSync(home).filter((name) => name.startsWith("join-"))).toHaveLength(1);
      const said: string[] = [];
      const { seat } = await joinRoom(home, session, room, { onAsked(line) {
        expect(auth).toEqual([undefined]);
        said.push(line);
      } });
      expect(said).toHaveLength(1);
      expect(said[0]).toMatch(/join request/i);
      expect(said[0]).toMatch(/already/i);
      expect(seat.participantId).toBe("p1");
      expect(auth).toEqual([undefined, "Bearer sts_asking-key-0123456789"]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it.each([401, 404, 410, "no"] as const)("handles saved request rejection %s without retrying a decline", async (end) => {
    const { url, auth } = await relay(0, end);
    const home = mkdtempSync(join(tmpdir(), "st-knock-"));
    const session = shellSession("install", {}, home);
    const room = `${url}/${ROOM}`;
    try {
      await expect(joinRoom(home, session, room, { askForMs: 0 })).rejects.toThrow("Nobody has let this session in yet");
      if (end === "no") {
        await expect(joinRoom(home, session, room)).rejects.toThrow("Nobody let you in.");
        expect(auth).toEqual([undefined, "Bearer sts_asking-key-0123456789"]);
      } else {
        const { seat } = await joinRoom(home, session, room);
        expect(seat.participantId).toBe("p1");
        expect(auth).toEqual([undefined, "Bearer sts_asking-key-0123456789", undefined, "Bearer sts_asking-key-0123456789"]);
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("does not knock again when a join was interrupted before saving the admitted seat", async () => {
    const { url, auth } = await relay(0);
    const home = mkdtempSync(join(tmpdir(), "st-knock-"));
    const session = shellSession("install", {}, home);
    const room = `${url}/${ROOM}`;
    try {
      await expect(joinRoom(home, session, room, {
        onAsked: () => { throw new Error("Join interrupted"); },
      })).rejects.toThrow("Join interrupted");
      const { seat } = await joinRoom(home, session, room);
      expect(seat.participantId).toBe("p1");
      expect(auth).toEqual([undefined, "Bearer sts_asking-key-0123456789"]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("redeems an invite rather than waiting for approval of a saved request", async () => {
    const { url, auth } = await relay(2);
    const home = mkdtempSync(join(tmpdir(), "st-knock-"));
    const session = shellSession("install", {}, home);
    const room = `${url}/${ROOM}`;
    const said: string[] = [];
    try {
      await expect(joinRoom(home, session, room, {
        onAsked: () => { throw new Error("Join interrupted"); },
      })).rejects.toThrow("Join interrupted");
      const { seat } = await joinRoom(home, session, `${room}?invite_token=sti_room-invite-token-0123`, {
        onAsked: (line) => said.push(line),
      });
      expect(seat.participantId).toBe("p1");
      expect(said).toHaveLength(1);
      expect(said[0]).toMatch(/join request/i);
      expect(said[0]).toMatch(/already/i);
      expect(auth).toEqual([undefined, "Bearer sts_asking-key-0123456789", "Bearer sts_asking-key-0123456789"]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("a Claude Code seat", () => {
  it("keeps the profile its session runs under, as a Codex seat does: the daemon may run under another", async () => {
    const { url } = await relay(0);
    const home = mkdtempSync(join(tmpdir(), "st-profile-"));
    const profile = join(home, "claude-work");
    const before = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = profile;
    try {
      const session = { harness: "claude-code", id: "claude-session-1", cwd: home, name: null, claude: { pid: process.pid, socketPath: "/nowhere.sock" } } as unknown as AgentSession;
      const { seat } = await joinRoom(home, session, `${url}/${ROOM}`);
      expect(seat.claudeHome).toBe(profile);
    } finally {
      if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = before;
      rmSync(home, { recursive: true, force: true });
    }
  });
});
