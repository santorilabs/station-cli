import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { ask } from "../src/daemon.js";
import { files } from "../src/home.js";
import { daemonHolds, joinedLines, leaveSeat, mySeat, seatOrJoin, takeSeat, waitIn } from "../src/join.js";
import type { Message } from "../src/relay.js";
import { keepAgentSeat, loadSeats, seatFor, type Seat } from "../src/seats.js";
import { shellSession, type AgentSession } from "../src/sessions.js";

const ROOM = "b0000000-0000-0000-0000-000000000001";
const DAY_MS = 24 * 60 * 60_000;
const clockPreload = `data:text/javascript,${encodeURIComponent(`
  import { mock } from "node:test";
  mock.timers.enable({ apis: ["Date", "setInterval"], now: Date.now() });
  const fetchReal = globalThis.fetch;
  const presence = [];
  globalThis.fetch = (url, init) => {
    if (init?.method === "POST" && new URL(url).pathname.endsWith("/presence")) {
      presence.push(JSON.parse(init.body));
    }
    return fetchReal(url, init);
  };
  process.on("message", (ms) => {
    mock.timers.setTime(Date.now() + ms);
    mock.timers.tick(30_000);
    process.send({ now: Date.now(), presence });
  });
`)}`;
type ClockReading = { now: number; presence: unknown[] };
let home: string;
let daemon: ChildProcess | null = null;
let relay: Server | null = null;
afterEach(async () => {
  if (daemon) {
    const exited = new Promise((resolve) => daemon!.once("exit", resolve));
    daemon.kill();
    await exited;
    daemon = null;
  }
  relay?.close();
  if (home) rmSync(home, { recursive: true, force: true });
});

async function setup(stale = 0, options: { messages?: Message[]; seat?: Partial<Seat>; participantId?: string; fakeClock?: boolean; liveAnswerMs?: number } = {}) {
  home = mkdtempSync(join(tmpdir(), "st-rejoin-"));
  const calls: { key: string | undefined; name: string }[] = [];
  const polls: number[] = [];
  const liveAuth: (string | undefined)[] = [];
  const receipts: unknown[] = [];
  const messages = options.messages ?? [];
  relay = createServer(async (req, res) => {
    const path = new URL(req.url!, "http://localhost");
    res.setHeader("Content-Type", "application/json");
    if (path.pathname === `/${ROOM}/live`) {
      liveAuth.push(req.headers.authorization);
      // A relay that takes a moment to refuse: the call is counted before the daemon hears the answer.
      if (options.liveAnswerMs) await new Promise((resolve) => setTimeout(resolve, options.liveAnswerMs));
      res.writeHead(503);
      res.end("{}");
      return;
    }
    if (path.pathname === `/${ROOM}/messages`) {
      const after = Number(path.searchParams.get("after"));
      polls.push(after);
      res.end(JSON.stringify({ messages: messages.filter((m) => m.id > after), next_after: Math.max(after, ...messages.map((m) => m.id)) }));
      return;
    }
    if (path.pathname === `/${ROOM}`) {
      res.end(JSON.stringify({ participants: [{ id: "other", kind: "person", name: "Person" }], owner: null }));
      return;
    }
    if (path.pathname === `/${ROOM}/presence`) {
      req.resume();
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (path.pathname === `/${ROOM}/delivery`) {
      let raw = "";
      for await (const part of req) raw += part;
      receipts.push(JSON.parse(raw));
      res.end("{}");
      return;
    }
    if (!req.url?.endsWith("/join")) { res.writeHead(503); res.end("{}"); return; }
    let raw = "";
    for await (const part of req) raw += part;
    const body = JSON.parse(raw);
    calls.push({ key: req.headers.authorization, name: body.name });
    res.setHeader("Content-Type", "application/json");
    if (stale && req.headers.authorization) { res.writeHead(stale); res.end(JSON.stringify({ error: "old key" })); return; }
    res.writeHead(201);
    res.end(JSON.stringify({ participant: { id: options.participantId ?? "p1", name: body.name }, key: "sts_new", board: { title: "Room" }, messages, participants: [], items: [] }));
  });
  await new Promise<void>((resolve) => relay!.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(relay.address() as { port: number }).port}`;
  const session = shellSession("install", {}, "/work/app");
  const seat: Seat = { harness: "shell", sessionId: session.id, relayUrl: url, roomId: ROOM, roomTitle: "Room", participantId: "p1", name: "Chosen name", via: "room", roomToken: "sts_kept", ownerSeat: "owner", after: 3, joinedAt: new Date().toISOString(), left: true, ...options.seat };
  writeFileSync(files(home).seats, JSON.stringify([seat]));
  if (seat.via === "cli") writeFileSync(files(home).credentials, JSON.stringify({ relayUrl: url, token: "stc_signed_in", userId: "person", name: "Person" }));
  const clock = options.fakeClock ? ["--import", clockPreload] : [];
  const child = spawn(process.execPath, [...clock, "--import", "tsx", join(import.meta.dirname, "../src/cli.ts"), "daemon"], {
    env: { ...process.env, STATION_HOME: home },
    stdio: options.fakeClock ? ["ignore", "ignore", "ignore", "ipc"] : "ignore",
  });
  daemon = child;
  const advance = (ms: number) => new Promise<ClockReading>((resolve) => {
    child.once("message", (reading: ClockReading) => resolve(reading));
    child.send(ms);
  });
  for (let i = 0; i < 100; i++) {
    if (await ask(files(home).socket, { op: "ping" }).then((r) => r.ok).catch(() => false)) return { calls, polls, liveAuth, receipts, url, session, seat, advance };
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("daemon did not start");
}

describe("a session coming back after leaving", () => {
  const awayMessage: Message = { id: 7, participant_id: "other", kind: "chat", body: "Posted while you were away", created_at: new Date().toISOString() };

  it("keeps a shell seat without sending leave after two days without a read", async () => {
    const { seat, advance } = await setup(0, { seat: { left: false }, fakeClock: true });

    const { now, presence } = await advance(2 * DAY_MS);
    expect(now).toBeGreaterThan(Date.parse(seat.joinedAt) + DAY_MS);
    const listed = await ask(files(home).socket, { op: "list" });
    expect.soft(listed).toMatchObject({ ok: true, seats: [{ participantId: seat.participantId, left: false }] });
    expect.soft(presence).not.toContainEqual(expect.objectContaining({ leaving: true }));
  });

  it("wait returns messages posted while away after rejoining the same seat", async () => {
    const { session, url, seat, polls } = await setup(0, { messages: [awayMessage] });
    const joined = await takeSeat(home, session, `${url}/${ROOM}`);
    expect(joined.seat.after).toBe(seat.after);
    expect(loadSeats(files(home).seats)[0].after).toBe(seat.after);
    expect(await waitIn(home, joined.seat, 0, "station")).toContain(awayMessage.body);
    expect(polls).toEqual([seat.after]);
    expect(loadSeats(files(home).seats)[0].after).toBe(awayMessage.id);
  });

  it("receipts only messages printed by a device-linked shell, after the output is written", async () => {
    const omitted: Message = { ...awayMessage, id: 8, participant_id: "p1", body: "The shell's own message" };
    const { session, url, receipts } = await setup(0, { messages: [awayMessage, omitted], seat: { via: "cli", roomToken: null } });
    writeFileSync(files(home).credentials, JSON.stringify({ relayUrl: url, token: "sta_device_token", secret: "str_device_secret", userId: "person", name: "Agent", agent: true, allowHooks: false }));
    const { seat } = await takeSeat(home, session, `${url}/${ROOM}`);
    expect(seat).toMatchObject({ own: true, via: "cli" });
    await expect(waitIn(home, seat, 0, "station", async () => { throw new Error("output closed"); })).rejects.toThrow("output closed");
    expect(receipts).toEqual([]);
    await waitIn(home, seat, 0, "station", async (output) => {
      expect(output).toContain(awayMessage.body);
      expect(output).not.toContain(omitted.body);
      expect(receipts).toEqual([]);
    });
    expect(receipts).toEqual([{ through: omitted.id, state: "delivered", waiting: null, messages: [awayMessage.id] }]);
  });

  it("installs Station's hooks for a Claude Code seat taken by any path, as the person allowed at sign-in", async () => {
    const { url, session } = await setup(0, { seat: { via: "cli", roomToken: null } });
    writeFileSync(files(home).credentials, JSON.stringify({ relayUrl: url, token: "stc_signed_in", userId: "person", name: "Person", allowHooks: true }));
    const claudeDir = mkdtempSync(join(tmpdir(), "st-rejoin-claude-"));
    const before = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = claudeDir;
    try {
      // Claude Code with no inbox, as `station mcp`'s wait takes its seat: hooks are its only way in.
      const claude = { harness: "claude-code", id: session.id, cwd: "/work/app", name: null, claude: { pid: process.pid, socketPath: null } } as unknown as AgentSession;
      const joined = await takeSeat(home, claude, `${url}/${ROOM}`, { client: "station-mcp" });
      expect(joined.hooks?.changed).toBe(true);
      const settings = join(claudeDir, "settings.json");
      expect(existsSync(settings) && readFileSync(settings, "utf8")).toContain("hook.mjs");
    } finally {
      if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = before;
      rmSync(claudeDir, { recursive: true, force: true });
    }
  });

  it("joins when Station's hooks cannot be written as when they were not allowed: says so, reads with wait, and leaves and comes back to the same seat", async () => {
    const posted: Message[] = [];
    const { url } = await setup(0, { seat: { via: "cli", roomToken: null }, messages: posted });
    // A device-linked computer: the agent's own sign-in, hooks allowed.
    writeFileSync(files(home).credentials, JSON.stringify({ relayUrl: url, token: "sta_device_token", secret: "str_device_secret", userId: "person", name: "Claude Code", agent: true, allowHooks: true }));
    const blocked = join(mkdtempSync(join(tmpdir(), "st-rejoin-blocked-")), "a-file");
    writeFileSync(blocked, "");
    const before = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = join(blocked, "claude");
    try {
      // What inSession gives a Claude Code session with no inbox whose hooks are not in place.
      const session = shellSession("install", {}, "/work/claude-app", "no hooks", null, "claude-code");
      const joined = await takeSeat(home, session, `${url}/${ROOM}`, { client: "station-mcp" });
      expect(joined.hooks?.failed).toMatch(/hooks/i);
      expect(joined.hooks?.failed).toContain("wait");
      // Its next station wait or MCP wait finds this one seat and reads.
      const found = seatFor(loadSeats(files(home).seats), session.id, ROOM)!;
      expect(found.participantId).toBe(joined.seat.participantId);
      posted.push({ ...awayMessage, id: 9, body: "Posted after the join" });
      expect(await waitIn(home, found, 0, "station")).toContain("Posted after the join");
      // Leave, then take the same seat back where it read to.
      const read = seatFor(loadSeats(files(home).seats), session.id, ROOM)!;
      await leaveSeat(home, read);
      expect(loadSeats(files(home).seats).find((one) => one.sessionId === session.id && one.roomId === ROOM)?.left).toBe(true);
      const back = await takeSeat(home, session, `${url}/${ROOM}`, { client: "station-mcp" });
      expect(back.seat.participantId).toBe(read.participantId);
      expect(back.seat.after).toBe(read.after);
      expect(back.seat.left).toBeFalsy();
    } finally {
      if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = before;
    }
  });

  it("starts a fresh participant after the join's newest message", async () => {
    const { session, url } = await setup(0, { messages: [awayMessage], participantId: "fresh" });
    const joined = await takeSeat(home, session, `${url}/${ROOM}`);
    expect(joined.seat.after).toBe(awayMessage.id);
  });

  it("registers a room-key seat when a signed-in seat rejoins after leave and logout", async () => {
    const { session, url, calls, seat } = await setup(0, { seat: { via: "cli", roomToken: null, left: false } });
    await ask(files(home).socket, { op: "drop", sessionId: session.id, roomId: ROOM });
    rmSync(files(home).credentials);
    const joined = await takeSeat(home, session, `${url}/${ROOM}`);
    expect(calls).toEqual([{ key: undefined, name: seat.name }]);
    expect(joined.seat).toMatchObject({ via: "room", roomToken: "sts_new" });
    expect(seatFor(loadSeats(files(home).seats), session.id)).toMatchObject({ via: "room", roomToken: "sts_new" });
  });

  it("loads an old seat file as current and excludes a left seat with a helpful error", async () => {
    const { session, seat, url } = await setup();
    expect(seatFor(loadSeats(files(home).seats), session.id)).toBeNull();
    expect(() => mySeat(home, session, ROOM)).toThrow(`join ${url}/${ROOM}`);
    expect(seatFor([{ ...seat, left: undefined }], session.id)?.participantId).toBe("p1");
  });

  it("wait rejoins with the kept key and name, and drop retains that seat", async () => {
    const { session, calls, url } = await setup();
    const joined = await seatOrJoin(home, session, url, ROOM);
    expect(calls).toEqual([{ key: "Bearer sts_kept", name: "Chosen name" }]);
    expect(joined.seat.participantId).toBe("p1");
    await ask(files(home).socket, { op: "drop", sessionId: session.id, roomId: ROOM });
    expect(loadSeats(files(home).seats)[0]).toMatchObject({ left: true, participantId: "p1", roomToken: "sts_new", name: "Chosen name", via: "room", sessionId: session.id });
    expect(seatFor(loadSeats(files(home).seats), session.id)).toBeNull();
    await takeSeat(home, session, `${url}/${ROOM}`, { name: "Explicit" });
    expect(calls.at(-1)).toEqual({ key: "Bearer sts_new", name: "Explicit" });
    expect(loadSeats(files(home).seats)).toHaveLength(1);
    expect(loadSeats(files(home).seats)[0].left).toBeUndefined();
  });

  it("names a worker in a Claude Code session after Claude Code", async () => {
    const { url, calls } = await setup();
    const worker = shellSession("install", { STATION_SESSION: "reviewer" }, "/work/app", null, "claude-code:abc", "claude-code");
    await takeSeat(home, worker, `${url}/${ROOM}`);
    expect(calls.at(-1)?.name).toBe("Claude Code · reviewer");
    const alone = shellSession("install", { STATION_SESSION: "lone" }, "/work/app");
    await takeSeat(home, alone, `${url}/${ROOM}`);
    expect(calls.at(-1)?.name).toBe("Agent · lone");
  });

  it("names a seat after its agent alone when its folder is named after an id, never after the id", async () => {
    const { url, calls } = await setup();
    // A folder named after the room: the seat was "Agent · 39c8b149-…", the room's id.
    const inRoomFolder = shellSession("install", {}, "/tmp/39c8b149-5d1e-4a43-9f6a-2f0c1e7a9b10");
    await takeSeat(home, inRoomFolder, `${url}/${ROOM}`);
    // It sends no name, so the relay calls the seat by its agent's own name.
    expect(calls.at(-1)?.name).toBeUndefined();
  });

  it("says which rooms a session has a seat in when asked for another", async () => {
    const { session, seat } = await setup(0, { seat: { left: false } });
    let message = "";
    try { mySeat(home, session, "zzz"); } catch (e) { message = (e as Error).message; }
    expect(message).toContain("zzz");
    expect(message).toContain("Room");
    expect(message).toContain(`--room ${seat.roomId}`);
  });

  it.each([401, 403, 404])("forgets a refused key (%s) and joins fresh", async (status) => {
    const { session, calls, url } = await setup(status);
    await takeSeat(home, session, `${url}/${ROOM}`);
    expect(calls.map((c) => c.key)).toEqual(["Bearer sts_kept", undefined]);
    expect(loadSeats(files(home).seats)).toHaveLength(1);
    expect(loadSeats(files(home).seats)[0].roomToken).toBe("sts_new");
  });

  it("does not discard a seat on a transient error", async () => {
    const { session, calls, url } = await setup(500);
    await expect(takeSeat(home, session, `${url}/${ROOM}`)).rejects.toThrow("old key");
    expect(calls).toHaveLength(1);
    expect(loadSeats(files(home).seats)[0].roomToken).toBe("sts_kept");
  });
});

it.each(["claude-code", "codex"] as const)("holds a device-linked %s seat in the daemon even without hooks consent", async (harness) => {
  const { url, seat, calls, liveAuth } = await setup();
  const paths = files(home);
  // A Codex thread seen in its process tree (pid 4242), not only by its files from inside the sandbox.
  const session = { harness, id: "linked", cwd: home, name: null, ...(harness === "codex" ? { codex: { thread: "linked", pid: 4242, procStart: null, executable: "codex", host: "terminal" } } : {}) } as AgentSession;
  keepAgentSeat(paths.seats, { ...seat, sessionId: session.id, harness, left: false, via: "cli", roomToken: null });
  writeFileSync(paths.credentials, JSON.stringify({ relayUrl: url, token: "sta_device_token", secret: "str_device_secret", userId: "person", name: "Agent", agent: true, allowHooks: false }));

  const joined = await takeSeat(home, session, `${url}/${ROOM}`);
  expect(calls[0].key).toBe("Bearer sta_device_token");
  expect(joinedLines("station", joined).join("\n")).toMatch(/arrive.*on their own/i);
  expect(await ask(paths.socket, { op: "list" })).toMatchObject({ ok: true, seats: expect.arrayContaining([expect.objectContaining({ sessionId: session.id })]) });
  expect(loadSeats(paths.seats).filter((s) => s.sessionId === session.id)).toEqual([expect.objectContaining({ harness, via: "cli" })]);
  await expect.poll(() => liveAuth).toEqual(["Bearer str_device_secret"]);
});

it("does not move a live seat back when it joins again with a place read before the daemon moved on", async () => {
  const { session } = await setup(0, { seat: { left: false } });
  const paths = files(home);
  // station join reads the seat's place from the file (3), then calls the relay.
  const read = seatFor(loadSeats(paths.seats), session.id)!;
  expect(read.after).toBe(3);
  // Meanwhile the seat moves on to 7 (here its own read; for Claude Code or Codex, the daemon's delivery).
  await ask(paths.socket, { op: "read", sessionId: session.id, roomId: ROOM, after: 7 });
  // The join's answer comes back, and its seat reaches the daemon with the place it read.
  await ask(paths.socket, { op: "add", seat: { ...read, joinedAt: new Date().toISOString() } });
  expect(seatFor(loadSeats(paths.seats), session.id)?.after).toBe(7);
  // A seat the room made new (another participant) starts where its join says.
  await ask(paths.socket, { op: "add", seat: { ...read, participantId: "fresh", after: 5 } });
  expect(seatFor(loadSeats(paths.seats), session.id)?.after).toBe(5);
});

it("keeps what the loop guard held for a seat that left and comes back as the same seat", async () => {
  // The seat's place (7) is past the two held messages: only its guard knows them.
  const guard = { agentTimes: [Date.now()], held: [5, 6], told: true };
  const { session, url } = await setup(0, { seat: { after: 7, guard } });
  const joined = await takeSeat(home, session, `${url}/${ROOM}`);
  expect(joined.seat).toMatchObject({ participantId: "p1", after: 7 });
  expect(seatFor(loadSeats(files(home).seats), session.id)?.guard?.held).toEqual([5, 6]);
});

it("drops a left seat's hold when the room gives the session a new seat", async () => {
  const guard = { agentTimes: [Date.now()], held: [5, 6], told: true };
  const { session, url } = await setup(0, { seat: { after: 7, guard }, participantId: "fresh" });
  await takeSeat(home, session, `${url}/${ROOM}`);
  // A new seat starts after the room's newest message, with nothing held.
  expect(seatFor(loadSeats(files(home).seats), session.id)).toMatchObject({ participantId: "fresh" });
  expect(seatFor(loadSeats(files(home).seats), session.id)?.guard).toBeUndefined();
});

it("tries a seat's live link again at its next look when the first try failed", async () => {
  // This relay refuses /live (503), as one that is restarting does, and takes a moment over it,
  // so each call is counted here before the daemon hears the answer.
  const { liveAuth, advance } = await setup(0, { seat: { harness: "claude-code", left: false }, fakeClock: true, liveAnswerMs: 300 });
  // The daemon marks the seat for another try when it hears the refusal, and logs it then. Its
  // clock moves on only after that: a look that comes while a try is still out has nothing to
  // do yet (the try after it is the next look's), so moving on at the call itself is too early.
  const heard = () => {
    try {
      return (readFileSync(files(home).log, "utf8").match(/no live link/g) ?? []).length;
    } catch {
      return 0;
    }
  };
  await expect.poll(heard, { timeout: 10_000 }).toBe(1);
  expect(liveAuth).toHaveLength(1);
  await advance(30_000);
  await expect.poll(heard, { timeout: 10_000 }).toBe(2);
  expect(liveAuth).toHaveLength(2);
  await advance(30_000);
  await expect.poll(heard, { timeout: 10_000 }).toBe(3);
  expect(liveAuth).toHaveLength(3);
}, 60_000);

it("starts the daemon again for a seat it holds when none listens, and only then", async () => {
  const { seat } = await setup(0, { seat: { harness: "claude-code", left: false } });
  const session = { harness: "claude-code", id: seat.sessionId, cwd: "/work/app", name: null } as AgentSession;
  const started: string[] = [];
  const start = async (at: string) => void started.push(at);
  // A daemon answers: nothing to start.
  expect(await daemonHolds(home, session, seat, start)).toBeNull();
  // One too busy to answer still takes the connection: it is not gone, and no second one starts.
  daemon!.kill("SIGSTOP");
  expect(await daemonHolds(home, session, seat, start)).toBeNull();
  expect(started).toEqual([]);
  // It died (the computer restarted, a crash), leaving its socket file: the seat would hear nothing.
  const exited = new Promise((resolve) => daemon!.once("exit", resolve));
  daemon!.kill("SIGKILL");
  await exited;
  daemon = null;
  expect(existsSync(files(home).socket)).toBe(true);
  expect(await daemonHolds(home, session, seat, start)).toBeNull();
  expect(started).toEqual([home]);
  // A shell's agent reads for itself: nothing is started for it here.
  expect(await daemonHolds(home, session, { ...seat, harness: "shell" }, start)).toBeNull();
  expect(started).toEqual([home]);
  // Codex's sandbox cannot start one (takeSeat): the agent is told, not that messages arrive.
  const sandboxed = { harness: "codex", id: seat.sessionId, cwd: "/work/app", name: null, codex: { pid: 0 } } as unknown as AgentSession;
  expect(await daemonHolds(home, sandboxed, { ...seat, harness: "codex" }, start)).toMatch(/do not arrive.*full access/);
  // One that cannot start: said, with why.
  expect(await daemonHolds(home, session, seat, async () => { throw new Error("The Station daemon did not start."); })).toMatch(/do not arrive.*did not start/);
});

it("never sends the new relay's device credential to a former relay's seat", async () => {
  const { seat, polls, advance } = await setup(0, { seat: { via: "cli", roomToken: null, harness: "claude-code", left: false }, fakeClock: true });
  const paths = files(home);
  writeFileSync(paths.credentials, JSON.stringify({ relayUrl: "http://127.0.0.1:9999", token: "sta_other_token", secret: "str_other_secret", userId: "person", name: "Agent", agent: true, allowHooks: false }));
  await advance(30_000);
  await expect.poll(() => ask(paths.socket, { op: "list" })).toMatchObject({ ok: true, seats: [expect.objectContaining({ participantId: seat.participantId, left: true })] });
  expect(polls).toEqual([]);
});
