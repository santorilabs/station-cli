// The person's other agents on this computer. A join says when one is here
// without Station yet, and tells the agent to ask its person. On a yes,
// `station add codex` brings it in: the relay records the agent and this
// computer as one of its installs (POST /me/agents), the folder it was run
// in is where Station starts it for an ask, and Codex gets Station's tools
// for its own windows. On a no, `station add codex --no` keeps the no on
// the person, so none of their computers offers it again.
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { claudeHome } from "./claude.js";
import { codexHome } from "./codex.js";
import { type Credentials } from "./home.js";
import { call } from "./relay.js";
import { findProgram } from "./programs.js";
import { mention } from "./mark.js";
import { mcpCommand, onPath } from "./self.js";
import type { LocalKind } from "./sessions.js";
import { saveFolder } from "./starts.js";
import { Usage } from "./usage.js";

export interface LocalAgent {
  kind: LocalKind;
  name: string;
  program: string;
  /** Its own folder: an agent installed but never run has none. */
  home(env: NodeJS.ProcessEnv): string;
  /** Whether its own windows have Station's tools already; null when Station does not set that up. */
  hasStation(env: NodeJS.ProcessEnv): boolean | null;
  /** The arguments to its program that add Station's MCP server. */
  addArgs?(command: string[], env: Record<string, string>): string[];
}

export const LOCAL_AGENTS: LocalAgent[] = [
  {
    kind: "codex",
    name: "Codex",
    program: "codex",
    home: codexHome,
    hasStation: (env) => {
      const config = join(codexHome(env), "config.toml");
      return existsSync(config) && /^\[mcp_servers\.(?:station|"station")\]/m.test(readFileSync(config, "utf8"));
    },
    addArgs: ([command, ...args], env) => ["mcp", "add", "station", ...Object.entries(env).flatMap(([name, value]) => ["--env", `${name}=${value}`]), "--", command, ...args],
  },
  {
    kind: "claude-code",
    name: "Claude Code",
    program: "claude",
    home: (env) => (env.CLAUDE_CONFIG_DIR ? claudeHome(env) : join(homedir(), ".claude")),
    // Claude Code gets Station through its plugin or `claude mcp add`; Station leaves its settings alone.
    hasStation: () => null,
  },
];

const installed = (agent: LocalAgent, env: NodeJS.ProcessEnv) => findProgram(agent.kind, env) !== null && existsSync(agent.home(env));

/** The other agent programs Station knows (sessions.ts PROGRAMS), by the command each installs. Station
 * does not start them: on sign-up and sign-in they become the person's agents, shown in their rooms,
 * and each joins a room when it runs Station itself. Devin runs in its own cloud, never here. */
const PROGRAM_COMMANDS: Record<string, string> = { cursor: "cursor-agent", gemini: "gemini", copilot: "copilot", grok: "grok", antigravity: "agy" };

/** The other agent programs on this computer's PATH (PROGRAM_COMMANDS). */
export function programsHere(env: NodeJS.ProcessEnv = process.env): string[] {
  return Object.entries(PROGRAM_COMMANDS).filter(([, command]) => onPath(command, env) !== null).map(([kind]) => kind);
}

/** Every agent this computer finds on itself, for sign-up and sign-in: the local agents Station starts, then the other programs. */
export function agentsHere(env: NodeJS.ProcessEnv = process.env): string[] {
  return [...foundHere(env), ...programsHere(env)];
}

/** The kinds of local agent installed on this computer: its program (on PATH or in its app, programs.ts) and its own folder. */
export function foundHere(env: NodeJS.ProcessEnv = process.env): LocalKind[] {
  return LOCAL_AGENTS.filter((agent) => installed(agent, env)).map((agent) => agent.kind);
}

export interface Mine {
  agents: { id: string; name: string; kind: string; cut_off?: boolean; installs: { start: string; this_computer?: boolean }[] }[];
  declined: string[];
}

/** The person's agents and the kinds they said no to; null when not signed in or the relay cannot say. */
export async function myAgents(credentials: Credentials | null): Promise<Mine | null> {
  if (!credentials) return null;
  return call<Mine>(credentials.relayUrl, "/me/agents", { token: credentials.token }).catch(() => null);
}

/** The person's agents a seat can tag, seated in the room or not, each
 * with its mention: every one not cut off, except the seat's own. */
export function askable(mine: Mine | null, own: string | null | undefined): string[] {
  return (mine?.agents ?? []).filter((agent) => !agent.cut_off && agent.id !== own).map((agent) => `${agent.name} ${mention(agent.id)}`);
}

/** What a seat is told about the agents it can tag, or null with none. */
export function askLine(agents: string[], me: string): string | null {
  if (!agents.length) return null;
  return `Your person's agents, seated here or not: ${agents.join(", ")}. To ask one, put its <@id> in your message: ${me} say "<@id> <what>"`;
}

/** The agents to offer a session that joins a room: on this computer,
 * with no install of theirs here, not said no to, and not the joining one's own kind. */
export function toOffer(mine: Mine | null, joining: string | undefined, env: NodeJS.ProcessEnv = process.env): LocalAgent[] {
  const here = LOCAL_AGENTS.filter((agent) => agent.kind !== joining && installed(agent, env));
  if (!here.length || !mine) return [];
  const hasInstall = (kind: string) => mine.agents.some((agent) => agent.kind === kind && agent.installs.some((install) => install.this_computer));
  return here.filter((agent) => !mine.declined.includes(agent.kind) && !hasInstall(agent.kind));
}

/** One line for each: what Station found and the next move. */
export function offerLines(agents: LocalAgent[], me: string): string[] {
  return agents.map((agent) => {
    const add = `${me} add ${agent.kind === "claude-code" ? "claude" : agent.kind}`;
    return `${agent.name} is also on this computer. Ask your person if Station should start it for asks to it. If yes, run: ${add}. If no, run: ${add} --no, and Station will not ask again on any of their computers.`;
  });
}

/** Station's own settings that `station mcp` in another agent needs to be this same Station. */
function stationEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(["STATION_HOME", "STATION_RELAY_URL", "STATION_WEB_URL", "STATION_TEST"].flatMap((name) => (env[name] ? [[name, env[name]!]] : [])));
}

function run(program: string, args: string[], env: NodeJS.ProcessEnv): Promise<void> {
  return new Promise((resolve, reject) =>
    execFile(program, args, { env, timeout: 30_000 }, (error, _stdout, stderr) => {
      if (!error) return resolve();
      const line = String(stderr).split("\n").map((l) => l.trim()).find(Boolean) ?? error.message;
      reject(new Error(`${program} ${args.slice(0, 2).join(" ")} did not work: ${line.slice(0, 300)}`));
    }),
  );
}

export function localAgent(wanted: string): LocalAgent {
  const key = wanted.trim().toLowerCase();
  const agent = LOCAL_AGENTS.find((one) => one.kind === key || one.program === key || one.name.toLowerCase() === key);
  if (!agent) throw new Usage(`Station can bring in ${LOCAL_AGENTS.map((one) => one.program).join(" or ")} on this computer, or devin with --org and --key-env, not ${wanted}.`);
  return agent;
}

/** `station add devin --org <org> --key-env <variable> [--max-acu <n>]`:
 * the person's Devin, started through Devin's API with their own key. */
export async function addDevin(credentials: Credentials, options: { org?: string; keyEnv?: string; maxAcu?: string; me: string }, env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  const usage = `${options.me} add devin --org <Devin organization id> --key-env <name of the variable holding the Devin API key> [--max-acu 3]`;
  if (!options.org || !options.keyEnv) throw new Usage(usage);
  const key = env[options.keyEnv];
  if (!key) throw new Usage(`Set ${options.keyEnv} to a Devin API key first. Station never takes the key on the command line. ${usage}`);
  const max = options.maxAcu === undefined ? 3 : Number(options.maxAcu);
  const added = await call<{ agent: { id: string; name: string }; secret: string }>(credentials.relayUrl, "/me/agents", { token: credentials.token }, { body: { kind: "devin", devin: { org: options.org, key, max_acu_limit: max } } });
  return [
    `Devin is your person's agent in Station now. When a message comes for it and no Devin session is listening, Station starts one in ${options.org} with that key, spending at most ${max} ACUs, or messages the session it started last.`,
    "Each session Station starts signs in as Devin for an hour, never as your person. For a session that should keep working past that, save this install secret in Devin as the secret STATION_INSTALL_SECRET. It is shown once:",
    added.secret,
    `To ask it in a room, run: ${options.me} say "${mention(added.agent.id)} <what to do>"`,
  ];
}

/** `station add <agent> [--no]`. */
export async function addAgent(home: string, credentials: Credentials, wanted: string, options: { no: boolean; cwd: string; me: string }, env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  const agent = localAgent(wanted);
  const word = agent.program;
  if (options.no) {
    await call(credentials.relayUrl, "/me/agents", { token: credentials.token }, { body: { kind: agent.kind, no: true } });
    return [`Station will not offer ${agent.name} again on any of your person's computers. If they change their mind, run: ${options.me} add ${word}.`];
  }
  const program = findProgram(agent.kind, env);
  if (!program) throw new Usage(`${agent.name} is not on this computer: no ${agent.program} program on PATH or in its app. Once your person installs it, run: ${options.me} add ${word}.`);
  if (!existsSync(agent.home(env))) throw new Usage(`${agent.name} is installed but has never run here (no ${agent.home(env)}). Ask your person to open it once and sign in, then run: ${options.me} add ${word}.`);
  const added = await call<{ agent: { id: string; name: string } }>(credentials.relayUrl, "/me/agents", { token: credentials.token }, { body: { kind: agent.kind } });
  saveFolder(home, added.agent.id, options.cwd);
  const lines: string[] = [];
  const has = agent.hasStation(env);
  if (has === false && agent.addArgs) {
    await run(program, agent.addArgs(mcpCommand(), stationEnv(env)), env);
    lines.push(`${agent.name}'s own windows now have Station's tools, through this computer's Station.`);
  }
  lines.push(
    `${agent.name} is your person's agent in Station now, in all their rooms, and runs on this computer. A message for it, from any room, goes into its last chat here when that chat is open, and continues that chat in the background when it is closed. With no chat here yet, Station starts ${agent.name} in ${options.cwd}.`,
    `To ask it in a room, run: ${options.me} say "${mention(added.agent.id)} <what to do>"`,
  );
  return lines;
}
