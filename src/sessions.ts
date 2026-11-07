// The agent session a command runs inside, whichever harness runs it:
// Claude Code (claude.ts) or Codex (codex.ts). The CLI and the daemon go
// through here and never pick a harness themselves.
import { callingSession, claudeHome, deliver as deliverClaude, sessionById, systemPs, type ClaudeSession, type Outcome, type Ps } from "./claude.js";
import { callingThread, codexHome, deliverCodex, liveThread, systemHolders, type CodexSession, type Holders } from "./codex.js";

export type Harness = "claude-code" | "codex";

export const HARNESS_NAMES: Record<Harness, string> = { "claude-code": "Claude Code", codex: "Codex" };

export type AgentSession =
  | { harness: "claude-code"; id: string; cwd: string; name: string | null; claude: ClaudeSession }
  | { harness: "codex"; id: string; cwd: string; name: string | null; codex: CodexSession };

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
    const chain = ancestry(from, ps);
    return chain.indexOf(codex.pid) < chain.indexOf(claude.pid) ? fromCodex(codex, cwd) : fromClaude(claude);
  }
  if (claude) return fromClaude(claude);
  if (codex) return fromCodex(codex, cwd);
  return null;
}

/** Whether the session with this id is still running. */
export function isRunning(harness: Harness, id: string): boolean {
  return harness === "codex" ? liveThread(codexHome(), id) !== null : sessionById(claudeHome(), id) !== null;
}

/** Puts `text` into the session as a new user message. */
export async function deliverTo(harness: Harness, id: string, messageId: string, text: string): Promise<Outcome> {
  if (harness === "codex") return deliverCodex(codexHome(), id, messageId, text);
  const session = sessionById(claudeHome(), id);
  if (!session) return { kind: "retry", reason: "That Claude Code session is not running." };
  return deliverClaude(claudeHome(), session, messageId, text);
}
