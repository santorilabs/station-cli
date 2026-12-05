// Room messages, and asks a wake brings for the agent, into a Claude Code
// session by each way in: its inbox and its hooks.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttp, type Server } from "node:http";
import { createServer as createNet, type Server as NetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, expect, it } from "vitest";

import { STOP_OUTPUT_BYTES } from "../src/codex.js";
import { ask } from "../src/daemon.js";
import { files } from "../src/home.js";
import { HOOK_PROTOCOL } from "../src/hooks.js";
import type { Seat } from "../src/seats.js";

const ROOM = "b0000000-0000-0000-0000-000000000001";
/** A room that was deleted: the relay answers 404 for it. */
const GONE = "b0000000-0000-0000-0000-00000000dead";
/** Another room the session has a seat in. */
const OTHER = "b0000000-0000-0000-0000-000000000002";
const clockPreload = `data:text/javascript,${encodeURIComponent(`
  import { mock } from "node:test";
  mock.timers.enable({ apis: ["setInterval"] });
  process.on("SIGUSR2", () => mock.timers.tick(30_000));
`)}`;

/** The same, with the daemon's clock too: SIGUSR1 moves it on 11 minutes, past a turn's hold on its hook. */
const clockAndDatePreload = `data:text/javascript,${encodeURIComponent(`
  import { mock } from "node:test";
  mock.timers.enable({ apis: ["setInterval", "Date"], now: Date.now() });
  process.on("SIGUSR2", () => mock.timers.tick(30_000));
  process.on("SIGUSR1", () => mock.timers.tick(11 * 60_000));
`)}`;

const fastWakePreload = `data:text/javascript,${encodeURIComponent(`
  const timer = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms, ...args) => timer(fn, ms === 25_000 || ms === 15_000 ? 300 : ms, ...args);
`)}`;

/** Both: the daemon's clock moves on a signal, and its hook wait (25 s) and wake retry (15 s) take 300 ms. */
const clockDateAndFastWakePreload = `data:text/javascript,${encodeURIComponent(`
  import { mock } from "node:test";
  mock.timers.enable({ apis: ["setInterval", "Date"], now: Date.now() });
  process.on("SIGUSR2", () => mock.timers.tick(30_000));
  process.on("SIGUSR1", () => mock.timers.tick(11 * 60_000));
  const timer = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms, ...args) => timer(fn, ms === 25_000 || ms === 15_000 ? 300 : ms, ...args);
`)}`;

let dir: string;
let daemon: ChildProcess | null = null;
let relay: Server | null = null;
let inbox: NetServer | null = null;
afterEach(async () => {
  if (daemon) {
    const exited = new Promise((resolve) => daemon!.once("exit", resolve));
    daemon.kill();
    await exited;
    daemon = null;
  }
  relay?.close();
  inbox?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

/** A daemon, a Claude Code session (this test process: its registry entry
 * and inbox) with a seat in the room, and a relay for it. `wake` hands
 * the daemon one ask for the agent. */
async function setup(allowHooks: boolean, seatRoom = ROOM, seatsOf: (seat: Seat) => Seat[] = (seat) => [seat], open = true, preload = clockPreload, socket = true, codex = false) {
  dir = mkdtempSync(join(tmpdir(), "st-reach-"));
  const home = join(dir, "station");
  const claude = join(dir, "claude");
  mkdirSync(join(claude, "sessions"), { recursive: true });
  mkdirSync(home, { recursive: true });

  const sessionId = randomUUID();
  const codexHome = join(dir, "codex-home");
  const bin = join(dir, "bin");
  const queued = join(dir, "queued");
  const closedWindow = join(dir, "closed-window");
  if (codex) {
    mkdirSync(bin);
    const fake = join(bin, "codex");
    writeFileSync(fake, `#!/bin/sh\nprintf '%s\\n' "$@" >> '${queued}'\nprintf 'Queued message test\\n'\n`, { mode: 0o755 });
    writeFileSync(join(bin, "lsof"), `#!/bin/sh\n[ -f '${closedWindow}' ] || echo 123\n`, { mode: 0o755 });
    writeFileSync(join(bin, "ps"), `#!/bin/sh\necho '${fake}'\n`, { mode: 0o755 });
  }
  const socketPath = join(dir, "inbox.sock");
  const got: unknown[] = [];
  inbox = createNet((socket) => {
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      let at;
      while ((at = buffer.indexOf("\n")) !== -1) {
        const frame = JSON.parse(buffer.slice(0, at));
        buffer = buffer.slice(at + 1);
        if (frame.type === "user") got.push(frame.message?.content);
      }
    });
  });
  await new Promise<void>((resolve) => inbox!.listen(socketPath, resolve));
  const procStart = execFileSync("ps", ["-o", "lstart=", "-p", String(process.pid)], { encoding: "utf8", env: { ...process.env, TZ: "UTC" } }).trim();
  if (open) writeFileSync(join(claude, "sessions", `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId, cwd: dir, ...(socket ? { messagingSocketPath: socketPath } : {}), peerProtocol: 1, procStart }));
  writeFileSync(join(claude, "sessions", `${process.pid}.k1.key`), JSON.stringify({ peerToken: "peer", procStart }), { mode: 0o600 });

  /** What the fake relay answers. */
  const state = { wake: false, quiet: codex, otherMessage: false, big: false, bodies: [] as string[], closeWhenQueued: false };
  /** While set, the room's next read of its messages waits for it. */
  const gate: { held: Promise<void> | null } = { held: null };
  const receipts: { waiting?: string | null; through?: number }[] = [];
  const answers: { outcome?: string; why?: string }[] = [];
  let wakesRead = 0;
  const message = { id: 4, board_id: ROOM, participant_id: "other", author: "Person", kind: "chat", body: "Check the build", created_at: new Date().toISOString(), to: null };
  const wake = { room: ROOM, room_title: "Room", message: 5, thread: 5, agent: { id: "agent-claude", kind: "claude-code", name: "Claude Code" }, install: "install-1", may_start: true, seat: "p1", from: "Person", text: "Fix the failing test." };
  relay = createHttp(async (req, res) => {
    const path = new URL(req.url!, "http://localhost").pathname;
    let raw = "";
    for await (const part of req) raw += part;
    res.setHeader("Content-Type", "application/json");
    if (path === `/${ROOM}/messages` && (state.big || state.bodies.length)) {
      const after = Number(new URL(req.url!, "http://localhost").searchParams.get("after"));
      const bodies = state.big ? ["A", "B", "C"].map((char) => char.repeat(4000)) : state.bodies;
      const big = bodies.map((body, index) => ({ ...message, id: 10 + index, body })).filter((one) => one.id > after);
      res.end(JSON.stringify({ messages: big, next_after: Math.max(after, 9 + bodies.length) }));
    } else if (path === `/${ROOM}/messages` && gate.held) {
      await gate.held;
      res.end(JSON.stringify({ messages: [message], next_after: 4 }));
    } else if (path === `/${ROOM}/messages`) {
      const after = Number(new URL(req.url!, "http://localhost").searchParams.get("after"));
      res.end(JSON.stringify({ ...(state.quiet || after >= 4 ? { messages: [], next_after: Math.max(after, 3) } : { messages: [message], next_after: 4 }) }));
    } else if (path === `/${OTHER}/messages`) {
      const after = Number(new URL(req.url!, "http://localhost").searchParams.get("after"));
      res.end(JSON.stringify({ ...(state.otherMessage && after < 6 ? { messages: [{ ...message, id: 6, board_id: OTHER, body: "Ship the other room" }], next_after: 6 } : { messages: [], next_after: Math.max(after, 3) }) }));
    } else if (path === `/${OTHER}/delivery`) {
      receipts.push({ ...JSON.parse(raw), room: OTHER } as never);
      res.end("{}");
    } else if (path === `/${ROOM}`) {
      res.end(JSON.stringify({ participants: [{ id: "other", kind: "person", name: "Person" }, { id: "p1", kind: "agent", name: "Claude Code" }], owner: null }));
    } else if (path === `/${OTHER}`) {
      res.end(JSON.stringify({ participants: [{ id: "p2", kind: "agent", name: "Claude Code" }], owner: null }));
    } else if (path.startsWith(`/${GONE}`)) {
      res.writeHead(404);
      res.end(JSON.stringify({ error: "No such room." }));
    } else if (path === `/${ROOM}/delivery`) {
      receipts.push(JSON.parse(raw));
      res.end("{}");
    } else if (path === "/cli/wakes" && req.method === "GET") {
      const wakes = state.wake ? [wake] : [];
      state.wake = false;
      if (wakes.length) wakesRead++;
      // A long poll with nothing in it: a moment, then empty.
      else await new Promise((resolve) => setTimeout(resolve, 200));
      res.end(JSON.stringify({ wakes, installs: [], held: [] }));
    } else if (path === "/cli/wakes" && req.method === "POST") {
      const answer = JSON.parse(raw);
      answers.push(answer);
      if (state.closeWhenQueued && answer.outcome === "queued") writeFileSync(closedWindow, "");
      res.end(JSON.stringify({ state: "sent" }));
    } else {
      res.writeHead(503);
      res.end("{}");
    }
  });
  await new Promise<void>((resolve) => relay!.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(relay.address() as { port: number }).port}`;

  const seat: Seat = { harness: "claude-code", sessionId, relayUrl: url, roomId: seatRoom, roomTitle: "Room", participantId: "p1", name: "Claude Code", via: "cli", roomToken: null, ownerSeat: "owner", after: 3, joinedAt: new Date().toISOString(), agentId: "agent-claude", cwd: dir };
  const all = seatsOf(codex ? { ...seat, name: "Codex", harness: "codex", codexHome } : seat);
  writeFileSync(files(home).seats, JSON.stringify(all));
  // Signed in with the person's computer sign-in, so the daemon reads wakes.
  writeFileSync(files(home).credentials, JSON.stringify({ relayUrl: url, token: "stc_signed_in", userId: "person", name: "Person", allowHooks }));
  const child = spawn(process.execPath, ["--import", preload, "--import", "tsx", join(import.meta.dirname, "../src/cli.ts"), "daemon"], {
    env: { ...process.env, STATION_HOME: home, CLAUDE_CONFIG_DIR: claude, ...(codex ? { PATH: `${bin}:${process.env.PATH}` } : {}) },
    stdio: "ignore",
  });
  daemon = child;
  await expect.poll(() => ask(files(home).socket, { op: "ping" }).then((r) => r.ok).catch(() => false), { timeout: 10_000 }).toBe(true);
  const record = (type: string, payload: object) => {
    const base = join(codexHome, "sessions", "2026", "01", "01");
    mkdirSync(base, { recursive: true });
    writeFileSync(join(base, `rollout-test-${sessionId}.jsonl`), JSON.stringify({ type, payload }) + "\n", { flag: "a" });
  };
  return {
    wake,
    home,
    sessionId,
    gate,
    state,
    got,
    receipts,
    record,
    queued: () => existsSync(queued) ? readFileSync(queued, "utf8") : "",
    reopenWindow: () => rmSync(closedWindow, { force: true }),
    answers,
    wakesRead: () => wakesRead,
    // The daemon's 30-second look at each seat, now.
    tick: () => child.kill("SIGUSR2"),
    // Eleven minutes on the daemon's clock (with clockAndDatePreload).
    later: () => child.kill("SIGUSR1"),
  };
}

const codexStep = (home: string, sessionId: string, event: "UserPromptSubmit" | "PostToolUse" | "Stop", stopHookActive = false) =>
  ask(files(home).socket, { op: "codexHook", v: HOOK_PROTOCOL, sessionId, event, turnId: "turn-1", stopHookActive });

it("lends Codex room messages during the turn and at Stop, without queuing either batch again", async () => {
  const { home, sessionId, state, tick, queued, receipts, record } = await setup(true, ROOM, (seat) => [seat, { ...seat, roomId: OTHER }], false, clockPreload, false, true);
  const acknowledge = (token: string) => ask(files(home).socket, { op: "hookRead", harness: "codex", v: HOOK_PROTOCOL, sessionId, token });
  record("event_msg", { type: "task_started", turn_id: "turn-1" });
  expect(await codexStep(home, sessionId, "UserPromptSubmit")).toEqual({ ok: true, text: null });
  state.quiet = false;
  const held = await codexStep(home, sessionId, "Stop");
  expect(held).toMatchObject({ ok: true, text: expect.stringContaining("Check the build"), token: expect.any(String) });
  expect(await codexStep(home, sessionId, "Stop")).toEqual({ ok: true, text: null });
  expect(receipts.filter((r) => r.through)).toEqual([]);
  if (!held.ok || !held.token || !held.text) throw new Error("Stop did not lend messages");
  await acknowledge(held.token);
  expect(receipts.filter((r) => r.through)).toEqual([]);
  record("response_item", { type: "message", role: "user", content: [
    { type: "input_text", text: '<hook_prompt hook_run_id="another-hook">More work.</hook_prompt>' },
    { type: "input_text", text: `<hook_prompt hook_run_id="stop:2:/home/me/.codex/hooks.json">${held.text}</hook_prompt>` },
  ] });
  expect(await codexStep(home, sessionId, "UserPromptSubmit")).toEqual({ ok: true, text: null });
  state.otherMessage = true;
  tick();
  await expect.poll(async () => {
    const batch = await codexStep(home, sessionId, "PostToolUse");
    if (!batch.ok || !batch.token) return null;
    await acknowledge(batch.token);
    return batch.text;
  }).toContain("Ship the other room");
  expect(await codexStep(home, sessionId, "Stop", true)).toEqual({ ok: true, text: null });
  tick();
  await expect.poll(() => receipts.filter((r) => r.through).map((r) => r.through)).toEqual([4, 6]);
  expect(queued()).toBe("");
}, 20_000);

it("does not acknowledge a Codex Stop spill preview and queues the original message instead", async () => {
  const { home, sessionId, state, tick, queued, receipts, record } = await setup(true, ROOM, (seat) => [seat], false, clockPreload, false, true);
  record("event_msg", { type: "task_started", turn_id: "turn-1" });
  await codexStep(home, sessionId, "UserPromptSubmit");
  state.quiet = false;
  const held = await codexStep(home, sessionId, "Stop");
  if (!held.ok || !held.text) throw new Error("Stop did not lend messages");
  record("response_item", { type: "message", role: "user", content: [
    { type: "input_text", text: `<hook_prompt hook_run_id="stop:2:/home/me/.codex/hooks.json">Warning: truncated output\n…\n${held.text}\n\nFull hook output saved to: /tmp/hook_outputs/${sessionId}/4b079be4-4517-4ee3-9c43-408eb7bc30be.txt</hook_prompt>` },
  ] });
  record("event_msg", { type: "task_complete", turn_id: "turn-1" });
  expect(await codexStep(home, sessionId, "Stop", true)).toEqual({ ok: true, text: null });
  expect(receipts.filter((r) => r.through)).toEqual([]);
  tick();
  await expect.poll(queued, { timeout: 5_000 }).toContain("Check the build");
  await expect.poll(() => receipts.filter((r) => r.through).map((r) => r.through)).toEqual([4]);
  expect(await codexStep(home, sessionId, "UserPromptSubmit")).toEqual({ ok: true, text: null });
}, 20_000);

it("keeps whole messages within Codex's Stop byte budget and queues the remainder", async () => {
  const { home, sessionId, state, tick, queued, receipts, record } = await setup(true, ROOM, (seat) => [seat], false, clockPreload, false, true);
  record("event_msg", { type: "task_started", turn_id: "turn-1" });
  await codexStep(home, sessionId, "UserPromptSubmit");
  const first = `First message ${"界".repeat(1800)}`;
  const rest = `Later message ${"語".repeat(1800)}`;
  state.bodies = [first, rest];
  const held = await codexStep(home, sessionId, "Stop");
  if (!held.ok || !held.text) throw new Error("Stop did not lend messages");
  expect(Buffer.byteLength(held.text)).toBeLessThanOrEqual(STOP_OUTPUT_BYTES);
  expect(held.text).toContain(first);
  expect(held.text).not.toContain("Later message");
  record("response_item", { type: "message", role: "user", content: [
    { type: "input_text", text: `<hook_prompt hook_run_id="stop:2:/home/me/.codex/hooks.json">${held.text}</hook_prompt>` },
  ] });
  expect(await codexStep(home, sessionId, "Stop", true)).toEqual({ ok: true, text: null });
  await expect.poll(() => receipts.filter((r) => r.through).map((r) => r.through)).toEqual([10]);
  expect(queued()).toBe("");
  record("event_msg", { type: "task_complete", turn_id: "turn-1" });
  tick();
  await expect.poll(queued, { timeout: 5_000 }).toContain(rest);
  expect(queued()).not.toContain("First message");
  await expect.poll(() => receipts.filter((r) => r.through).map((r) => r.through)).toEqual([10, 11]);
}, 20_000);

it("leaves a single message that cannot fit in a Codex Stop prompt for the idle queue", async () => {
  const { home, sessionId, state, tick, queued, receipts, record } = await setup(true, ROOM, (seat) => [seat], false, clockPreload, false, true);
  record("event_msg", { type: "task_started", turn_id: "turn-1" });
  await codexStep(home, sessionId, "UserPromptSubmit");
  const body = `A message that cannot fit ${"界".repeat(3400)}`;
  state.bodies = [body];
  expect(await codexStep(home, sessionId, "Stop")).toEqual({ ok: true, text: null });
  expect(receipts.filter((r) => r.through)).toEqual([]);
  record("event_msg", { type: "task_complete", turn_id: "turn-1" });
  tick();
  await expect.poll(queued, { timeout: 5_000 }).toContain(body);
  await expect.poll(() => receipts.filter((r) => r.through).map((r) => r.through)).toEqual([10]);
}, 20_000);

it("returns a vetoed Stop batch to the Codex queue exactly once", async () => {
  const { home, sessionId, state, tick, queued, receipts, record } = await setup(true, ROOM, (seat) => [seat], false, clockPreload, false, true);
  record("event_msg", { type: "task_started", turn_id: "turn-1" });
  expect(await codexStep(home, sessionId, "UserPromptSubmit")).toEqual({ ok: true, text: null });
  state.quiet = false;
  const held = await codexStep(home, sessionId, "Stop");
  expect(held).toMatchObject({ ok: true, text: expect.stringContaining("Check the build") });
  if (!held.ok || !held.text) throw new Error("Stop did not lend messages");
  record("response_item", { type: "message", role: "user", content: [{ type: "input_text", text: held.text }] });
  tick();
  expect(await codexStep(home, sessionId, "Stop")).toEqual({ ok: true, text: null });
  expect(receipts.filter((r) => r.through)).toEqual([]);
  expect(queued()).toBe("");
  record("event_msg", { type: "task_complete", turn_id: "turn-1" });
  await expect.poll(queued, { timeout: 5_000 }).toContain("Check the build");
  await expect.poll(() => receipts.filter((r) => r.through).map((r) => r.through)).toEqual([4]);
  expect(await codexStep(home, sessionId, "UserPromptSubmit")).toEqual({ ok: true, text: null });
  expect(queued().split("Check the build")).toHaveLength(2);
}, 20_000);

it("queues more than Codex takes at once as whole messages over several deliveries, each receipted for what it carried", async () => {
  const { state, tick, queued, receipts } = await setup(true, ROOM, (seat) => [seat], false, clockPreload, false, true);
  // Four messages of 5,000 characters: more than the 14,336 bytes one Codex delivery keeps.
  const bodies = ["First", "Second", "Third", "Fourth"].map((word) => `${word} message ${word[0].repeat(5000)}`);
  state.bodies = bodies;
  tick();
  await expect.poll(queued, { timeout: 10_000 }).toContain(bodies[3]);
  for (const body of bodies) expect(queued().split(body)).toHaveLength(2);
  expect(queued()).not.toContain("cut short");
  // No receipt says a message went in with a delivery that did not carry it.
  await expect.poll(() => receipts.filter((r) => r.through).map((r) => r.through).at(-1)).toBe(13);
  const delivered = receipts.filter((r) => r.through) as { through: number; messages: number[] }[];
  expect(delivered.length).toBeGreaterThan(1);
  expect(delivered[0].through).toBeLessThan(13);
  expect(delivered.flatMap((r) => r.messages)).toEqual([10, 11, 12, 13]);
}, 30_000);

it.each(["no hooks", "continued turn", "no rollout to confirm Stop"] as const)("keeps the Codex queue as fallback after %s", async (scenario) => {
  const { home, sessionId, state, tick, queued, receipts } = await setup(true, ROOM, (seat) => [seat], false, clockPreload, false, true);
  if (scenario !== "no hooks") {
    expect(await codexStep(home, sessionId, "UserPromptSubmit")).toEqual({ ok: true, text: null });
    state.quiet = false;
    expect(await codexStep(home, sessionId, "Stop", scenario === "continued turn")).toEqual({ ok: true, text: null });
  } else state.quiet = false;
  tick();
  await expect.poll(queued, { timeout: 5_000 }).toContain("Check the build");
  await expect.poll(() => receipts.filter((r) => r.through).map((r) => r.through), { timeout: 5_000 }).toEqual([4]);
  expect(await codexStep(home, sessionId, "UserPromptSubmit")).toEqual({ ok: true, text: null });
}, 20_000);

it("hands an ask from another room to an active Codex hook rather than the terminal queue", async () => {
  const { home, sessionId, wake, state, queued, answers, wakesRead } = await setup(true, OTHER, (seat) => [seat], false, clockPreload, false, true);
  wake.agent.kind = "codex";
  wake.seat = null as unknown as string;
  expect(await codexStep(home, sessionId, "UserPromptSubmit")).toEqual({ ok: true, text: null });
  state.wake = true;
  await expect.poll(wakesRead).toBe(1);
  let token: string | undefined;
  await expect.poll(async () => {
    const batch = await codexStep(home, sessionId, "PostToolUse");
    if (!batch.ok || !batch.token) return null;
    token = batch.token;
    return batch.text;
  }).toContain("Fix the failing test.");
  expect(answers).toEqual([]);
  await ask(files(home).socket, { op: "hookRead", harness: "codex", v: HOOK_PROTOCOL, sessionId, token: token! });
  await expect.poll(() => answers.map((answer) => answer.outcome)).toEqual(["started"]);
  expect(await codexStep(home, sessionId, "Stop")).toEqual({ ok: true, text: null });
  expect(queued()).toBe("");
}, 20_000);

it("does not lend an ask to a reopened Codex window after it fell back to a background run", async () => {
  const { home, sessionId, wake, state, answers, reopenWindow } = await setup(true, OTHER, (seat) => [seat], false, fastWakePreload, false, true);
  wake.agent.kind = "codex";
  wake.seat = null as unknown as string;
  expect(await codexStep(home, sessionId, "UserPromptSubmit")).toEqual({ ok: true, text: null });
  state.closeWhenQueued = true;
  state.wake = true;
  // The turn holds the ask for the hook (300 ms here), the queue takes it, the window closes and a retry (300 ms) fails:
  // well over expect.poll's default second on a slower machine.
  await expect.poll(() => answers, { timeout: 10_000 }).toMatchObject([
    { outcome: "queued" },
    { outcome: "failed", why: expect.stringContaining("could not take a seat in the room") },
  ]);
  reopenWindow();
  expect(await codexStep(home, sessionId, "PostToolUse")).toEqual({ ok: true, text: null });
}, 20_000);

it("puts an ask from another room into the open session when the room of its saved seat was deleted", async () => {
  const { state, got, answers, wake } = await setup(false, GONE);
  // The session has no seat in the ask's room: the wake is for the agent, and its last chat is this session.
  wake.seat = null as unknown as string;
  state.wake = true;
  await expect.poll(() => answers.map((a) => a.outcome), { timeout: 10_000 }).toContain("started");
  expect(got).toHaveLength(1);
}, 30_000);

it("puts an ask that waited for a hook into the inbox once the turn's hold on the hook ran out, and only there", async () => {
  const { home, sessionId, state, got, answers, later } = await setup(true, ROOM, (seat) => [seat], true, clockDateAndFastWakePreload);
  // A turn starts, so the ask waits for the session's hook. The turn is then interrupted: no Stop hook.
  expect(await ask(files(home).socket, { op: "hook", v: HOOK_PROTOCOL, sessionId, event: "UserPromptSubmit" })).toEqual({ ok: true, text: null });
  state.wake = true;
  await expect.poll(() => answers.map((a) => a.outcome), { timeout: 40_000 }).toContain("queued");
  expect(got).toEqual([]);
  // Ten minutes and more with no hook: the session is idle, and the next try uses its inbox.
  later();
  await expect.poll(() => answers.map((a) => a.outcome), { timeout: 40_000 }).toContain("started");
  expect(got.filter((one) => JSON.stringify(one).includes("Fix the failing test."))).toHaveLength(1);
  // A hook that runs after that does not get it a second time.
  const after = await ask(files(home).socket, { op: "hook", v: HOOK_PROTOCOL, sessionId, event: "UserPromptSubmit" });
  expect(JSON.stringify(after)).not.toContain("Fix the failing test.");
}, 120_000);

it("keeps an ask for the next hook when the hold ran out and the session has no inbox, and hands it over once", async () => {
  const { home, sessionId, state, answers, later } = await setup(true, ROOM, (seat) => [seat], true, clockDateAndFastWakePreload, false);
  expect(await ask(files(home).socket, { op: "hook", v: HOOK_PROTOCOL, sessionId, event: "UserPromptSubmit" })).toEqual({ ok: true, text: null });
  state.wake = true;
  await expect.poll(() => answers.map((a) => a.outcome), { timeout: 40_000 }).toContain("queued");
  // The turn's hold runs out; the next try finds no inbox to put it in.
  later();
  // The daemon tries again every 300 ms here (the preload) and finds no inbox.
  await new Promise((resolve) => setTimeout(resolve, 2_000));
  // The next turn's first hook gets it, once.
  const first = await ask(files(home).socket, { op: "hook", v: HOOK_PROTOCOL, sessionId, event: "UserPromptSubmit" });
  expect(first.ok && "text" in first ? (first.text ?? "").split("Fix the failing test.").length - 1 : 0).toBe(1);
  expect(await ask(files(home).socket, { op: "hookRead", v: HOOK_PROTOCOL, sessionId, token: (first as { token?: string }).token })).toEqual({ ok: true });
  await expect.poll(() => answers.map((a) => a.outcome), { timeout: 40_000 }).toContain("started");
  const again = await ask(files(home).socket, { op: "hook", v: HOOK_PROTOCOL, sessionId, event: "PostToolUse" });
  expect(JSON.stringify(again)).not.toContain("Fix the failing test.");
}, 150_000);

it("hands a waiting Stop hook every room's messages once, never marking one delivered that it did not get", async () => {
  const { home, sessionId, state, tick } = await setup(true, ROOM, (seat) => [seat, { ...seat, roomId: OTHER, participantId: "p2" }]);
  state.quiet = true;
  const hook = (op: "hookWait" | "hookRead" | "hook", more: Record<string, unknown> = {}) => ask(files(home).socket, { op, v: HOOK_PROTOCOL, sessionId, ...more } as never, 30_000) as Promise<{ ok: boolean; text?: string | null; token?: string; wait?: boolean }>;
  // The turn ended: the Stop hook waits with nothing new yet.
  const waiting = hook("hookWait");
  await new Promise((resolve) => setTimeout(resolve, 500));
  // Both rooms get a message, and the daemon's look pokes the waiting hook once per room.
  state.quiet = false;
  state.otherMessage = true;
  tick();
  const woke = await waiting;
  expect(woke.text).toBeTruthy();
  await hook("hookRead", { token: woke.token });
  // Whatever the wake did not carry comes at the next hook, so each message arrives once.
  const next = await hook("hook", { event: "UserPromptSubmit" });
  const all = `${woke.text ?? ""}\n${next.text ?? ""}`;
  expect(all.split("Check the build").length - 1).toBe(1);
  expect(all.split("Ship the other room").length - 1).toBe(1);
}, 60_000);

it("hands a hook nothing, and logs no failure, for a seat its session left while the hook read the room", async () => {
  const { home, sessionId, state, gate, tick } = await setup(true);
  const hook = (event: string) => ask(files(home).socket, { op: "hook", v: HOOK_PROTOCOL, sessionId, event } as never, 30_000);
  // In a turn: the daemon's look leaves the new message for the session's hook.
  expect(await hook("UserPromptSubmit")).toEqual({ ok: true, text: null });
  let release = () => {};
  gate.held = new Promise<void>((resolve) => (release = resolve));
  tick();
  await new Promise((resolve) => setTimeout(resolve, 500));
  const pulled = hook("PostToolUse");
  await new Promise((resolve) => setTimeout(resolve, 500));
  // station leave, while the hook's read of the room is under way.
  expect(await ask(files(home).socket, { op: "drop", sessionId, roomId: ROOM })).toMatchObject({ ok: true });
  release();
  expect(await pulled).toEqual({ ok: true, text: null });
  const logged = (() => {
    try {
      return readFileSync(files(home).log, "utf8");
    } catch {
      return "";
    }
  })();
  expect(logged).not.toContain("hook read failed");
}, 30_000);

it("hands a hook whole messages up to its limit, and moves the seat only past those", async () => {
  const { home, sessionId, state, receipts, tick } = await setup(true);
  state.big = true;
  const hook = (op: "hook" | "hookRead", more: Record<string, unknown>) => ask(files(home).socket, { op, v: HOOK_PROTOCOL, sessionId, ...more } as never, 30_000) as Promise<{ ok: boolean; text?: string | null; token?: string }>;
  expect(await hook("hook", { event: "UserPromptSubmit" })).toEqual({ ok: true, text: null });
  // Three messages of 4,000 characters each are more than one hook's text.
  tick();
  await new Promise((resolve) => setTimeout(resolve, 500));
  const first = await hook("hook", { event: "PostToolUse" });
  expect(first.text).toContain("A".repeat(4000));
  expect(first.text).not.toContain("BBBB");
  expect(first.text).not.toContain("Cut here");
  await hook("hookRead", { token: first.token });
  await expect.poll(() => receipts.find((one) => one.through !== undefined), { timeout: 5_000 }).toMatchObject({ through: 10, messages: [10] });
  // The rest comes whole on the next steps.
  let rest = "";
  for (let step = 0; step < 3 && !rest.includes("C".repeat(4000)); step++) {
    const next = await hook("hook", { event: "PostToolUse" });
    rest += next.text ?? "";
    if (next.token) await hook("hookRead", { token: next.token });
  }
  expect(rest).toContain("B".repeat(4000));
  expect(rest).toContain("C".repeat(4000));
  expect(rest).not.toContain("Cut here");
}, 30_000);

it("leaves a new turn's messages to its step hooks while the last turn's Stop hook still waits", async () => {
  const { home, sessionId, state, receipts, tick } = await setup(true);
  state.quiet = true;
  const hook = (op: "hook" | "hookRead" | "hookWait", more: Record<string, unknown> = {}) => ask(files(home).socket, { op, v: HOOK_PROTOCOL, sessionId, ...more } as never, 30_000) as Promise<{ ok: boolean; text?: string | null; token?: string; wait?: boolean }>;
  // The turn ended: its Stop hook waits in the background.
  void hook("hookWait").catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 300));
  // The person types: a new turn starts. The old Stop hook asks again, as it does every 25 seconds.
  expect(await hook("hook", { event: "UserPromptSubmit" })).toEqual({ ok: true, text: null });
  const again = hook("hookWait", { again: true });
  await new Promise((resolve) => setTimeout(resolve, 300));
  // A message comes mid-turn.
  state.quiet = false;
  tick();
  const early = await Promise.race([again, new Promise((resolve) => setTimeout(() => resolve("still waiting"), 1_500))]);
  expect(early).toBe("still waiting");
  // The next step's hook hands it over, as mid-task.
  const step = await hook("hook", { event: "PostToolUse" });
  expect(step.text).toContain("Check the build");
  await hook("hookRead", { token: step.token });
  await expect.poll(() => receipts.find((one) => one.through !== undefined), { timeout: 5_000 }).toMatchObject({ through: 4, how: "mid_task" });
}, 30_000);

it("leaves a seat its session took before hooks were allowed to station wait", async () => {
  // A Claude Code session with no inbox joined before sign-in: a shell seat under its own session id.
  const { home, sessionId, tick } = await setup(true, ROOM, (seat) => [{ ...seat, harness: "shell" }], true, clockPreload, false);
  const hook = (event: string) => ask(files(home).socket, { op: "hook", v: HOOK_PROTOCOL, sessionId, event } as never, 30_000) as Promise<{ ok: boolean; text?: string | null }>;
  expect(await hook("UserPromptSubmit")).toEqual({ ok: true, text: null });
  tick();
  await new Promise((resolve) => setTimeout(resolve, 500));
  expect(await hook("PostToolUse")).toEqual({ ok: true, text: null });
}, 30_000);

/** A Claude Code profile apart from the daemon's, with this session's registry entry: `pid` a live
 * process (this test's) or one that is gone, as Claude Code killed with -9 leaves it. */
function otherProfile(sessionId: string, pid: number, inbox = false): string {
  const profile = join(dir, "profile-b");
  mkdirSync(join(profile, "sessions"), { recursive: true });
  const procStart = execFileSync("ps", ["-o", "lstart=", "-p", String(process.pid)], { encoding: "utf8", env: { ...process.env, TZ: "UTC" } }).trim();
  writeFileSync(join(profile, "sessions", `${pid}.json`), JSON.stringify({ pid, sessionId, cwd: dir, peerProtocol: 1, procStart, ...(inbox ? { messagingSocketPath: join(dir, "inbox.sock") } : {}) }));
  if (inbox) writeFileSync(join(profile, "sessions", `${pid}.k1.key`), JSON.stringify({ peerToken: "peer", procStart }), { mode: 0o600 });
  return profile;
}

/** Hook asks for a session under `configDir`, and the daemon's 30-second look `n` times, 30 seconds apart on its clock. */
function hooksFor(home: string, sessionId: string, configDir: string, tick: () => void) {
  return {
    hook: (event: string) => ask(files(home).socket, { op: "hook", v: HOOK_PROTOCOL, sessionId, event, configDir } as never, 30_000) as Promise<{ ok: boolean; text?: string | null }>,
    ticks: async (n: number) => {
      for (let i = 0; i < n; i++) {
        tick();
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
    },
  };
}

it("keeps the seat of a session that runs under another Claude Code profile, found in that profile", async () => {
  const { home, sessionId, state, tick } = await setup(true, ROOM, (seat) => [seat], false, clockAndDatePreload, false);
  const { hook, ticks } = hooksFor(home, sessionId, otherProfile(sessionId, process.pid), tick);
  state.quiet = true;
  expect(await hook("UserPromptSubmit")).toEqual({ ok: true, text: null });
  // Three minutes on the daemon's clock: past the two a session may be missing for.
  await ticks(6);
  state.quiet = false;
  await ticks(1);
  expect((await hook("PostToolUse")).text).toContain("Check the build");
}, 30_000);

it("keeps the seat of a session with no hooks that joined under another Claude Code profile, and puts its messages and an ask into it", async () => {
  // The seat says which profile its session runs under (its join wrote it); the daemon's own has no entry for it.
  const { home, sessionId, state, got, receipts, answers, tick } = await setup(false, ROOM, (seat) => [{ ...seat, claudeHome: join(dir, "profile-b") }], false, clockAndDatePreload);
  otherProfile(sessionId, process.pid, true);
  const { ticks } = hooksFor(home, sessionId, "", tick);
  state.quiet = true;
  // Three minutes on the daemon's clock: past the two a session may be missing for.
  await ticks(6);
  expect((await ask(files(home).socket, { op: "list" })).seats?.map((seat) => seat.left ?? false)).toEqual([false]);
  state.quiet = false;
  await ticks(1);
  await expect.poll(() => got.length, { timeout: 10_000 }).toBe(1);
  expect(receipts.map((one) => one.waiting ?? "").filter((why) => /not open|not running/.test(why))).toEqual([]);
  // An ask to the agent goes into that open window: nothing is started for it.
  state.wake = true;
  await expect.poll(() => answers.map((answer) => answer.outcome), { timeout: 20_000 }).toEqual(["started"]);
  expect(got).toHaveLength(2);
}, 60_000);

it("drops the seat of a killed session whose Stop hook still asks, and reports nothing delivered after", async () => {
  // Claude Code killed with -9: its registry entry stays, its process is gone, its Stop hook runs on.
  const { home, sessionId, state, receipts, tick } = await setup(true, ROOM, (seat) => [seat], false, clockAndDatePreload, false);
  const { hook, ticks } = hooksFor(home, sessionId, otherProfile(sessionId, 2 ** 22 + 1), tick);
  state.quiet = true;
  expect(await hook("UserPromptSubmit")).toEqual({ ok: true, text: null });
  for (let i = 0; i < 3; i++) {
    await ticks(2);
    await hook("PostToolUse");
  }
  state.quiet = false;
  await ticks(1);
  expect(await hook("PostToolUse")).toEqual({ ok: true, text: null });
  await new Promise((resolve) => setTimeout(resolve, 500));
  expect(receipts.filter((one) => one.through !== undefined)).toEqual([]);
}, 30_000);

it("hands a hook its session's messages when the daemon runs under another Claude Code profile", async () => {
  // The daemon's CLAUDE_CONFIG_DIR has no entry for the session: the hook's session id still finds its seat.
  const { home, sessionId, tick } = await setup(true, ROOM, (seat) => [seat], false, clockPreload, false);
  const hook = (event: string) => ask(files(home).socket, { op: "hook", v: HOOK_PROTOCOL, sessionId, event } as never, 30_000) as Promise<{ ok: boolean; text?: string | null }>;
  expect(await hook("UserPromptSubmit")).toEqual({ ok: true, text: null });
  tick();
  await new Promise((resolve) => setTimeout(resolve, 500));
  expect((await hook("PostToolUse")).text).toContain("Check the build");
}, 30_000);
