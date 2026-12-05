// Station's hooks in Claude Code: what `station join` writes into Claude
// Code's settings once the person allowed it, and what the hook script
// (hook/hook.mjs) does with the daemon's answers.
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { HOOK_EVENTS, HOOK_PROTOCOL, HOOK_SOURCE, codexHooksFile, hookCommand, hookScript, hooksAllowed, hooksFile, hooksJoinLine, hooksReady, installHooks, isStationHook, removeCodexHooks, removeHooks, withStationHooks, withoutStationHooks, type HooksConfig } from "../src/hooks.js";
import { stopDeliveryMarker, stopDeliveryStatus } from "../src/codex.js";

const hasStationHooks = (config: HooksConfig): boolean =>
  HOOK_EVENTS.every(({ event }) => (config.hooks?.[event] ?? []).some((group) => (group?.hooks ?? []).some((handler) => isStationHook(handler?.command))));

const temp = () => mkdtempSync(join(tmpdir(), "stn-hooks-"));
/** What login keeps once the person approved this computer, with or without hooks. */
const allowHooks = (home: string, allowed = true) => writeFileSync(join(home, "credentials.json"), JSON.stringify({ relayUrl: "https://rooms.station.site", token: "", userId: "", name: "Claude Code", agent: true, secret: "s", allowHooks: allowed }));
const COMMAND = "/usr/bin/node /home/u/.station/hook.mjs /home/u/.station/daemon.sock";

describe("the command a hook runs", () => {
  it("is Node by its absolute path running the script in Station's home, with the daemon's socket", () => {
    expect(hookCommand("/home/u/.station", "/usr/bin/node")).toBe(COMMAND);
    expect(hookCommand("/Users/a b/.station", "/usr/bin/node")).toBe("/usr/bin/node '/Users/a b/.station/hook.mjs' '/Users/a b/.station/daemon.sock'");
  });

  it("is known as Station's whichever path it has, the pilot's too, and no other command is", () => {
    expect(isStationHook(COMMAND)).toBe(true);
    expect(isStationHook("/usr/bin/node '/Users/a b/.station/hook.mjs' '/tmp/station-501-abc.sock'")).toBe(true);
    expect(isStationHook("/usr/local/bin/station hook claude-code")).toBe(true);
    // A home with a space in it: the socket's path is quoted too, so a join keeps one copy and logout takes it out.
    expect(isStationHook(hookCommand("/Users/John Smith/.station", "/usr/bin/node"))).toBe(true);
    expect(isStationHook(hookCommand("/Users/John Smith/.station", "/Users/John Smith/.nvm/versions/node/v22/bin/node"))).toBe(true);
    const twice = withStationHooks(withStationHooks({}, hookCommand("/Users/John Smith/.station")), hookCommand("/Users/John Smith/.station"));
    expect(Object.values(twice.hooks ?? {}).flat().flatMap((group) => group.hooks ?? [])).toHaveLength(HOOK_EVENTS.length);
    expect(hasStationHooks(withoutStationHooks(twice))).toBe(false);
    expect(isStationHook("node ~/.mezzo/mezzo-hook.mjs")).toBe(false);
    expect(isStationHook("a2a hook")).toBe(false);
    expect(isStationHook("python3 ~/.claude/hooks/station.py")).toBe(false);
    expect(isStationHook(undefined)).toBe(false);
  });
});

describe("writing and taking out the hooks", () => {
  const theirs = {
    model: "opus",
    hooks: {
      PostToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "a2a hook" }] }],
      Stop: [{ hooks: [{ type: "command", command: "say done" }, { type: "command", command: "/usr/local/bin/station hook claude-code" }] }],
    },
  };

  it("adds one entry per event, Stop in the background for a day, and keeps everything else", () => {
    const after = withStationHooks(theirs, COMMAND);
    expect(after.model).toBe("opus");
    expect(hasStationHooks(after)).toBe(true);
    expect(after.hooks!.PostToolUse[0]).toEqual(theirs.hooks.PostToolUse[0]);
    // The pilot's entry goes; the person's own stays.
    expect(after.hooks!.Stop[0].hooks).toEqual([{ type: "command", command: "say done" }]);
    expect(after.hooks!.Stop[1].hooks).toEqual([{ type: "command", command: COMMAND, timeout: 86_400, asyncRewake: true }]);
    for (const { event } of HOOK_EVENTS) expect(JSON.stringify(after.hooks![event])).toContain("hook.mjs");
    // Twice is once.
    expect(withStationHooks(after, COMMAND)).toEqual(after);
    expect(withoutStationHooks(after)).toEqual({ model: "opus", hooks: { PostToolUse: theirs.hooks.PostToolUse, Stop: [{ hooks: [{ type: "command", command: "say done" }] }] } });
  });

  it("copies the script, backs the file up, and logout takes them out", () => {
    const home = temp();
    const env = { CLAUDE_CONFIG_DIR: temp() };
    writeFileSync(hooksFile(env), JSON.stringify(theirs));
    const change = installHooks(home, env, HOOK_SOURCE, "/usr/bin/node");
    expect(change.changed).toBe(true);
    expect(readFileSync(change.backup!, "utf8")).toBe(JSON.stringify(theirs));
    expect(readFileSync(hookScript(home), "utf8")).toBe(readFileSync(HOOK_SOURCE, "utf8"));
    expect(hasStationHooks(JSON.parse(readFileSync(hooksFile(env), "utf8")))).toBe(true);
    expect(installHooks(home, env, HOOK_SOURCE, "/usr/bin/node").changed).toBe(false);
    expect(removeHooks(env).changed).toBe(true);
    expect(hasStationHooks(JSON.parse(readFileSync(hooksFile(env), "utf8")))).toBe(false);
    expect(JSON.parse(readFileSync(hooksFile(env), "utf8")).hooks.PostToolUse).toEqual(theirs.hooks.PostToolUse);
  });

  it("writes through a linked settings file, keeping the link and its mode", () => {
    const env = { CLAUDE_CONFIG_DIR: temp() };
    const dotfile = join(temp(), "settings.json");
    writeFileSync(dotfile, JSON.stringify(theirs), { mode: 0o644 });
    symlinkSync(dotfile, hooksFile(env));
    installHooks(temp(), env, HOOK_SOURCE, "/usr/bin/node");
    expect(lstatSync(hooksFile(env)).isSymbolicLink()).toBe(true);
    expect(hasStationHooks(JSON.parse(readFileSync(dotfile, "utf8")))).toBe(true);
    expect(statSync(dotfile).mode & 0o777).toBe(0o644);
    expect(removeHooks(env).changed).toBe(true);
    expect(lstatSync(hooksFile(env)).isSymbolicLink()).toBe(true);
    expect(hasStationHooks(JSON.parse(readFileSync(dotfile, "utf8")))).toBe(false);
  });

  it("never writes over a file it cannot read", () => {
    const env = { CLAUDE_CONFIG_DIR: temp() };
    writeFileSync(hooksFile(env), "{ not json");
    expect(() => installHooks(temp(), env)).toThrow(/not JSON/);
    expect(readFileSync(hooksFile(env), "utf8")).toBe("{ not json");
  });

  it("are written by a join only once the person allowed them, and never with STATION_HOOKS=off", () => {
    const home = temp();
    const env = { CLAUDE_CONFIG_DIR: temp() };
    expect(hooksReady(home, env)).toEqual({ change: null, failed: null });
    allowHooks(home, false);
    expect(hooksAllowed(home)).toBe(false);
    expect(hooksReady(home, env)).toEqual({ change: null, failed: null });
    expect(existsSync(hooksFile(env))).toBe(false);
    allowHooks(home);
    expect(hooksAllowed(home)).toBe(true);
    expect(hooksReady(home, { ...env, STATION_HOOKS: "off" })).toEqual({ change: null, failed: null });
    expect(hooksReady(home, env).change?.changed).toBe(true);
    expect(hasStationHooks(JSON.parse(readFileSync(hooksFile(env), "utf8")))).toBe(true);
  });

  it("say why, instead of throwing, when they cannot be written", () => {
    const home = temp();
    allowHooks(home);
    const blocked = join(temp(), "a-file");
    writeFileSync(blocked, "");
    expect(hooksReady(home, { CLAUDE_CONFIG_DIR: join(blocked, "claude") })).toEqual({ change: null, failed: expect.stringMatching(/^Station could not write its hooks to .*settings\.json: ENOTDIR/) });
    const unreadable = { CLAUDE_CONFIG_DIR: temp() };
    writeFileSync(hooksFile(unreadable), "{ not json");
    expect(hooksReady(home, unreadable).failed).toMatch(/is not JSON Station can read, so Station left it alone/);
  });

  it("station logout takes them out of every Claude Code profile a seat joined under, not only the one it runs in", () => {
    const home = temp();
    const [here, other] = [temp(), temp()];
    for (const profile of [here, other]) installHooks(home, { CLAUDE_CONFIG_DIR: profile }, HOOK_SOURCE, "/usr/bin/node");
    // A session under the other profile joined a room: its seat says which profile (join.ts).
    writeFileSync(join(home, "seats.json"), JSON.stringify([{ harness: "claude-code", sessionId: "s1", relayUrl: "https://rooms.station.site", roomId: "r1", roomTitle: null, participantId: "p1", name: "Claude Code", via: "cli", roomToken: null, ownerSeat: null, after: 0, joinedAt: "2026-11-29T00:00:00Z", left: true, claudeHome: other }]));
    // Not signed in, so logout calls no relay. Every home it may read is a scratch one.
    const ran = spawnSync(process.execPath, ["--import", "tsx", join(import.meta.dirname, "../src/cli.ts"), "logout"], {
      env: { ...process.env, HOME: home, STATION_HOME: home, CLAUDE_CONFIG_DIR: here, CODEX_HOME: join(home, "codex") },
      encoding: "utf8",
    });
    expect(ran.status).toBe(0);
    for (const profile of [here, other]) {
      const settings = hooksFile({ CLAUDE_CONFIG_DIR: profile });
      expect(hasStationHooks(JSON.parse(readFileSync(settings, "utf8")))).toBe(false);
      expect(ran.stdout).toContain(`Took Station's hooks out of ${settings}.`);
    }
  }, 60_000);
});

/** A daemon stand-in on a socket: answers each request with `answer`, and keeps what it was asked. */
async function fakeDaemon(answer: (request: Record<string, unknown>) => Record<string, unknown> | Promise<Record<string, unknown>>) {
  const path = join(temp(), "d.sock");
  const asked: Record<string, unknown>[] = [];
  const server = createServer((socket) => {
    let buffer = "";
    socket.on("data", async (chunk) => {
      buffer += chunk.toString();
      if (!buffer.includes("\n")) return;
      const request = JSON.parse(buffer.slice(0, buffer.indexOf("\n"))) as Record<string, unknown>;
      asked.push(request);
      socket.end(`${JSON.stringify(await answer(request))}\n`);
    });
  });
  await new Promise<void>((resolve) => server.listen(path, resolve));
  return { path, asked, close: () => server.close() };
}

describe("Codex hooks", () => {
  it("installs with consent and merges and removes only Station's entries in the selected Codex home", () => {
    const home = join(temp(), "Station home");
    const profile = temp();
    const env = { CODEX_HOME: profile };
    const path = codexHooksFile(profile);
    const config = { hooks: { PostToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "/own/hook.mjs /own/other.sock" }] }], SessionEnd: [] } };
    writeFileSync(path, JSON.stringify(config));
    expect(hooksReady(home, env, profile)).toEqual({ change: null, failed: null });
    expect(readFileSync(path, "utf8")).toBe(JSON.stringify(config));
    mkdirSync(home);
    allowHooks(home, false);
    expect(hooksReady(home, env, profile).change).toBeNull();
    allowHooks(home);
    expect(hooksReady(home, { ...env, STATION_HOOKS: "off" }, profile).change).toBeNull();
    const result = hooksReady(home, env, profile);
    expect(result.change).toMatchObject({ path, changed: true, backup: `${path}.before-station` });
    const handler = { type: "command", command: expect.stringMatching(/hook\.mjs' .*daemon\.sock' codex$/), timeout: 5 };
    const after = { hooks: {
      ...config.hooks,
      PostToolUse: [...config.hooks.PostToolUse, { hooks: [handler] }],
      UserPromptSubmit: [{ hooks: [handler] }],
      Stop: [{ hooks: [handler] }],
    } };
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(after);
    expect(hooksReady(home, env, profile).change?.changed).toBe(false);
    expect(removeCodexHooks(home, profile).changed).toBe(true);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(config);
  });

  it("leaves an unreadable Codex hook configuration alone", () => {
    const home = temp();
    const profile = temp();
    const path = codexHooksFile(profile);
    allowHooks(home);
    writeFileSync(path, '{"hooks":{"Stop":{}}}');
    expect(hooksReady(home, {}, profile).failed).toContain("left it alone");
    expect(removeCodexHooks(home, profile).changed).toBe(false);
    expect(readFileSync(path, "utf8")).toBe('{"hooks":{"Stop":{}}}');
  });

  it("keeps the positions of existing Codex hooks when rejoining or restoring a missing event", () => {
    const home = temp();
    const profile = temp();
    const path = codexHooksFile(profile);
    allowHooks(home);
    hooksReady(home, {}, profile);
    const config = JSON.parse(readFileSync(path, "utf8"));
    config.hooks.Stop.push({ hooks: [{ type: "command", command: "/own/later-hook" }] });
    const edited = JSON.stringify(config);
    writeFileSync(path, edited);
    expect(hooksReady(home, {}, profile).change?.changed).toBe(false);
    expect(readFileSync(path, "utf8")).toBe(edited);
    delete config.hooks.PostToolUse;
    writeFileSync(path, JSON.stringify(config));
    expect(hooksReady(home, {}, profile).change?.changed).toBe(true);
    expect(JSON.parse(readFileSync(path, "utf8")).hooks.Stop).toEqual(config.hooks.Stop);
  });
});

function runScript(socket: string, event: Record<string, unknown>, env: Record<string, string> = {}, adapter?: "codex"): Promise<{ code: number | null; stdout: string; stderr: string; ms: number }> {
  const started = Date.now();
  // From a home of its own, as installed: its log goes next to it.
  const script = hookScript(temp());
  copyFileSync(HOOK_SOURCE, script);
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script, socket, ...(adapter ? [adapter] : [])], { env: { PATH: process.env.PATH ?? "", ...env }, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code) => resolve({ code, stdout, stderr, ms: Date.now() - started }));
    child.stdin.end(JSON.stringify({ session_id: "s1", cwd: "/w", ...event }));
  });
}

describe("the hook script", () => {
  it.each(["UserPromptSubmit", "PostToolUse", "Stop"] as const)("gives Codex the words at %s and only acknowledges step batches", async (event) => {
    const daemon = await fakeDaemon((r) => r.op === "codexHook" ? { ok: true, text: "| Use the staging branch", token: "t1" } : { ok: true });
    const run = await runScript(daemon.path, { hook_event_name: event, turn_id: "turn-1" }, {}, "codex");
    await daemon.close();
    expect(run).toMatchObject({ code: 0, stderr: "" });
    expect(JSON.parse(run.stdout)).toEqual(event === "Stop"
      ? { decision: "block", reason: "| Use the staging branch" }
      : { hookSpecificOutput: { hookEventName: event, additionalContext: "| Use the staging branch" } });
    expect(daemon.asked).toEqual([
      { op: "codexHook", sessionId: "s1", event, turnId: "turn-1", stopHookActive: false, v: HOOK_PROTOCOL },
      ...(event === "Stop" ? [] : [{ op: "hookRead", harness: "codex", sessionId: "s1", token: "t1", v: HOOK_PROTOCOL }]),
    ]);
  });

  it("tells the daemon a continued turn ended but does not continue it again", async () => {
    const daemon = await fakeDaemon(() => ({ ok: true, text: "unexpected", token: "t1" }));
    const run = await runScript(daemon.path, { hook_event_name: "Stop", turn_id: "turn-1", stop_hook_active: true }, {}, "codex");
    const off = await runScript(daemon.path, { hook_event_name: "Stop", turn_id: "turn-1" }, { STATION_HOOKS: "off" }, "codex");
    await daemon.close();
    expect(run).toMatchObject({ code: 0, stdout: "", stderr: "" });
    expect(off).toMatchObject({ code: 0, stdout: "", stderr: "" });
    expect(daemon.asked).toEqual([
      { op: "codexHook", sessionId: "s1", event: "Stop", turnId: "turn-1", stopHookActive: true, v: HOOK_PROTOCOL },
    ]);
  });

  it("gives the words between steps as added context, then says it wrote them", async () => {
    const daemon = await fakeDaemon((r) => (r.op === "hook" ? { ok: true, text: "| Use the staging branch", token: "t1" } : { ok: true }));
    const run = await runScript(daemon.path, { hook_event_name: "PostToolUse" }, { CLAUDE_CONFIG_DIR: "/profiles/work" });
    daemon.close();
    expect(run.code).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: "| Use the staging branch" } });
    expect(daemon.asked).toEqual([
      // With the Claude Code profile it runs under, where the daemon finds whether the session still runs.
      { op: "hook", sessionId: "s1", event: "PostToolUse", v: HOOK_PROTOCOL, configDir: "/profiles/work" },
      { op: "hookRead", sessionId: "s1", token: "t1", v: HOOK_PROTOCOL, configDir: "/profiles/work" },
    ]);
  });

  it("at Stop waits on the daemon, then wakes the session: exit 2 with the words on stderr", async () => {
    let waits = 0;
    const daemon = await fakeDaemon((r) => (r.op === "hookWait" ? (++waits < 3 ? { ok: true, wait: true } : { ok: true, text: "| Check the build again", token: "t2" }) : { ok: true }));
    const run = await runScript(daemon.path, { hook_event_name: "Stop" });
    daemon.close();
    expect(run.code).toBe(2);
    expect(run.stderr).toBe("| Check the build again\n");
    expect(run.stdout).toBe("");
    expect(daemon.asked.map((r) => r.op)).toEqual(["hookWait", "hookWait", "hookWait", "hookRead"]);
  });

  it("at Stop ends quietly when the daemon has nothing to wait for", async () => {
    const daemon = await fakeDaemon(() => ({ ok: true, text: null }));
    const run = await runScript(daemon.path, { hook_event_name: "Stop" });
    daemon.close();
    expect([run.code, run.stderr]).toEqual([0, ""]);
  });

  it("does nothing, fast, with STATION_HOOKS=off, in a subagent, with no daemon, or for a daemon that speaks another protocol", async () => {
    const daemon = await fakeDaemon(() => ({ ok: false, error: "This hook speaks protocol 1; Station 9.0.0 speaks 2." }));
    const off = await runScript(daemon.path, { hook_event_name: "PostToolUse" }, { STATION_HOOKS: "off" });
    const sub = await runScript(daemon.path, { hook_event_name: "PostToolUse", agent_id: "a1" });
    const other = await runScript(daemon.path, { hook_event_name: "PostToolUse" });
    daemon.close();
    const none = await runScript(join(temp(), "none.sock"), { hook_event_name: "UserPromptSubmit" });
    for (const run of [off, sub, other, none]) expect([run.code, run.stdout, run.stderr]).toEqual([0, "", ""]);
    expect(daemon.asked).toHaveLength(1);
    expect(none.ms).toBeLessThan(1_000);
  });

  it("does nothing, fast, when Grok Build runs it from Claude Code's settings, even at Stop", async () => {
    const daemon = await fakeDaemon(() => ({ ok: true, text: "| Meant for Claude Code", token: "t3" }));
    // Grok's own stdin shape and the identity env it sets on every hook it runs.
    const grok = { GROK_HOOK_EVENT: "Stop", GROK_HOOK_NAME: "station", GROK_SESSION_ID: "s1", GROK_WORKSPACE_ROOT: "/w", CLAUDE_PROJECT_DIR: "/w" };
    const stop = await runScript(daemon.path, { hook_event_name: "Stop", session_id: "s1", cwd: "/w" }, grok);
    const step = await runScript(daemon.path, { hook_event_name: "PostToolUse", session_id: "s1", cwd: "/w" }, { ...grok, GROK_HOOK_EVENT: "PostToolUse" });
    daemon.close();
    for (const run of [stop, step]) {
      expect([run.code, run.stdout, run.stderr]).toEqual([0, "", ""]);
      expect(run.ms).toBeLessThan(1_000);
    }
    expect(daemon.asked).toEqual([]);
  });

  it("sends a relative CLAUDE_CONFIG_DIR as the absolute path Claude Code reads it as", async () => {
    const daemon = await fakeDaemon(() => ({ ok: true, text: null }));
    await runScript(daemon.path, { hook_event_name: "PostToolUse" }, { CLAUDE_CONFIG_DIR: "profiles/work" });
    daemon.close();
    expect(daemon.asked.map((r) => r.configDir)).toEqual([resolve("profiles/work")]);
  });

  it("at Stop ends at once when no daemon is running, so `claude -p` is not held up", async () => {
    const run = await runScript(join(temp(), "none.sock"), { hook_event_name: "Stop" });
    expect([run.code, run.stdout, run.stderr]).toEqual([0, "", ""]);
    expect(run.ms).toBeLessThan(1_000);
  });
});

describe("what station join says about the hooks", () => {
  it("says on every join how messages come in and that the person allowed it, and where the file is when the join wrote it", () => {
    const kept = hooksJoinLine({ path: "/home/me/.claude/settings.json", changed: false, backup: null });
    expect(kept).toBe("Messages from this room come into this Claude Code between the steps of a task, and wake it when idle. Your person allowed that when they signed this computer in to Station.");
    expect(hooksJoinLine({ path: "/s.json", changed: true, backup: "/s.json.before-station" })).toBe(`${kept} Station's hooks are in /s.json (your old file: /s.json.before-station).`);
  });
});

describe("a Stop delivery in a real Codex rollout", () => {
  // Recorded from Codex CLI 0.171.0-alpha.13.2 on 2026-11-27: a turn whose
  // Stop hook Station answered with a held ask. Paths are replaced; every
  // line is otherwise as Codex wrote it.
  const RECORDED = readFileSync(new URL("./fixtures/codex-0.171-stop-rollout.jsonl", import.meta.url), "utf8");
  const THREAD = "01a21f0b-c3f1-7ca3-9614-24344cf52e2c";
  const TURN = "01a21f11-e3d7-79d3-81e3-e31bc6b5078e";
  const DELIVERY = "f2219adb-51ae-47fe-8fe5-757e0667ee3b";
  const rollout = (lines: string) => {
    const home = temp();
    const day = join(home, "sessions", "2026", "11", "27");
    mkdirSync(day, { recursive: true });
    writeFileSync(join(day, `rollout-2026-11-27T14-06-34-${THREAD}.jsonl`), lines);
    return home;
  };

  it("is accepted by its marker at the end of Codex's hook_prompt, and only for its own token", () => {
    expect(RECORDED).toContain(`${stopDeliveryMarker(DELIVERY)}</hook_prompt>`);
    const home = rollout(RECORDED);
    expect(stopDeliveryStatus(home, THREAD, TURN, DELIVERY)).toBe("accepted");
    expect(stopDeliveryStatus(home, THREAD, TURN, "00000000-0000-0000-0000-000000000000")).toBe("ended");
  });

  it("is running while the turn has started and Codex has not written the prompt yet", () => {
    const home = rollout(RECORDED.split("\n")[0] + "\n");
    expect(stopDeliveryStatus(home, THREAD, TURN, DELIVERY)).toBe("running");
  });
});
