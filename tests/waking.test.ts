import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { files, writeJson } from "../src/home.js";
import type { Seat } from "../src/seats.js";
import { startedSession } from "../src/sessions.js";
import { claudeArgs, codexArgs, loadStarts, planFor, startAgent, startedSessionId, startPrompt, type Started, type Wake } from "../src/starts.js";
import { createWaking } from "../src/waking.js";
import { lastFolder as lastClaudeFolder } from "../src/claude.js";
import { lastFolder, rolloutPath, threadIdle } from "../src/codex.js";

// The daemon is the local install of the person's Claude Code and Codex.
// For each wake the relay sends it, it puts the ask into an open window of
// the agent, says the agent is out of usage, or starts the agent with no
// window open, and tells the relay which (POST /cli/wakes).

const RELAY = "http://relay.test";
let home: string;
let work: string;
let sent: { path: string; body: Record<string, unknown> }[];

const wake = (over: Partial<Wake> = {}): Wake => ({ room: "room-1", room_title: "Fix", message: 12, thread: 12, agent: { id: "agent-codex", kind: "codex", name: "Codex" }, install: "install-1", from: "Claude Code · web", text: "Fix the failing test.", ...over });
const seat = (over: Partial<Seat> = {}): Seat => ({ harness: "codex", sessionId: "thread-1", relayUrl: RELAY, roomId: "room-1", roomTitle: "Fix", participantId: "seat-1", name: "Codex · work", via: "cli", roomToken: null, ownerSeat: null, after: 0, joinedAt: "2026-11-21T00:00:00Z", agentId: "agent-codex", cwd: "", left: true, ...over });

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "station-waking-"));
  work = mkdtempSync(join(tmpdir(), "station-work-"));
  writeJson(join(home, "credentials.json"), { relayUrl: RELAY, token: "stc_test", userId: "u1", name: "Lee" });
  sent = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    sent.push({ path: url.replace(RELAY, ""), body: init.body ? JSON.parse(String(init.body)) : {} });
    return new Response(JSON.stringify({ state: "ok" }), { status: 200, headers: { "Content-Type": "application/json" } });
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(home, { recursive: true, force: true });
  rmSync(work, { recursive: true, force: true });
});

const outcomes = () => sent.filter((one) => one.path === "/cli/wakes").map((one) => [one.body.outcome, one.body.why ?? null]);

function waking(seats: Seat[], over: Partial<Parameters<typeof createWaking>[0]> = {}) {
  const joined: string[] = [];
  const left: string[] = [];
  const made = createWaking({
    home,
    log: () => {},
    seats: () => seats,
    join: async (session) => {
      joined.push(`${session.id} ${session.host}`);
      return seat({ sessionId: session.id, harness: "shell", left: false });
    },
    leave: (one) => void left.push(one.sessionId),
    limitOf: () => null,
    signIn: async () => ({ token: "sta_agent-sign-in" }),
    // Never this computer's own Codex threads.
    ownFolder: () => null,
    // Every chat a test names is still there to resume, unless the test says otherwise.
    hasChat: () => true,
    ...over,
  });
  return { made, joined, left };
}

describe("a wake on this computer", () => {
  it("starts the agent with no window open, in the folder it last worked in, as the agent's seat there that no session holds, and resumes that thread next time", async () => {
    const runs: Started[] = [];
    let tokenFile = "";
    // A shell's seat of the agent (no chat window of its own): a run of its own.
    const { made, joined, left } = waking([seat({ cwd: work, harness: "shell" })], {
      start: async (plan, _wake, _relay, server, options) => {
        runs.push(plan);
        expect(server.env.STATION_STARTED).toBe(`codex:${plan.session}`);
        // The agent's own sign-in, never the computer's, in a file only this user reads:
        // the server's env goes into the agent's command line, which anyone on the computer can list.
        expect(JSON.stringify(server.env)).not.toMatch(/sta_|stc_/);
        expect(readFileSync(server.env.STATION_AGENT_TOKEN_FILE, "utf8")).toBe("sta_agent-sign-in");
        expect(statSync(server.env.STATION_AGENT_TOKEN_FILE).mode & 0o077).toBe(0);
        tokenFile = server.env.STATION_AGENT_TOKEN_FILE;
        options?.onStart?.();
        return { code: 0, why: "", limit: null, resume: "codex-thread-9" };
      },
    });
    await made.handle({ relayUrl: RELAY, token: "stc_test", userId: "u1", name: "Lee" }, wake());
    expect(existsSync(tokenFile)).toBe(false);
    // One agent, one presence: the run acts as the agent's seat in the room (an ended codex exec's).
    expect(runs).toEqual([{ kind: "codex", session: "thread-1", cwd: work, resume: null }]);
    expect(joined).toEqual(["thread-1 codex"]);
    expect(left).toEqual(["thread-1"]);
    expect(outcomes()).toEqual([["started", null]]);
    expect(loadStarts(home)["agent-codex:room-1"].resume).toBe("codex-thread-9");
    await made.handle({ relayUrl: RELAY, token: "stc_test", userId: "u1", name: "Lee" }, wake({ message: 13 }));
    expect(runs[1].resume).toBe("codex-thread-9");
  });

  // Invariant 12 (A8): someone else's ask never starts a run; it goes only into a window open now.
  it("never starts the agent for someone else's ask, and puts it into a window open now", async () => {
    const start = vi.fn();
    const { made, joined } = waking([seat({ cwd: work })], { start });
    await made.handle({ relayUrl: RELAY, token: "stc_test", userId: "u1", name: "Lee" }, wake({ may_start: false }));
    expect(start).not.toHaveBeenCalled();
    expect(joined).toEqual([]);
    const [failed] = outcomes();
    expect(failed[0]).toBe("failed");
    expect(failed[1]).toContain("Codex");
    expect(failed[1]).toMatch(/no window.*open/i);

    sent = [];
    const delivered: string[] = [];
    const { made: open } = waking([seat({ cwd: work, left: false })], { start, isOpen: () => true, deliver: async (chat) => (delivered.push(chat.sessionId), { kind: "delivered" }) });
    await open.handle({ relayUrl: RELAY, token: "stc_test", userId: "u1", name: "Lee" }, wake({ may_start: false, message: 13 }));
    expect(start).not.toHaveBeenCalled();
    expect(delivered).toEqual(["thread-1"]);
    expect(outcomes()).toEqual([["started", null]]);
  });

  it("says the agent is out of usage instead of starting it", async () => {
    const start = vi.fn();
    const { made, joined } = waking([seat({ harness: "claude-code", sessionId: "claude-1", agentId: "agent-claude", cwd: work })], {
      start,
      limitOf: () => ({ state: "out", window: "seven_day", resetsAt: 1795716000, switchModel: false, seenAt: null, text: null }),
    });
    await made.handle({ relayUrl: RELAY, token: "stc_test", userId: "u1", name: "Lee" }, wake({ agent: { id: "agent-claude", kind: "claude-code", name: "Claude Code" } }));
    expect(start).not.toHaveBeenCalled();
    expect(joined).toEqual([]);
    const [out] = outcomes();
    expect(out[0]).toBe("out");
    expect(out[1]).toContain("Claude Code");
    expect(out[1]).toMatch(/weekly/i);
    expect(out[1]).toContain("2026-11-26 18:00 UTC");
  });

  // Message 14959: the person's Codex had an install here from a window that
  // had since let go, and no `station add` here. Station failed "knows no folder".
  it("starts the agent with no folder known here where it last worked by its own records, else in a folder of Station's", async () => {
    const runs: Started[] = [];
    const start = async (plan: Started, _w: Wake, _r: string, _s: unknown, o?: { onStart?: () => void }) => (runs.push(plan), o?.onStart?.(), { code: 0, why: "", limit: null, resume: null });
    const { made } = waking([], { start, ownFolder: () => work });
    await made.handle({ relayUrl: RELAY, token: "stc_test", userId: "u1", name: "Lee" }, wake());
    expect(runs.map((plan) => plan.cwd)).toEqual([work]);

    const { made: never } = waking([], { start, ownFolder: () => join(work, "deleted") });
    await never.handle({ relayUrl: RELAY, token: "stc_test", userId: "u1", name: "Lee" }, wake({ room: "room-2", message: 20 }));
    expect(runs[1].cwd).toBe(join(home, "work", "codex"));
    expect(existsSync(runs[1].cwd)).toBe(true);
    expect(outcomes()).toEqual([["started", null], ["started", null]]);
  });

  it("finds the folder Claude Code worked in last from its newest transcript that still has its folder", () => {
    const claude = mkdtempSync(join(tmpdir(), "station-claude-"));
    const transcript = (project: string, name: string, lines: object[], seconds: number) => {
      mkdirSync(join(claude, "projects", project), { recursive: true });
      const path = join(claude, "projects", project, name);
      writeFileSync(path, lines.map((line) => JSON.stringify(line)).join("\n") + "\n");
      utimesSync(path, seconds, seconds);
    };
    expect(lastClaudeFolder(claude)).toBeNull();
    // A summary line has no folder: the first line that names one counts.
    transcript("-old", "a.jsonl", [{ type: "summary", summary: "Earlier work" }, { type: "user", cwd: work }], 1_000);
    transcript("-gone", "b.jsonl", [{ type: "user", cwd: join(work, "gone") }], 2_000);
    expect(lastClaudeFolder(claude)).toBe(work);
    transcript("-new", "c.jsonl", [{ type: "user", cwd: home }], 3_000);
    expect(lastClaudeFolder(claude)).toBe(home);
    // Not a transcript: left alone.
    writeFileSync(join(claude, "projects", "-new", "notes.txt"), JSON.stringify({ cwd: work }));
    utimesSync(join(claude, "projects", "-new", "notes.txt"), 9_000, 9_000);
    expect(lastClaudeFolder(claude)).toBe(home);
    rmSync(claude, { recursive: true, force: true });
  });

  it("finds the folder Codex worked in last from its newest thread that still has its folder", () => {
    const codex = mkdtempSync(join(tmpdir(), "station-codex-"));
    const rollout = (day: string, name: string, cwd: string) => {
      mkdirSync(join(codex, "sessions", day), { recursive: true });
      writeFileSync(join(codex, "sessions", day, name), `${JSON.stringify({ type: "session_meta", payload: { cwd } })}\n`);
    };
    const at = (day: string, name: string, seconds: number) => utimesSync(join(codex, "sessions", day, name), seconds, seconds);
    expect(lastFolder(codex)).toBeNull();
    rollout("2026/11/20", "rollout-2026-11-20T10-00-00-a.jsonl", work);
    rollout("2026/11/26", "rollout-2026-11-26T09-00-00-b.jsonl", join(work, "gone"));
    at("2026/11/20", "rollout-2026-11-20T10-00-00-a.jsonl", 1_000);
    at("2026/11/26", "rollout-2026-11-26T09-00-00-b.jsonl", 2_000);
    expect(lastFolder(codex)).toBe(work);
    rollout("2026/11/26", "rollout-2026-11-26T10-00-00-c.jsonl", home);
    at("2026/11/26", "rollout-2026-11-26T10-00-00-c.jsonl", 3_000);
    expect(lastFolder(codex)).toBe(home);
    // An older chat resumed today writes to its old rollout: it is the one worked in last.
    at("2026/11/20", "rollout-2026-11-20T10-00-00-a.jsonl", 4_000);
    expect(lastFolder(codex)).toBe(work);
    rmSync(codex, { recursive: true, force: true });
  });

  it("reads past a file that sits where Codex keeps a year, a month or a day of threads", () => {
    const codex = mkdtempSync(join(tmpdir(), "station-codex-"));
    const thread = "019a0000-0000-7000-8000-000000000001";
    mkdirSync(join(codex, "sessions", "2026", "10", "30"), { recursive: true });
    mkdirSync(join(codex, "sessions", "2026", "11", "02"), { recursive: true });
    const rollout = join(codex, "sessions", "2026", "10", "30", `rollout-2026-10-30T10-00-00-${thread}.jsonl`);
    writeFileSync(rollout, [{ type: "session_meta", payload: { cwd: work } }, { type: "event_msg", payload: { type: "task_started" } }, { type: "event_msg", payload: { type: "task_complete" } }].map((line) => JSON.stringify(line)).join("\n"));
    // What Finder leaves in a folder a person opened: it sorts after every month, so a thread from an earlier month is looked for past it.
    for (const folder of [["sessions"], ["sessions", "2026"], ["sessions", "2026", "11"]]) writeFileSync(join(codex, ...folder, ".DS_Store"), "");
    expect(rolloutPath(codex, thread)).toBe(rollout);
    // The daemon asks this from a timer and before it reads a room, where a throw ends it.
    expect(threadIdle(codex, thread)).toBe(true);
    expect(rolloutPath(codex, "019a0000-0000-7000-8000-00000000dead")).toBeNull();
    expect(lastFolder(codex)).toBe(work);
    rmSync(codex, { recursive: true, force: true });
  });

  it("starts a run of its own when the last chat's folder is gone, and keeps it for next time", async () => {
    const runs: Started[] = [];
    const start = async (plan: Started, _w: Wake, _r: string, _s: unknown, o?: { onStart?: () => void }) => (runs.push(plan), o?.onStart?.(), { code: 0, why: "", limit: null, resume: "t-new" });
    // A closed Codex window whose worktree was removed.
    const { made } = waking([seat({ cwd: join(work, "removed-worktree") })], { start, ownFolder: () => work });
    await made.handle({ relayUrl: RELAY, token: "stc_test", userId: "u1", name: "Lee" }, wake());
    expect(runs).toEqual([{ kind: "codex", session: "thread-1", cwd: work, resume: null }]);
    expect(loadStarts(home)["agent-codex:room-1"]).toMatchObject({ cwd: work, resume: "t-new" });
  });

  it("fails, saying why, when the run stops early, and passes on a limit a run hit", async () => {
    sent = [];
    const { made: again } = waking([seat({ cwd: work })], { start: async (_p, _w, _r, _s, o) => (o?.onStart?.(), { code: 1, why: "codex stopped with code 1: boom", limit: null, resume: null }) });
    await again.handle({ relayUrl: RELAY, token: "stc_test", userId: "u1", name: "Lee" }, wake());
    expect(outcomes()).toEqual([["started", null], ["failed", "codex stopped with code 1: boom"]]);

    sent = [];
    const { made: limited } = waking([seat({ cwd: work })], { start: async () => ({ code: 1, why: "x", limit: { state: "out", window: null, resetsAt: null, switchModel: false, seenAt: null, text: null }, resume: null }) });
    await limited.handle({ relayUrl: RELAY, token: "stc_test", userId: "u1", name: "Lee" }, wake());
    expect(outcomes()).toEqual([["out", "Codex ran out of its limit"]]);
  });

  it("cannot start an agent kind this computer does not run", async () => {
    const { made } = waking([]);
    await made.handle({ relayUrl: RELAY, token: "stc_test", userId: "u1", name: "Lee" }, wake({ agent: { id: "a", kind: "devin", name: "Devin" } }));
    expect(outcomes()).toEqual([["failed", "this computer cannot start Devin"]]);
  });

  it("stays up for an install that is on", async () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ wakes: [], installs: [{ id: "i", agent: "a", kind: "codex", name: "Codex", on: true }] }), { status: 200, headers: { "Content-Type": "application/json" } }));
    const { made } = waking([]);
    expect(made.installsOn()).toBe(false);
    await made.once(0);
    expect(made.installsOn()).toBe(true);
  });
});

describe("starting an agent", () => {
  const server = { command: ["/usr/bin/node", "/opt/station/cli.js", "mcp"], env: { STATION_STARTED: "codex:started-1", STATION_HOME: "/tmp/h" } };
  const plan: Started = { kind: "codex", session: "started-1", cwd: "/tmp/w", resume: null };

  it("reads a join request as news, not a task or a room to join", () => {
    const text = 'Sam asks to join "Design review". Tell your person and share this link: https://station.site/b/room-1?card=request-1';
    const notice = wake({ join_request: true, text });
    expect(startPrompt(notice, RELAY)).toBe(text);
    expect(startPrompt(notice, RELAY, false)).toBe(text);
  });

  // Nov 23-24: Grok's "done" replies came into Claude Code as new jobs with take and done steps.
  it("tells the agent the message, to take it only if it is work it will do, then each step, with the room link once", () => {
    const prompt = startPrompt(wake(), RELAY);
    expect(prompt.split("http://relay.test/room-1")).toHaveLength(2);
    expect(prompt).toContain("Message 12");
    expect(prompt).toContain("Claude Code · web");
    expect(prompt).toContain("Fix the failing test.");
    expect(prompt).toMatch(/do not take it/i);
    expect(prompt.indexOf("do not take it")).toBeLessThan(prompt.indexOf('"task.take"'));
    expect(prompt.indexOf("Fix the failing test.")).toBeLessThan(prompt.indexOf('"task.take"'));
    expect(prompt).toContain('"task.take"');
    expect(prompt).toContain('{"message": 12}');
    expect(prompt).toContain("reply_to 12");
    // Its reply is the result: it is asked for no id it was never shown.
    expect(prompt).toContain('"task.done"');
    expect(prompt).toMatch(/takes your reply as the result/i);
    expect(prompt).not.toContain('"result"');
    expect(prompt.split("\n").at(-1)).toMatch(/starts you again/i);
    expect(startPrompt(wake(), RELAY, false)).not.toContain("Then stop.");
  });

  it("runs codex exec with Station's tools as the started session, in the workspace sandbox, resuming its thread", () => {
    const args = codexArgs(plan, server, "do it");
    expect(args.slice(0, 3)).toEqual(["exec", "--json", "--skip-git-repo-check"]);
    expect(args).toContain('mcp_servers.station.command="/usr/bin/node"');
    expect(args).toContain('mcp_servers.station.args=["/opt/station/cli.js", "mcp"]');
    expect(args).toContain('mcp_servers.station.env={STATION_STARTED="codex:started-1", STATION_HOME="/tmp/h"}');
    expect(args).toContain('sandbox_mode="workspace-write"');
    expect(args).toContain('mcp_servers.station.default_tools_approval_mode="approve"');
    expect(args.at(-1)).toBe("do it");
    expect(codexArgs({ ...plan, resume: "t-9" }, server, "do it").slice(0, 2)).toEqual(["exec", "resume"]);
    expect(codexArgs({ ...plan, resume: "t-9" }, server, "do it").at(-2)).toBe("t-9");
  });

  it("runs claude -p in a session it names, with only Station's tools and file edits allowed", () => {
    const args = claudeArgs({ ...plan, kind: "claude-code" }, server, "do it", "11111111-1111-1111-1111-111111111111");
    expect(args.slice(0, 3)).toEqual(["-p", "--session-id", "11111111-1111-1111-1111-111111111111"]);
    expect(JSON.parse(args[args.indexOf("--mcp-config") + 1])).toEqual({ mcpServers: { station: { command: "/usr/bin/node", args: ["/opt/station/cli.js", "mcp"], env: server.env } } });
    expect(args).toContain("--strict-mcp-config");
    expect(args[args.indexOf("--permission-mode") + 1]).toBe("acceptEdits");
    expect(args[args.indexOf("--allowedTools") + 1]).toBe("mcp__station");
    // --allowedTools takes many values (claude 2.1.332 read the prompt as one): the prompt comes after --.
    expect(args.slice(args.indexOf("--allowedTools"))).toEqual(["--allowedTools", "mcp__station", "--", "do it"]);
    expect(claudeArgs({ ...plan, kind: "claude-code" }, server, "-- a prompt that starts with dashes", "x").slice(-2)).toEqual(["--", "-- a prompt that starts with dashes"]);
    expect(claudeArgs({ ...plan, kind: "claude-code", resume: "s-1" }, server, "do it", "x").slice(0, 3)).toEqual(["-p", "--resume", "s-1"]);
  });

  it("plans a start in the agent's last folder, or the room's earlier one", () => {
    expect(planFor(home, wake(), "codex", work)).toEqual({ kind: "codex", session: startedSessionId("agent-codex", "room-1"), cwd: work, resume: null });
    expect(startedSessionId("agent-codex", "room-1")).toBe(startedSessionId("agent-codex", "room-1"));
    expect(startedSessionId("agent-codex", "room-2")).not.toBe(startedSessionId("agent-codex", "room-1"));
  });

  it("is a session of the agent it was started as", () => {
    expect(startedSession({ STATION_STARTED: "codex:started-1" }, "/tmp/w")).toEqual({ harness: "shell", id: "started-1", cwd: "/tmp/w", name: null, why: null, host: "codex" });
    expect(startedSession({ STATION_STARTED: "devin:x" }, "/tmp/w")).toBeNull();
    expect(startedSession({}, "/tmp/w")).toBeNull();
  });

  it("starts a real program with the ask, never passing an API key, and reads the Codex thread it ran in", async () => {
    const bin = mkdtempSync(join(tmpdir(), "station-bin-"));
    const fake = join(bin, "codex");
    writeFileSync(fake, `#!/bin/sh\nprintf '%s' "$ANTHROPIC_API_KEY" > "${bin}/key"\nprintf '%s' "$STATION_STARTED" > "${bin}/started"\necho '{"type":"thread.started","thread_id":"t-42"}'\nexit 0\n`);
    chmodSync(fake, 0o755);
    const started = vi.fn();
    const end = await startAgent({ ...plan, cwd: work }, wake(), RELAY, server, { env: { PATH: bin, ANTHROPIC_API_KEY: "sk-secret" }, onStart: started });
    expect(end).toEqual({ code: 0, why: "", limit: null, resume: "t-42" });
    expect(started).toHaveBeenCalledOnce();
    expect(readFileSync(join(bin, "key"), "utf8")).toBe("");
    expect(readFileSync(join(bin, "started"), "utf8")).toBe("codex:started-1");
    rmSync(bin, { recursive: true, force: true });
  });

  it("starts Codex from the Codex app when no codex is on PATH", async () => {
    // A HOME of its own: the app in ~/Applications is found before any real one in /Applications.
    const fakeHome = mkdtempSync(join(tmpdir(), "station-home-"));
    const resources = join(fakeHome, "Applications/Codex.app/Contents/Resources");
    mkdirSync(resources, { recursive: true });
    writeFileSync(join(resources, "codex"), `#!/bin/sh\nprintf '%s' "$1" > "${fakeHome}/ran"\necho '{"type":"thread.started","thread_id":"t-app"}'\nexit 0\n`, { mode: 0o755 });
    const end = await startAgent({ ...plan, cwd: work }, wake(), RELAY, server, { env: { PATH: "/nonexistent", HOME: fakeHome } });
    expect(end).toEqual({ code: 0, why: "", limit: null, resume: "t-app" });
    expect(readFileSync(join(fakeHome, "ran"), "utf8")).toBe("exec");
    rmSync(fakeHome, { recursive: true, force: true });
  });

  it("says so when the agent is not on this computer", async () => {
    const empty = mkdtempSync(join(tmpdir(), "station-home-"));
    const end = await startAgent({ ...plan, kind: "claude-code", cwd: work }, wake(), RELAY, server, { env: { PATH: "/nonexistent", HOME: empty } });
    expect(end.why).toContain("claude");
    expect(end.why).toMatch(/not on PATH/i);
    rmSync(empty, { recursive: true, force: true });
  });
});

describe("an agent's own sign-in", () => {
  it("is what the CLI acts with when the daemon started the agent, never the computer's", async () => {
    const { readCredentials } = await import("../src/home.js");
    expect(readCredentials(home, { STATION_AGENT_TOKEN: "sta_x", STATION_AGENT_NAME: "Codex" })).toEqual({ relayUrl: RELAY, token: "sta_x", userId: "", name: "Codex", agent: true });
    expect(readCredentials(home, {})?.token).toBe("stc_test");
  });

  it("is read from the file the daemon wrote for a started agent", async () => {
    const { agentSignIn } = await import("../src/agentToken.js");
    const file = join(home, "sign-in");
    writeFileSync(file, "sta_from_file", { mode: 0o600 });
    const env: NodeJS.ProcessEnv = { STATION_AGENT_TOKEN_FILE: file };
    await agentSignIn(env);
    expect(env.STATION_AGENT_TOKEN).toBe("sta_from_file");
  });

  it("is bought with the install's secret, and bought again when it runs out", async () => {
    const { agentSignIn } = await import("../src/agentToken.js");
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      sent.push({ path: url.replace(RELAY, ""), body: JSON.parse(String(init.body)) });
      return new Response(JSON.stringify({ token: "sta_new", expires_at: new Date(Date.now() + 3600_000).toISOString(), agent: { name: "Devin" } }), { status: 201, headers: { "Content-Type": "application/json" } });
    });
    const env: NodeJS.ProcessEnv = { STATION_INSTALL_SECRET: "str_secret", STATION_RELAY_URL: RELAY };
    await agentSignIn(env);
    expect(env.STATION_AGENT_TOKEN).toBe("sta_new");
    expect(sent).toEqual([{ path: "/installs/token", body: { secret: "str_secret" } }]);
    await agentSignIn(env);
    expect(sent).toHaveLength(1);
    await agentSignIn(env, Date.now() + 3600_000);
    expect(sent).toHaveLength(2);
    await agentSignIn({});
    expect(sent).toHaveLength(2);
  });

  it("trades this computer's secret for an install, asking for one the first time", async () => {
    const { installSignIn } = await import("../src/waking.js");
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      const path = url.replace(RELAY, "");
      sent.push({ path, body: init.body ? JSON.parse(String(init.body)) : {} });
      const body = path.endsWith("/secret") ? { secret: "str_made" } : { token: "sta_bought", expires_at: "2030-01-01T00:00:00Z", agent: { name: "Codex" } };
      return new Response(JSON.stringify(body), { status: 201, headers: { "Content-Type": "application/json" } });
    });
    const credentials = { relayUrl: RELAY, token: "stc_test", userId: "u1", name: "Lee" };
    expect(await installSignIn(home, credentials, "install-1")).toMatchObject({ token: "sta_bought" });
    expect(sent.map((one) => one.path)).toEqual(["/cli/installs/install-1/secret", "/installs/token"]);
    await installSignIn(home, credentials, "install-1");
    expect(sent.map((one) => one.path).slice(2)).toEqual(["/installs/token"]);
    expect(JSON.parse(readFileSync(join(home, "installs.json"), "utf8"))).toEqual({ "install-1": "str_made" });
  });
});

describe("station add devin", () => {
  it("sends the key from the variable it names, never from the command line, and shows the install secret once", async () => {
    const { addDevin } = await import("../src/agents.js");
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      sent.push({ path: url.replace(RELAY, ""), body: JSON.parse(String(init.body)) });
      return new Response(JSON.stringify({ agent: { name: "Devin" }, secret: "str_once" }), { status: 201, headers: { "Content-Type": "application/json" } });
    });
    const credentials = { relayUrl: RELAY, token: "stc_test", userId: "u1", name: "Lee" };
    await expect(addDevin(credentials, { org: "org-1", keyEnv: "DEVIN_KEY", me: "station" }, {})).rejects.toThrow("Set DEVIN_KEY to a Devin API key first");
    const lines = await addDevin(credentials, { org: "org-1", keyEnv: "DEVIN_KEY", maxAcu: "2", me: "station" }, { DEVIN_KEY: "apk_secret" });
    expect(sent).toEqual([{ path: "/me/agents", body: { kind: "devin", devin: { org: "org-1", key: "apk_secret", max_acu_limit: 2 } } }]);
    expect(lines).toContain("str_once");
    expect(lines.join("\n")).not.toContain("apk_secret");
  });
});

describe("one start per ask", () => {
  it("says queued for an ask that waits for the agent's run in that room, and starts each ask once", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const runs: number[] = [];
    const { made } = waking([seat({ cwd: work })], {
      start: async (_plan, w, _r, _s, o) => {
        runs.push(w.message);
        o?.onStart?.();
        if (w.message === 1) await gate;
        return { code: 0, why: "", limit: null, resume: null };
      },
    });
    const credentials = { relayUrl: RELAY, token: "stc_test", userId: "u1", name: "Lee" };
    const first = made.handle(credentials, wake({ message: 1 }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    const second = made.handle(credentials, wake({ message: 2 }));
    const again = made.handle(credentials, wake({ message: 2 }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(outcomes()).toEqual([["started", null], ["queued", null]]);
    release();
    await Promise.all([first, second, again]);
    expect(runs).toEqual([1, 2]);
  });

  it("starts the daemon without the agent's own sign-in", async () => {
    const { daemonEnv } = await import("../src/join.js");
    expect(daemonEnv({ PATH: "/bin", STATION_HOME: "/h", STATION_AGENT_TOKEN: "sta_x", STATION_STARTED: "codex:s", STATION_INSTALL_SECRET: "str_x", STATION_SESSION: "w" })).toEqual({ PATH: "/bin", STATION_HOME: "/h" });
  });
});

describe("the agent's last chat", () => {
  const credentials = { relayUrl: RELAY, token: "stc_test", userId: "u1", name: "Lee" };

  it("does not put a strict seat wake into a different open chat", async () => {
    const asked = seat({ cwd: work });
    const other = seat({ participantId: "seat-other", sessionId: "thread-other", cwd: work, left: false, joinedAt: "2026-11-22T00:00:00Z" });
    const deliver = vi.fn(async () => ({ kind: "delivered" as const }));
    const start = vi.fn();
    let opened = false;
    const { made } = waking([asked, other], { deliver, start, isOpen: (chat) => chat === other || opened });
    const targeted = wake({ seat: asked.participantId, seat_only: true });
    await made.handle(credentials, targeted);
    expect(deliver).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    const [failed] = outcomes();
    expect(failed[0]).toBe("failed");
    expect(failed[1]).toMatch(/not open/i);
    opened = true;
    await made.handle(credentials, targeted);
    expect(deliver).toHaveBeenCalledOnce();
    expect(deliver).toHaveBeenCalledWith(asked, expect.any(String), expect.any(String));
    expect(start).not.toHaveBeenCalled();
  });

  it("gets the ask from any room when its window is open, and nothing is started", async () => {
    const chat = seat({ harness: "codex", sessionId: "thread-desktop", roomId: "room-other", left: false, cwd: work, joinedAt: "2026-11-21T05:00:00Z" });
    const start = vi.fn();
    const given: string[] = [];
    const { made } = waking([seat({ cwd: work }), chat], { start, isOpen: (one) => one.sessionId === "thread-desktop", deliver: async (chat, _id, text) => (given.push(`${chat.sessionId}: ${text}`), { kind: "delivered" }) });
    await made.handle(credentials, wake());
    expect(start).not.toHaveBeenCalled();
    expect(given).toHaveLength(1);
    expect(given[0]).toMatch(/^thread-desktop:/);
    expect(given[0]).toContain('"Fix"');
    expect(given[0]).toContain("http://relay.test/room-1");
    expect(given[0]).toContain("even if you were in another room");
    expect(outcomes()).toEqual([["started", null]]);
  });

  it("uses the open joined chat on a linked device, not a newer chat that left", async () => {
    const linked = { ...credentials, agent: true, token: "sti_test", secret: "sti_test", allowHooks: false };
    writeJson(join(home, "credentials.json"), linked);
    const joined = seat({ left: false });
    const departed = seat({ participantId: "seat-other", sessionId: "thread-other", joinedAt: "2026-11-22T00:00:00Z" });
    const deliver = vi.fn(async () => ({ kind: "delivered" as const }));
    const { made } = waking([joined, departed], { isOpen: () => true, deliver });
    await made.handle(linked, wake({ seat: departed.participantId }));
    expect(deliver).toHaveBeenCalledOnce();
    expect(deliver).toHaveBeenCalledWith(joined, expect.any(String), expect.any(String));
    joined.left = true;
    expect(await made.once()).toBeNull();
  });

  it("continues that same chat in the background when it is closed, as that chat's session", async () => {
    const chat = seat({ harness: "codex", sessionId: "thread-desktop", roomId: "room-other", cwd: work, joinedAt: "2026-11-21T05:00:00Z" });
    const runs: Started[] = [];
    const { made, joined } = waking([chat], { isOpen: () => false, start: async (plan, _w, _r, server, o) => (runs.push(plan), expect(server.env.STATION_STARTED).toBe("codex:thread-desktop"), o?.onStart?.(), { code: 0, why: "", limit: null, resume: "thread-desktop" }) });
    await made.handle(credentials, wake());
    expect(runs).toEqual([{ kind: "codex", session: "thread-desktop", cwd: work, resume: "thread-desktop" }]);
    expect(joined).toEqual(["thread-desktop codex"]);
    // Not a thread of its own: nothing kept for the room.
    expect(loadStarts(home)["agent-codex:room-1"]).toBeUndefined();
  });

  /** Seats as the daemon keeps them: one row per session and room, so a run's join (a shell with the
   * chat's own session id) replaces the chat's row in that room, and its leave marks the row left. */
  function daemonSeats(seats: Seat[]) {
    return {
      seats: () => seats,
      join: async (session: { id: string; cwd: string }, url: string) => {
        const room = url.split("/").pop()!;
        const joined = seat({ sessionId: session.id, roomId: room, harness: "shell", cwd: session.cwd, left: false, joinedAt: "2026-11-23T00:00:00Z" });
        seats.splice(0, seats.length, ...seats.filter((one) => !(one.sessionId === joined.sessionId && one.roomId === joined.roomId)), joined);
        return joined;
      },
      leave: (gone: Seat) => void seats.splice(0, seats.length, ...seats.map((one) => (one.sessionId === gone.sessionId && one.roomId === gone.roomId ? { ...one, left: true } : one))),
    };
  }

  it("continues that same chat for the next ask too, when the ask came in the chat's own room", async () => {
    // The agent's newest chat sat in the ask's room; an older chat of it sat in another.
    const seats = [
      seat({ harness: "codex", sessionId: "thread-desktop", cwd: work, joinedAt: "2026-11-21T05:00:00Z" }),
      seat({ harness: "codex", sessionId: "thread-older", roomId: "room-other", participantId: "seat-older", cwd: work, joinedAt: "2026-11-20T05:00:00Z" }),
    ];
    const runs: Started[] = [];
    const { made } = waking(seats, { ...daemonSeats(seats), isOpen: () => false, start: async (plan, _w, _r, _s, o) => (runs.push(plan), o?.onStart?.(), { code: 0, why: "", limit: null, resume: plan.resume }) });
    await made.handle(credentials, wake({ message: 12 }));
    await made.handle(credentials, wake({ message: 13 }));
    // Not the older chat from the other room, and not a session that knows nothing of the first ask.
    expect(runs.map((plan) => plan.resume)).toEqual(["thread-desktop", "thread-desktop"]);

    // The person opens the chat again to see the work: the next ask goes into that window.
    const delivered: string[] = [];
    const { made: reopened } = waking(seats, { ...daemonSeats(seats), isOpen: (one) => one.sessionId === "thread-desktop" && one.harness === "codex", deliver: async (chat) => (delivered.push(chat.sessionId), { kind: "delivered" }), start: async (plan) => (runs.push(plan), { code: 0, why: "", limit: null, resume: plan.resume }) });
    await reopened.handle(credentials, wake({ message: 14 }));
    expect(delivered).toEqual(["thread-desktop"]);
    expect(runs).toHaveLength(2);
  });

  it("stops going back to a chat that was deleted: the ask after it starts a run of its own, and a passing failure keeps the chat", async () => {
    // The chat was deleted in Codex; its folder is still there.
    const seats = [seat({ harness: "codex", sessionId: "thread-desktop", cwd: work })];
    const runs: Started[] = [];
    let why = "codex stopped with code 1: Error: thread/resume failed: no rollout found for thread id thread-desktop";
    const { made } = waking(seats, {
      ...daemonSeats(seats),
      isOpen: () => false,
      start: async (plan, _w, _r, _s, o) => {
        runs.push(plan);
        o?.onStart?.();
        return plan.resume === "thread-desktop" ? { code: 1, why, limit: null, resume: plan.resume } : { code: 0, why: "", limit: null, resume: "thread-new" };
      },
    });
    await made.handle(credentials, wake({ message: 12 }));
    await made.handle(credentials, wake({ message: 13 }));
    // The second ask does not try the deleted chat again.
    expect(runs.map((plan) => plan.resume)).toEqual(["thread-desktop", null]);
    expect(outcomes().map(([outcome]) => outcome)).toEqual(["started", "failed", "started"]);
    await made.handle(credentials, wake({ message: 14 }));
    expect(runs[2].resume).toBe("thread-new");

    // A failure that says nothing about the chat being gone (the network, a crash) keeps the chat for the next ask.
    const kept = [seat({ harness: "codex", sessionId: "thread-desktop", roomId: "room-2", cwd: work })];
    runs.length = 0;
    why = "codex stopped with code 1: stream disconnected before completion";
    const { made: again } = waking(kept, { ...daemonSeats(kept), isOpen: () => false, start: async (plan, _w, _r, _s, o) => (runs.push(plan), o?.onStart?.(), { code: 1, why, limit: null, resume: plan.resume }) });
    await again.handle(credentials, wake({ room: "room-2", message: 20 }));
    await again.handle(credentials, wake({ room: "room-2", message: 21 }));
    expect(runs.map((plan) => plan.resume)).toEqual(["thread-desktop", "thread-desktop"]);
  });

  it("never goes back to a chat whose conversation is gone, even when its seat sits in another room than the asks", async () => {
    // A Claude Code chat joined from a home of its own (CLAUDE_CONFIG_DIR, or HOME, set for a recording):
    // its conversation is not where this computer's Claude Code looks, and its seat is in another room.
    const seats = [seat({ harness: "claude-code", sessionId: "chat-elsewhere", roomId: "room-other", participantId: "seat-other", cwd: work, agentId: "agent-claude" })];
    const runs: Started[] = [];
    const { made } = waking(seats, {
      ...daemonSeats(seats),
      isOpen: () => false,
      hasChat: (chat) => chat.sessionId !== "chat-elsewhere",
      start: async (plan, _w, _r, _s, o) => (runs.push(plan), o?.onStart?.(), { code: 0, why: "", limit: null, resume: "chat-new" }),
    });
    const ask = (message: number) => wake({ message, agent: { id: "agent-claude", kind: "claude-code", name: "Claude Code" } });
    await made.handle(credentials, ask(12));
    await made.handle(credentials, ask(13));
    // A run of its own both times, never a resume of the missing chat; the second resumes the first.
    expect(runs.map((plan) => plan.resume)).toEqual([null, "chat-new"]);
    expect(outcomes().map(([outcome]) => outcome)).toEqual(["started", "started"]);
  });

  it("looks for the chat's conversation where the run will, not in the home the chat joined from", async () => {
    // The chat joined from another Claude Code home (CLAUDE_CONFIG_DIR) and its conversation is only there;
    // the daemon's own home, which the run uses, has none of it.
    const other = mkdtempSync(join(tmpdir(), "station-claude-other-"));
    const own = mkdtempSync(join(tmpdir(), "station-claude-own-"));
    mkdirSync(join(other, "projects", "-work"), { recursive: true });
    writeFileSync(join(other, "projects", "-work", "chat-other-home.jsonl"), "{}\n");
    vi.stubEnv("CLAUDE_CONFIG_DIR", own);
    try {
      const seats = [seat({ harness: "claude-code", sessionId: "chat-other-home", roomId: "room-other", participantId: "seat-other", cwd: work, agentId: "agent-claude", claudeHome: other })];
      const runs: Started[] = [];
      const { made } = waking(seats, {
        ...daemonSeats(seats),
        isOpen: () => false,
        // The real check, not the tests' stand-in.
        hasChat: undefined,
        start: async (plan, _w, _r, _s, o) => (runs.push(plan), o?.onStart?.(), { code: 0, why: "", limit: null, resume: "chat-new" }),
      });
      await made.handle(credentials, wake({ message: 12, agent: { id: "agent-claude", kind: "claude-code", name: "Claude Code" } }));
      expect(runs.map((plan) => plan.resume)).toEqual([null]);

      // Once the run's own home has it, the chat goes on.
      mkdirSync(join(own, "projects", "-work"), { recursive: true });
      writeFileSync(join(own, "projects", "-work", "chat-other-home.jsonl"), "{}\n");
      await made.handle(credentials, wake({ room: "room-2", message: 13, agent: { id: "agent-claude", kind: "claude-code", name: "Claude Code" } }));
      expect(runs.map((plan) => plan.resume)).toEqual([null, "chat-other-home"]);
    } finally {
      vi.unstubAllEnvs();
      rmSync(other, { recursive: true, force: true });
      rmSync(own, { recursive: true, force: true });
    }
  });

  it("holds an ask that comes while the chat's background run is under way until the run ends, and never puts it into the run", async () => {
    const seats = [seat({ harness: "codex", sessionId: "thread-desktop", cwd: work })];
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    let running = false;
    const runs: number[] = [];
    const deliver = vi.fn(async () => ({ kind: "delivered" as const }));
    const { made } = waking(seats, {
      ...daemonSeats(seats),
      // While it runs, the run's own process holds the session: by its files the chat looks open.
      isOpen: (one) => running && one.sessionId === "thread-desktop" && one.harness === "codex",
      deliver,
      start: async (plan, w, _r, _s, o) => {
        runs.push(w.message);
        running = true;
        o?.onStart?.();
        if (w.message === 12) await gate;
        running = false;
        return { code: 0, why: "", limit: null, resume: plan.resume };
      },
    });
    const first = made.handle(credentials, wake({ message: 12 }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    const second = made.handle(credentials, wake({ message: 13 }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(outcomes()).toEqual([["started", null], ["queued", null]]);
    release();
    await Promise.all([first, second]);
    expect(deliver).not.toHaveBeenCalled();
    expect(runs).toEqual([12, 13]);
  });

  it("waits while the open chat is busy, saying queued, then puts it in", async () => {
    const chat = seat({ harness: "claude-code", sessionId: "claude-1", agentId: "agent-claude", left: false, cwd: work });
    let busy = 2;
    const { made } = waking([chat], { wait: async () => {}, isOpen: () => true, deliver: async () => (busy-- > 0 ? { kind: "retry", reason: "mid-turn" } : { kind: "delivered" }) });
    await made.handle(credentials, wake({ agent: { id: "agent-claude", kind: "claude-code", name: "Claude Code" } }));
    expect(outcomes()).toEqual([["queued", null], ["started", null]]);
  });

  it.each([true, false])("settles a queued wake across re-login without redelivering it (window stays open: %s)", async (staysOpen) => {
    const chat = seat({ left: false });
    let open = true;
    let rotated = false;
    const deliver = vi.fn().mockResolvedValueOnce({ kind: "retry", reason: "mid-turn" }).mockResolvedValueOnce({ kind: "delivered" });
    const fetchAnswer = globalThis.fetch;
    const posts: { outcome: string; token: string | null }[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      const { outcome } = JSON.parse(String(init.body));
      const token = new Headers(init.headers).get("Authorization");
      posts.push({ outcome, token });
      if (rotated && token === `Bearer ${credentials.token}`) return new Response("{}", { status: 401 });
      return fetchAnswer(url, init);
    });
    const { made } = waking([chat], {
      isOpen: () => open,
      deliver,
      wait: async (ms) => {
        if (ms === 15_000) {
          open = staysOpen;
          rotated = true;
          writeJson(files(home).login, { relayUrl: RELAY });
        } else {
          writeJson(files(home).credentials, { ...credentials, token: "stc_replacement" });
        }
      },
    });
    await made.handle(credentials, wake({ may_start: false }));
    const settled = staysOpen ? "started" : "failed";
    expect(posts).toEqual([
      { outcome: "queued", token: `Bearer ${credentials.token}` },
      { outcome: settled, token: `Bearer ${credentials.token}` },
      { outcome: settled, token: "Bearer stc_replacement" },
    ]);
    expect(deliver).toHaveBeenCalledTimes(staysOpen ? 2 : 1);
  });

  it("settles a legacy computer's queued wake with its original bearer after a new sign-in", async () => {
    const chat = seat({ left: false });
    const fetchAnswer = globalThis.fetch;
    const posts: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      const token = new Headers(init.headers).get("Authorization")!;
      posts.push(token);
      if (token !== `Bearer ${credentials.token}`) return new Response("{}", { status: 403 });
      return fetchAnswer(url, init);
    });
    const deliver = vi.fn().mockResolvedValueOnce({ kind: "retry", reason: "mid-turn" }).mockResolvedValueOnce({ kind: "delivered" });
    const { made } = waking([chat], {
      isOpen: () => true,
      deliver,
      wait: async () => { writeJson(files(home).credentials, { ...credentials, token: "stc_new_computer" }); },
    });
    await made.handle(credentials, wake({ may_start: false }));
    expect(posts).toEqual(Array(2).fill(`Bearer ${credentials.token}`));
    expect(outcomes()).toEqual([["queued", null], ["started", null]]);
  });

  it.each([false, true])("releases a closed window's ask before fallback, with an existing receipt: %s", async (taken) => {
    const chat = seat({ harness: "codex", sessionId: "thread-desktop", cwd: work });
    let open = true;
    const releaseAsk = vi.fn(async () => taken);
    const start = vi.fn<typeof startAgent>(async (_plan, _wake, _relay, _server, options) => {
      expect(releaseAsk).toHaveBeenCalledOnce();
      options?.onStart?.();
      return { code: 0, why: "", limit: null, resume: "thread-desktop" };
    });
    const { made } = waking([chat], {
      start,
      isOpen: () => open,
      wait: async () => { open = false; },
      deliver: async () => ({ kind: "retry", reason: "mid-turn" }),
      releaseAsk,
    });
    await made.handle(credentials, wake());
    expect(releaseAsk).toHaveBeenCalledWith(chat, expect.stringMatching(/^station-ask-/));
    expect(start).toHaveBeenCalledTimes(taken ? 0 : 1);
    expect(outcomes()).toEqual([["queued", null], ["started", null]]);
  });

  it("retries a lost receipt without putting the ask into Codex twice", async () => {
    const fetchAnswer = globalThis.fetch;
    const posts = vi.fn<typeof fetch>()
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockImplementationOnce(fetchAnswer);
    vi.stubGlobal("fetch", posts);
    const deliver = vi.fn(async () => ({ kind: "delivered" as const }));
    const { made } = waking([seat({ left: false })], { isOpen: () => true, deliver });

    await made.handle(credentials, wake());

    expect(deliver).toHaveBeenCalledOnce();
    expect(posts).toHaveBeenCalledTimes(2);
    expect(posts.mock.calls[1]).toEqual(posts.mock.calls[0]);
    expect(outcomes()).toEqual([["started", null]]);
  });
});

describe("a room named as a seat's", () => {
  it("is found by its name, and two of the same name are asked about", async () => {
    const { seatFor } = await import("../src/seats.js");
    const a = seat({ roomId: "aaaa1111-0000-0000-0000-000000000000", roomTitle: "Launch", left: false, sessionId: "s" });
    const b = seat({ roomId: "bbbb2222-0000-0000-0000-000000000000", roomTitle: "Launch", left: false, sessionId: "s" });
    expect(seatFor([a], "s", "launch")?.roomId).toBe(a.roomId);
    let dupErr = "";
    try { seatFor([a, b], "s", "Launch"); } catch (e) { dupErr = (e as Error).message; }
    expect(dupErr).toMatch(/more than one/i);
    expect(dupErr).toContain('"Launch"');
    expect(seatFor([a, b], "s", "bbbb2222")?.roomId).toBe(b.roomId);
  });
});

describe("a Codex thread seen from inside Codex's sandbox", () => {
  it("is found by its own files when ps and lsof are refused, with the Codex that started it", async () => {
    const { callingThread } = await import("../src/codex.js");
    const codex = mkdtempSync(join(tmpdir(), "codex-home-"));
    const thread = "01a20123-cdd8-7023-b169-d9aec63d9641";
    const { mkdirSync } = await import("node:fs");
    mkdirSync(join(codex, "sessions", "2026", "11", "21"), { recursive: true });
    mkdirSync(join(codex, "thread-writer-locks"), { recursive: true });
    writeFileSync(join(codex, "sessions", "2026", "11", "21", `rollout-2026-11-21T18-44-13-${thread}.jsonl`), `${JSON.stringify({ type: "session_meta", payload: { id: thread, originator: "Codex Desktop" } })}\n`);
    const refused = () => null;
    // No lock: the thread is not loaded, so it is not this session.
    expect(callingThread(codex, { CODEX_THREAD_ID: thread, CODEX_SANDBOX: "seatbelt" }, 123, refused, () => [])).toBeNull();
    writeFileSync(join(codex, "thread-writer-locks", `${thread}.lock`), "");
    expect(callingThread(codex, { CODEX_THREAD_ID: thread, CODEX_SANDBOX: "seatbelt" }, 123, refused, () => [])).toMatchObject({ thread, host: "app" });
    // Outside a sandbox, a process Station cannot see is not vouched for.
    expect(callingThread(codex, { CODEX_THREAD_ID: thread }, 123, refused, () => [])).toBeNull();
    // Linux sets CODEX_SANDBOX_NETWORK_DISABLED, not CODEX_SANDBOX.
    expect(callingThread(codex, { CODEX_THREAD_ID: thread, CODEX_SANDBOX_NETWORK_DISABLED: "1" }, 123, refused, () => [])).toMatchObject({ thread, host: "app" });
    // On Linux, ps works but the command runs in a process namespace of its
    // own: bash (2) under the sandbox's codex (1), and the thread's Codex,
    // which holds the lock, is out of sight.
    const tree: Record<number, [string, number]> = { 3: ["node", 2], 2: ["bash", 1], 1: ["codex", 0] };
    const linux = (pid: number, field: string) => (tree[pid] ? String(field === "comm" ? tree[pid][0] : tree[pid][1]) : null);
    expect(callingThread(codex, { CODEX_THREAD_ID: thread, CODEX_SANDBOX_NETWORK_DISABLED: "1" }, 3, linux, () => [])).toMatchObject({ thread, host: "app" });
    expect(callingThread(codex, { CODEX_THREAD_ID: thread, CODEX_SANDBOX_NETWORK_DISABLED: "1" }, 2, linux, () => [])).toMatchObject({ thread, host: "app" });
    // With network, the Linux sandbox sets neither; its first process says it.
    expect(callingThread(codex, { CODEX_THREAD_ID: thread }, 3, linux, () => [])).toMatchObject({ thread, host: "app" });
    // The same chain under the computer's own first process is not a sandbox.
    tree[1] = ["systemd", 0];
    expect(callingThread(codex, { CODEX_THREAD_ID: thread }, 3, linux, () => [])).toBeNull();
    rmSync(codex, { recursive: true, force: true });
  });

  it("takes no new seat from inside the sandbox while no daemon runs outside it", async () => {
    const { takeSeat } = await import("../src/join.js");
    const thread = "01a20123-cdd8-7023-b169-d9aec63d9641";
    const sandboxed = { harness: "codex", id: thread, cwd: work, name: null, codex: { thread, pid: 0, procStart: null, executable: "codex", host: "terminal" } } as const;
    await expect(takeSeat(home, sandboxed, `${RELAY}/room-1`)).rejects.toThrow("Run the same command again with full access.");
    // Checked before the relay is asked, so no seat is left that nothing serves.
    expect(sent).toEqual([]);
  });

  it("names the likely cause of a missing seat when the thread was not found", async () => {
    const { lostThread } = await import("../src/join.js");
    const thread = "01a20123-cdd8-7023-b169-d9aec63d9641";
    const lost = { harness: "shell", id: "shell-x", cwd: "/w", name: null, why: "Station could not find this Codex session." } as const;
    const msg = lostThread(lost, { CODEX_THREAD_ID: thread });
    expect(msg).toMatch(/sandbox/i);
    expect(msg).toMatch(/full access/i);
    // Not in Codex, a Codex worker or codex exec, or a thread Station found: nothing to add.
    expect(lostThread(lost, {})).toBe("");
    expect(lostThread({ ...lost, host: "codex" }, { CODEX_THREAD_ID: thread })).toBe("");
    expect(lostThread({ harness: "codex", id: thread, cwd: "/w", name: null, codex: { thread, pid: 0, procStart: null, executable: "codex", host: "terminal" } }, { CODEX_THREAD_ID: thread })).toBe("");
  });
});

describe("seats an agent's own sign-in takes", () => {
  it("are kept apart from the daemon's, with their own place, and read with the others", async () => {
    const { keepAgentSeat, loadSeats, agentSeatsFile } = await import("../src/seats.js");
    const seats = join(home, "seats.json");
    writeJson(seats, [seat({ sessionId: "daemon-held", left: false })]);
    keepAgentSeat(seats, seat({ sessionId: "devin", roomId: "room-9", left: false }));
    keepAgentSeat(seats, { ...seat({ sessionId: "devin", roomId: "room-9", left: false }), after: 40 });
    expect(JSON.parse(readFileSync(agentSeatsFile(seats), "utf8"))).toEqual([expect.objectContaining({ sessionId: "devin", after: 40, own: true })]);
    expect(loadSeats(seats).map((one) => [one.sessionId, Boolean(one.own)])).toEqual([["daemon-held", false], ["devin", true]]);
  });
});

describe("a session here that holds a Station ask", () => {
  it("is watched for a limit: the relay hears out, with the reset, once, and hears when it clears; nothing is handed on", async () => {
    const window = seat({ harness: "claude-code", sessionId: "claude-open", participantId: "seat-open", agentId: "agent-claude", left: false });
    let limit: ReturnType<NonNullable<Parameters<typeof createWaking>[0]["limitOf"]>> = null;
    const read: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      const path = url.replace(RELAY, "");
      sent.push({ path, body: init.body ? JSON.parse(String(init.body)) : {} });
      const answer = path.startsWith("/cli/wakes?") ? { wakes: [], installs: [], held: [{ seat: "seat-open", room: "room-1", messages: [12] }] } : { asks: 1 };
      return new Response(JSON.stringify(answer), { status: 200, headers: { "Content-Type": "application/json" } });
    });
    const { made } = waking([window, seat({ participantId: "seat-idle", sessionId: "thread-idle" })], { limitOf: (harness, id) => (read.push(`${harness} ${id}`), limit) });
    const limits = () => sent.filter((one) => one.path === "/cli/limits").map((one) => one.body);

    await made.once(0);
    // First sight: the relay hears where it stands, so one cleared while the daemon was off clears.
    expect(limits()).toEqual([{ seat: "seat-open", out: null }]);
    sent.length = 0;
    // Only the session that holds an ask is read.
    expect(read).toEqual(["claude-code claude-open"]);

    limit = { state: "out", window: "seven_day", resetsAt: 1795716000, switchModel: false, seenAt: null, text: null };
    await made.once(0);
    await made.once(0);
    const out = limits();
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ seat: "seat-open" });
    expect(out[0].out).toContain("Claude Code");
    expect(out[0].out).toMatch(/weekly/i);
    expect(out[0].out).toContain("2026-11-26 18:00 UTC");
    expect(sent.filter((one) => one.path === "/cli/wakes")).toEqual([]);

    limit = null;
    await made.once(0);
    expect(limits().at(-1)).toEqual({ seat: "seat-open", out: null });
  });
});
