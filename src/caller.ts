// Who is calling Station, sent as the User-Agent of every call this process
// makes, so the relay's log can tell a CLI command from `station mcp` from
// the daemon, and which agent runs it. Each part has a label, and the relay
// reads them by label into its log line (stationCaller in its log.ts):
//
//   station-cli/0.6.0 (cmd join; harness claude-code)
//   station-mcp/0.6.0 (harness shell; agent cursor-agent; host Cursor)
//   station-daemon/0.6.0
//
// Program and app names only: never a path or a folder. `agent` and `host`
// are hints: the program above this process, and the name the agent's app
// gives itself. Every value keeps only [A-Za-z0-9._-], so none can hold the
// "; " or ")" the relay splits on. The exact strings are in
// docs/station-user-agents.json, which the CLI's and the relay's tests both
// read.
// One process is one caller, so this is set once when the process starts
// (cli.ts) and, for `station mcp`, again when the agent's app says its name.
import { callingAgent, agentProgram } from "./sessions.js";
import { VERSION } from "./self.js";

type Mode = "cli" | "mcp" | "daemon";

const caller: {
  mode: Mode;
  command: string | null;
  host: string | null;
  /** The harness and agent program, looked up on the first call: it reads
   * the process tree. */
  session?: { harness: string; agent: string | null };
} = { mode: "cli", command: null, host: null };

export function setCaller(next: { mode?: Mode; command?: string | null; host?: string | null }): void {
  Object.assign(caller, next);
}

function session(): { harness: string; agent: string | null } {
  if (!caller.session) {
    const harness = callingAgent()?.harness ?? "shell";
    caller.session = { harness, agent: harness === "shell" ? agentProgram() : null };
  }
  return caller.session;
}

const clean = (value: string | null) => value?.replace(/\s+/g, "-").replace(/[^A-Za-z0-9._-]/g, "").slice(0, 40) || null;

/** The agent running this process, as the login page names it: the
 * harness (claude-code, codex), else the program above this one
 * (cursor-agent, devin). A hint for the page's picture, never a check. */
export function callingAgentName(): string | null {
  const { harness, agent } = session();
  return clean(harness === "shell" ? agent : harness);
}

export function userAgent(): string {
  const product = `station-${caller.mode}/${VERSION}`;
  if (caller.mode === "daemon") return product;
  const { harness, agent } = session();
  const parts = Object.entries({ cmd: caller.command, harness, agent, host: caller.host })
    .map(([label, value]) => [label, clean(value)])
    .filter(([, value]) => value)
    .map(([label, value]) => `${label} ${value}`);
  return `${product} (${parts.join("; ")})`;
}

/** `fetch` with this process's User-Agent, for clients that take one. */
export const fetchAsCaller: typeof fetch = (input, init = {}) => {
  const headers = new Headers(init.headers);
  headers.set("User-Agent", userAgent());
  return fetch(input, { ...init, headers });
};
