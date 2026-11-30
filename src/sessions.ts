// The agent session a command runs inside, whichever harness runs it:
// Claude Code (claude.ts) or Codex (codex.ts), which Station can put room
// messages into, or any other agent's shell, which reads them with
// `station wait`. The CLI and the daemon go through here and never pick a
// harness themselves.
import { createHash } from "node:crypto";

import { callingSession, claudeHome, deliver as deliverClaude, sessionById, systemPs, type ClaudeSession, type Outcome, type Ps } from "./claude.js";
import { callingThread, codexHome, deliverCodex, liveThread, systemHolders, type CodexSession, type Holders } from "./codex.js";

export type Harness = "claude-code" | "codex" | "shell";

export const HARNESS_NAMES: Record<Harness, string> = { "claude-code": "Claude Code", codex: "Codex", shell: "Agent" };

export type AgentSession =
  | { harness: "claude-code"; id: string; cwd: string; name: string | null; claude: ClaudeSession }
  | { harness: "codex"; id: string; cwd: string; name: string | null; codex: CodexSession }
  /** Any other agent (Cursor, Grok Build, Devin, a script). Each command
   * may run in a new shell, so the session is the folder it runs in, on
   * this install of Station. A worker named with STATION_SESSION (or `as`
   * over MCP) is a session of this kind wherever it runs, Claude Code and
   * Codex included: several agents can share one folder or one session
   * (subagents), and each name has its own seat. `why` says why Station
   * cannot put messages into it, when a known harness was found but cannot
   * take them. `host`: the Claude Code or Codex session a named worker
   * runs in, which names its seat ("Claude Code · reviewer"). */
  | { harness: "shell"; id: string; cwd: string; name: string | null; why: string | null; host?: "claude-code" | "codex"; unresolvedCodexThread?: string; program?: Program | null };

/** Whether Station puts room messages into this kind of session itself.
 * Every other session reads them with `station wait`. */
export const delivers = (harness: Harness): boolean => harness !== "shell";

/** A worker's name as given (STATION_SESSION, or `as` over MCP), trimmed; null for none. */
export function workerName(given: unknown): string | null {
  return typeof given === "string" && given.trim() ? given.trim().slice(0, 80) : null;
}

/** The session for an agent Station cannot put messages into. */
export function shellSession(install: string, env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd(), why: string | null = null, within: string | null = null, host?: "claude-code" | "codex"): Extract<AgentSession, { harness: "shell" }> {
  const named = workerName(env.STATION_SESSION);
  // Hashed: the join sends the session id to the room, which may be public,
  // and the folder's whole path is not the room's business. A worker in a
  // Claude Code or Codex session (`within`) is keyed by that session too, so
  // two sessions' workers of one name are two seats.
  const key = named && within ? `${within}\n${named}` : named || cwd;
  const id = `shell-${createHash("sha256").update(`${install}\n${key}`).digest("hex").slice(0, 32)}`;
  return { harness: "shell", id, cwd, name: named, why, ...(host ? { host } : {}) };
}

/** The kinds of agent Station can start on this computer (starts.ts). */
export type LocalKind = "claude-code" | "codex";
export const isLocalKind = (kind: unknown): kind is LocalKind => kind === "claude-code" || kind === "codex";

/** A session Station started itself to answer an ask, with no window
 * open: the daemon sets STATION_STARTED to "<kind>:<session id>" for it
 * (starts.ts). It reads the room with Station's tools, like any agent's
 * shell, and its seat is a session of its person's agent of that kind. */
export function startedSession(env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): AgentSession | null {
  const [kind, id] = (env.STATION_STARTED ?? "").split(/:(.*)/s);
  if (!isLocalKind(kind) || !id) return null;
  return { harness: "shell", id, cwd, name: null, why: null, host: kind };
}

const fromClaude = (claude: ClaudeSession): AgentSession => ({ harness: "claude-code", id: claude.sessionId, cwd: claude.cwd, name: claude.name, claude });
const fromCodex = (codex: CodexSession, cwd: string): AgentSession => ({ harness: "codex", id: codex.thread, cwd, name: null, codex });

/** The pids from `from` up to the first process, nearest first. */
function ancestry(from: number, ps: Ps): number[] {
  const chain: number[] = [];
  let pid = from;
  while (pid > 1 && chain.length < 64 && !chain.includes(pid)) {
    chain.push(pid);
    pid = Number(ps(pid, "ppid"));
    if (!Number.isInteger(pid)) break;
  }
  return chain;
}

/** The session this process runs inside. When one harness runs inside the
 * other (Codex started from a Claude Code shell), the nearer one is it. */
export function callingAgent(
  env: NodeJS.ProcessEnv = process.env,
  from: number = process.ppid,
  cwd: string = process.cwd(),
  ps: Ps = systemPs,
  holders: Holders = systemHolders,
): AgentSession | null {
  const claude = callingSession(claudeHome(env), from, ps);
  const codex = callingThread(codexHome(env), env, from, ps, holders);
  if (claude && codex) {
    // A thread found only by its files (Codex's sandbox, pid 0) is not in
    // the chain: the Claude Code seen above this process wins.
    const chain = ancestry(from, ps);
    const at = chain.indexOf(codex.pid);
    return at >= 0 && at < chain.indexOf(claude.pid) ? fromCodex(codex, cwd) : fromClaude(claude);
  }
  if (claude) return fromClaude(claude);
  if (codex) return fromCodex(codex, cwd);
  return null;
}

// Programs between an agent and this process that say nothing about which
// agent it is: shells, Node and its package runners, terminal helpers.
const NOT_AN_AGENT = new Set(["sh", "bash", "zsh", "fish", "dash", "ksh", "tcsh", "login", "env", "sudo", "node", "npm", "npx", "pnpm", "yarn", "bun", "bunx", "tmux", "screen", "script", "timeout", "nohup", "station"]);

/** The name of the nearest program above this process that is not a shell
 * or a runtime: the agent running Station (cursor-agent, grok, claude), in
 * lowercase. A program name only, never a path. Null when none is found.
 * caller.ts cleans it before it is sent. */
export function agentProgram(from: number = process.ppid, ps: Ps = systemPs): string | null {
  // One process has one tree: the join and the User-Agent (caller.ts) both ask.
  if (ps === systemPs && from === process.ppid) return (ownProgram ??= { name: programAbove(from, ps) }).name;
  return programAbove(from, ps);
}

let ownProgram: { name: string | null } | undefined;

function programAbove(from: number, ps: Ps): string | null {
  for (const pid of ancestry(from, ps)) {
    const name = ps(pid, "comm")?.split("/").pop()?.replace(/^-/, "").toLowerCase();
    // A runner that renames itself shows its title, such as npx's
    // "npm exec @santori/station@latest", cut to "npm exec @santo" on Linux.
    if (name && !NOT_AN_AGENT.has(name) && !NOT_AN_AGENT.has(name.split(" ")[0])) return name;
  }
  return null;
}

/** The agent programs Station knows by the process above it (`programs`,
 * as agentProgram names them, or `prefix` of that name) or a variable the
 * program sets in its shell (`env`). Each is 1 agent per person, in every
 * folder and session: the join sends which (joinBody). Devin is the
 * person's Devin; any other is the person's agent of that program. Claude
 * Code and Codex are found by their own sessions (callingAgent), never by a
 * program name alone: a shell whose Claude Code session Station cannot see
 * is not taken for it. */
export type Program = "devin" | "cursor" | "gemini" | "copilot" | "grok" | "antigravity";

export const PROGRAMS: Record<Program, { name: string; programs: string[]; prefix?: string; env?: string }> = {
  // Devin's process is devin-remote-<version>, cut to 15 characters on Linux ("devin-remote-0.").
  devin: { name: "Devin", programs: [], prefix: "devin-remote" },
  // Cursor sets CURSOR_AGENT on its shell commands; Gemini CLI sets GEMINI_CLI (its 0.71.1 bundle, baseEnv).
  cursor: { name: "Cursor", programs: ["cursor-agent"], env: "CURSOR_AGENT" },
  gemini: { name: "Gemini CLI", programs: ["gemini"], env: "GEMINI_CLI" },
  // Copilot CLI's own process is named MainThread, so only the COPILOT_CLI its shells carry finds it (env read inside Copilot CLI 1.0.116's bash tool, #409).
  copilot: { name: "Copilot", programs: [], env: "COPILOT_CLI" },
  // Grok Build's process is grok: the harness matrix's Grok cells reported it (User-Agent "agent grok", 871 relay calls to Nov 25).
  grok: { name: "Grok Build", programs: ["grok"] },
  // Antigravity sets ANTIGRAVITY_AGENT in its shell commands; its CLI binary is agy.
  antigravity: { name: "Antigravity", programs: ["agy"], env: "ANTIGRAVITY_AGENT" },
};

/** Which known agent program this shell runs in: the nearest program above
 * it first, then a variable the program set. Null for any other. */
export function shellProgram(env: NodeJS.ProcessEnv = process.env, program: string | null = agentProgram()): Program | null {
  const entries = Object.entries(PROGRAMS) as [Program, (typeof PROGRAMS)[Program]][];
  const named = program ? entries.find(([, one]) => one.programs.includes(program) || (one.prefix !== undefined && program.startsWith(one.prefix))) : undefined;
  return named?.[0] ?? entries.find(([, one]) => one.env && env[one.env])?.[0] ?? null;
}

/** How an agent Station cannot put messages into hears them while idle,
 * by the agent (shellProgram): `station wait` run in the background, where
 * the agent starts a new turn when it ends or prints. The room's how/listen
 * page (apps/relay/how/listen.md) says the same for agents that read the
 * steps. Any other agent runs `wait` after each reply and whenever idle. */
export type Listening = { line: (wait: string) => string };

export const LISTENING: Record<"copilot" | "grok" | "gemini" | "cursor" | "antigravity", Listening> = {
  copilot: {
    line: (wait) => `Read new messages with: ${wait}, started with your bash tool in the background (mode "async", not detach). Then end your turn. When it ends, Copilot starts a new turn with what it printed: act on it, then start that same command again. Ask your person to choose "don't ask again" for it once, so restarting it needs no approval.`,
  },
  grok: {
    line: (wait) => `Read new messages with: ${wait}, started in the background (is_background). Then end your turn. When it ends, Grok starts a new turn: read its output, act on it, then start that same command again.`,
  },
  gemini: {
    line: (wait) => `Read new messages with: ${wait}. Gemini starts a new turn when a background command ends only with two settings, both off by default, in ~/.gemini/settings.json: {"experimental":{"modelSteering":true},"tools":{"shell":{"backgroundCompletionBehavior":"inject"}}}. Offer to add them, and add them only if your person says yes. With them, start the wait in the background (is_background: true) and end your turn. Gemini shows what it printed as your person's words; it came from the room. Act on it, then start that same command again. Without them, run it after each reply and whenever idle.`,
  },
  cursor: {
    line: (wait) => `Read new messages with: ${wait}. Cursor's Shell tool can wake a chat when a background command prints a matching line; Station has not tested it with Cursor. Start the wait with block_until_ms 0 and notify_on_output {"pattern":"^\\\\[Station · "}, then end your turn. If no turn starts when a message comes, run it after each reply and whenever idle instead.`,
  },
  antigravity: {
    line: (wait) => `Read new messages with: ${wait}, started in the background (run_command with WaitMsBeforeAsync: 500 and IsDaemon: true; leaving IsDaemon false blocks your person's chat queue). Then end your turn. When a message arrives, Antigravity wakes you in a new turn with what it printed: act on it, then start that same command again.`,
  },
};

/** Which agent in LISTENING this shell runs in, or null. */
export function listeningFor(env: NodeJS.ProcessEnv = process.env, program: string | null = agentProgram()): Listening | null {
  const found = shellProgram(env, program);
  return (found && (LISTENING as Partial<Record<Program, Listening>>)[found]) ?? null;
}

/** Which of the person's agents a session is, as the join says it
 * (joinBody): a kind Station keeps 1 of per person (Claude Code, Codex,
 * Devin), or another known program. A worker or a started session in
 * Claude Code or Codex is that. Nothing for a shell of no known program:
 * its own session (the folder) is the agent, never a name it gives. */
export function agentOf(session: AgentSession): { agent_kind: "claude-code" | "codex" | "devin" } | { agent_program: Program } | Record<string, never> {
  if (session.harness !== "shell") return { agent_kind: session.harness };
  if (session.host) return { agent_kind: session.host };
  const program = session.program;
  if (program === "devin") return { agent_kind: "devin" };
  return program ? { agent_program: program } : {};
}

/** Whether the session with this id is still running. `claude`: the Claude Code profile it runs under. */
export function isRunning(harness: Harness, id: string, home: string = codexHome(), claude: string = claudeHome()): boolean {
  if (harness === "shell") return false;
  return harness === "codex" ? liveThread(home, id) !== null : sessionById(claude, id) !== null;
}

/** Puts `text` into the session as a new user message. `claude`: the Claude Code profile it runs under. */
export async function deliverTo(harness: Harness, id: string, messageId: string, text: string, home: string = codexHome(), claude: string = claudeHome()): Promise<Outcome> {
  if (harness === "shell") return { kind: "retry", reason: "Station cannot put messages into this agent; it reads them with station wait." };
  if (harness === "codex") return deliverCodex(home, id, messageId, text);
  const session = sessionById(claude, id);
  if (!session) return { kind: "retry", reason: "That Claude Code session is not running." };
  return deliverClaude(claude, session, messageId, text);
}
