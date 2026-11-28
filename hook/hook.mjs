#!/usr/bin/env node
// Station's Claude Code and Codex hook. `station join` copies this file to
// ~/.station/hook.mjs once the person allowed hooks on this computer, and
// Claude Code runs it by Node's absolute path, with the hook's event as
// JSON on stdin and the daemon's socket as an argument.
//
// It holds no state. It asks the daemon, which owns the seats, their
// cursors and the receipts, and carries back what the daemon gives it:
//
// - UserPromptSubmit, PostToolUse: new room messages for this session's
//   seats, the people's own words, as additionalContext between steps;
// - Stop (run with asyncRewake, in the background): waits on the daemon
//   until something comes for the session, then exits 2 with it on stderr,
//   which wakes the idle session;
// - Codex Stop: a short synchronous check for messages before the turn ends;
// - SessionEnd: tells the daemon the session ended.
//
// It never stops Claude Code: any failure exits 0 and goes to hook.log
// next to this file. STATION_HOOKS=off in Claude Code's environment turns
// it off for that process. Under any other agent that reads Claude Code's
// hooks (Grok Build) it does nothing. Plain Node 20+, no packages.
import { appendFileSync } from "node:fs";
import { connect } from "node:net";
import { dirname, join, resolve as absolute } from "node:path";
import { fileURLToPath } from "node:url";

/** The hook and the daemon agree on this; a daemon that does not answers with an error and the hook does nothing. */
const PROTOCOL = 1;
const HOME = dirname(fileURLToPath(import.meta.url));
const SOCKET = process.argv[2] || join(HOME, "daemon.sock");
const CODEX = process.argv[3] === "codex";
/** How long one ask between steps may take: past it the step goes on without the messages. */
const STEP_MS = 1500;
/** One wait on the daemon. The daemon answers before this with "keep waiting". */
const WAIT_MS = 60_000;

const log = (line) => {
  try {
    appendFileSync(join(HOME, "hook.log"), `${new Date().toISOString()} ${line}\n`, { mode: 0o600 });
  } catch {}
};

/** One JSON line to the daemon and its one-line answer. */
function ask(request, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = connect(SOCKET);
    let buffer = "";
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("the daemon did not answer in time"));
    }, timeoutMs);
    // Claude Code's profile, where the daemon finds whether this session still runs.
    socket.on("connect", () => socket.write(`${JSON.stringify({ ...request, v: PROTOCOL, ...(CODEX ? {} : { configDir: process.env.CLAUDE_CONFIG_DIR ? absolute(process.env.CLAUDE_CONFIG_DIR) : "" }) })}\n`));
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const end = buffer.indexOf("\n");
      if (end < 0) return;
      clearTimeout(timer);
      socket.end();
      try {
        resolve(JSON.parse(buffer.slice(0, end)));
      } catch (error) {
        reject(error);
      }
    });
    socket.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

const write = (stream, text) => new Promise((resolve) => stream.write(text, () => resolve()));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  if ((process.env.STATION_HOOKS ?? "").toLowerCase() === "off") return 0;
  // Grok Build runs the hooks in Claude Code's settings too, and waits on
  // Stop at the end of each turn. It sets GROK_HOOK_EVENT on every hook it
  // runs, after the entry's own env. CLAUDE_PROJECT_DIR is no sign of
  // Claude Code: Grok sets it as well.
  if (process.env.GROK_HOOK_EVENT) return 0;
  let input = "";
  for await (const chunk of process.stdin) input += chunk;
  const event = JSON.parse(input);
  // Inside a subagent the context would go to the subagent, not to the agent that holds the seat.
  if (!event || typeof event !== "object" || event.agent_id) return 0;
  const name = event.hook_event_name;
  const sessionId = typeof event.session_id === "string" ? event.session_id : "";
  if (!sessionId) return 0;

  if (CODEX) {
    if (!["UserPromptSubmit", "PostToolUse", "Stop"].includes(name) || typeof event.turn_id !== "string" || !event.turn_id) return 0;
    const stopHookActive = name === "Stop" && event.stop_hook_active === true;
    const answer = await ask({ op: "codexHook", sessionId: sessionId.toLowerCase(), event: name, turnId: event.turn_id, stopHookActive }, STEP_MS);
    if (!answer.ok) {
      log(`${name}: ${answer.error}`);
      return 0;
    }
    if (stopHookActive || !answer.text || !answer.token) return 0;
    const output = name === "Stop"
      ? { decision: "block", reason: answer.text }
      : { hookSpecificOutput: { hookEventName: name, additionalContext: answer.text } };
    await write(process.stdout, `${JSON.stringify(output)}\n`);
    if (name === "Stop") return 0;
    await ask({ op: "hookRead", harness: "codex", sessionId: sessionId.toLowerCase(), token: answer.token }, STEP_MS).catch((error) => log(`${name} receipt: ${error.message}`));
    return 0;
  }

  if (name === "UserPromptSubmit" || name === "PostToolUse" || name === "PostToolBatch") {
    const answer = await ask({ op: "hook", sessionId, event: name }, STEP_MS);
    if (!answer.ok) {
      log(`${name}: ${answer.error}`);
      return 0;
    }
    if (!answer.text || !answer.token) return 0;
    await write(process.stdout, `${JSON.stringify({ hookSpecificOutput: { hookEventName: name, additionalContext: answer.text } })}\n`);
    await ask({ op: "hookRead", sessionId, token: answer.token }, STEP_MS).catch((error) => log(`${name} receipt: ${error.message}`));
    return 0;
  }

  if (name === "SessionEnd") {
    await ask({ op: "hook", sessionId, event: name }, STEP_MS).catch(() => {});
    return 0;
  }

  if (name !== "Stop") return 0;
  // Waits in the background until something comes for this session. A
  // daemon that restarts is waited for a little; one that is gone ends it.
  let failures = 0;
  // Asked again, it says nothing of the turn: the person may have typed since.
  let again = false;
  for (;;) {
    let answer;
    try {
      answer = await ask({ op: "hookWait", sessionId, ...(again ? { again } : {}) }, WAIT_MS + 5_000);
      again = true;
      failures = 0;
    } catch (error) {
      // No daemon has answered this hook yet: there is none to wait for, and
      // `claude -p` waits on this hook before it exits.
      if (!again || ++failures > 6) {
        log(`Stop: stopped waiting: ${error.message}`);
        return 0;
      }
      await sleep(5_000);
      continue;
    }
    if (!answer.ok) {
      log(`Stop: ${answer.error}`);
      return 0;
    }
    if (answer.wait) continue;
    if (!answer.text || !answer.token) return 0;
    await write(process.stderr, `${answer.text}\n`);
    await ask({ op: "hookRead", sessionId, token: answer.token }, STEP_MS).catch((error) => log(`Stop receipt: ${error.message}`));
    // Exit 2 from an asyncRewake Stop hook wakes the session with stderr.
    return 2;
  }
}

process.on("SIGTERM", () => process.exit(0));
main().then(
  (code) => process.exit(code),
  (error) => {
    log(`failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(0);
  },
);
