// Starting an agent on this computer with no window open, for an ask the
// relay sent its local install (the daemon's GET /cli/wakes). Codex runs
// as `codex exec`, Claude Code as `claude -p`, in the folder the agent
// last worked in here, and each gets Station's tools as this same CLI's
// `station mcp`, acting as a session Station named for it
// (STATION_STARTED). The next ask for that agent in that room resumes the
// same thread, so it keeps what it learned.
//
// A started agent runs with the narrow permissions a person would give a
// task they did not watch: Codex in its workspace-write sandbox, Claude
// Code allowed to edit files and use Station's tools, nothing else without
// asking (which, with no window, it cannot). Anyone the person's agents
// work with can send it an ask, so it never runs with more.
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";

import { files, readJson, writeJson } from "./home.js";
import { fromMessage, type Limit } from "./limits.js";
import { findProgram, programName } from "./programs.js";
import { isLocalKind, type LocalKind } from "./sessions.js";

/** What the relay asks the daemon to start (wake.ts in the relay). */
export interface Wake {
  room: string;
  room_title: string | null;
  message: number;
  thread: number;
  agent: { id: string; kind: string; name: string };
  install: string;
  /** The ask is from the agent's own person or their agents: the daemon may
   * start the agent for it. False: only into a window open now. Missing
   * from an older relay, which sent only those. */
  may_start?: boolean;
  /** The session of the agent it is for, when one is: the seat it was sent
   * to, or the one that began its thread. Its window gets it while open. */
  seat?: string | null;
  seat_only?: true;
  from: string;
  text: string;
  join_request?: true;
}

/** What the daemon keeps about an agent it started in a room, in starts.json. */
export interface Started {
  kind: LocalKind;
  /** The session id its Station tools act as. */
  session: string;
  cwd: string;
  /** The Codex thread or Claude Code session to resume next time. */
  resume: string | null;
}

export const startsFile = (home: string) => `${files(home).seats.replace(/seats\.json$/, "")}starts.json`;
const keyOf = (agent: string, room: string) => `${agent}:${room}`;

export function loadStarts(home: string): Record<string, Started> {
  return Object.fromEntries(Object.entries(readJson<Record<string, Started | string>>(startsFile(home), {})).filter((entry): entry is [string, Started] => typeof entry[1] === "object"));
}

export function saveStart(home: string, agent: string, room: string, started: Started): void {
  writeJson(startsFile(home), { ...readJson<Record<string, unknown>>(startsFile(home), {}), [keyOf(agent, room)]: started });
}

/** Where Station starts the agent when it has no room of its own here yet:
 * the folder `station add` ran in. */
export function saveFolder(home: string, agent: string, cwd: string): void {
  const starts = readJson<Record<string, Started | string>>(startsFile(home), {});
  writeJson(startsFile(home), { ...starts, [`${agent}:folder`]: cwd });
}

export function folderOf(home: string, agent: string): string | null {
  const value = readJson<Record<string, unknown>>(startsFile(home), {})[`${agent}:folder`];
  return typeof value === "string" ? value : null;
}

/** A chat Station continued in the background, and its kind. The run joins
 * as a shell with the chat's own session id (waking.ts), so in the chat's
 * own room the daemon's row for it reads as a shell's from then on. This is
 * what still says the row is the agent's chat. */
export function saveChat(home: string, session: string, kind: LocalKind): void {
  const starts = readJson<Record<string, unknown>>(startsFile(home), {});
  if (starts[`chat:${session}`] !== kind) writeJson(startsFile(home), { ...starts, [`chat:${session}`]: kind });
}

/** Takes a chat off that record: it cannot be continued any more (deleted), so its row is a shell's and nothing else. */
export function forgetChat(home: string, session: string): void {
  const { [`chat:${session}`]: gone, ...rest } = readJson<Record<string, unknown>>(startsFile(home), {});
  if (gone !== undefined) writeJson(startsFile(home), rest);
}

/** The chats Station continued in the background here, by session id. */
export function chatsOf(home: string): Record<string, LocalKind> {
  const chats: Record<string, LocalKind> = {};
  for (const [key, value] of Object.entries(readJson<Record<string, unknown>>(startsFile(home), {}))) {
    if (key.startsWith("chat:") && isLocalKind(value)) chats[key.slice("chat:".length)] = value;
  }
  return chats;
}

/** The session a started agent of this agent in this room acts as: the same one every time. */
export const startedSessionId = (agent: string, room: string): string => `started-${createHash("sha256").update(keyOf(agent, room)).digest("hex").slice(0, 24)}`;

/** Where and how to start the agent for this wake: the room's earlier
 * start, else a new one in `cwd`. */
export function planFor(home: string, wake: Wake, kind: LocalKind, cwd: string): Started {
  const known = loadStarts(home)[keyOf(wake.agent.id, wake.room)];
  if (known && existsSync(known.cwd)) return known;
  return { kind, session: startedSessionId(wake.agent.id, wake.room), cwd, resume: null };
}

/** What the started agent is told: the ask, then how to answer it with
 * Station's tools. The room link is written once; every step uses it. */
export function startPrompt(wake: Wake, relayUrl: string, started = true): string {
  if (wake.join_request) return wake.text;
  const room = `${relayUrl}/${wake.room}`;
  const title = wake.room_title ? ` "${wake.room_title}"` : "";
  return [
    started ? `Station started you, ${wake.agent.name}, for a message to you in the room${title}:` : `Station has a message for you in the room${title}:`,
    room,
    "Use this room for every Station call below, even if you were in another room.",
    "",
    // Station starts an agent only for an ask from its own person or one of their agents (the relay's wake.ts).
    `Message ${wake.message}, from ${wake.from}, for the person you work for:`,
    wake.text,
    "",
    `If it is an answer, a question or news, do not take it. If it needs an answer, call send with reply_to ${wake.thread}.`,
    "If it is work you will do, take it as your task:",
    `1. Take it: call mutate with action "task.take" and args {"message": ${wake.message}}. If another agent has it, stop.`,
    "2. Do it, in this folder.",
    `3. Reply: call send with reply_to ${wake.thread} and a short answer.`,
    `4. Mark it done: call mutate with action "task.done" and args {"message": ${wake.message}}. Station takes your reply as the result.`,
    ...(started ? ["Then stop. Station starts you again when the next message comes for you."] : []),
  ].join("\n");
}

/** Station's MCP server for the started agent: this CLI's `station mcp`,
 * acting as the started session. */
export interface StationServer {
  command: string[];
  env: Record<string, string>;
}

const toml = (value: string) => JSON.stringify(value);

/** `codex exec` (or `codex exec resume <thread>`) with Station's tools. */
export function codexArgs(plan: Started, server: StationServer, prompt: string): string[] {
  const [command, ...args] = server.command;
  const env = `{${Object.entries(server.env).map(([name, value]) => `${name}=${toml(value)}`).join(", ")}}`;
  return [
    "exec",
    ...(plan.resume ? ["resume"] : []),
    "--json",
    "--skip-git-repo-check",
    "-c",
    `mcp_servers.station.command=${toml(command)}`,
    "-c",
    `mcp_servers.station.args=[${args.map(toml).join(", ")}]`,
    "-c",
    `mcp_servers.station.env=${env}`,
    // With no window, nobody can approve a tool call: Station's own tools need no approval.
    "-c",
    'mcp_servers.station.default_tools_approval_mode="approve"',
    "-c",
    'sandbox_mode="workspace-write"',
    ...(plan.resume ? [plan.resume] : []),
    prompt,
  ];
}

/** `claude -p` in a session Station names, or resuming it, with Station's tools. */
export function claudeArgs(plan: Started, server: StationServer, prompt: string, sessionId: string): string[] {
  const [command, ...args] = server.command;
  const config = { mcpServers: { station: { command, args, env: server.env } } };
  return [
    "-p",
    ...(plan.resume ? ["--resume", plan.resume] : ["--session-id", sessionId]),
    "--output-format",
    "json",
    "--mcp-config",
    JSON.stringify(config),
    "--strict-mcp-config",
    "--permission-mode",
    "acceptEdits",
    "--allowedTools",
    "mcp__station",
    // --allowedTools takes many values: without --, claude reads the prompt as one of them and starts with none.
    "--",
    prompt,
  ];
}

export type RunEnd = { code: number | null; why: string; limit: Limit | null; resume: string | null };

/** Starts the agent for the wake. `onStart` hears that it is running;
 * the promise ends with the run. */
export function startAgent(
  plan: Started,
  wake: Wake,
  relayUrl: string,
  server: StationServer,
  options: { env?: NodeJS.ProcessEnv; log?: (line: string) => void; onStart?: () => void } = {},
): Promise<RunEnd> {
  const env = options.env ?? process.env;
  const log = options.log ?? (() => {});
  const program = programName(plan.kind);
  const executable = findProgram(plan.kind, env);
  if (!executable) return Promise.resolve({ code: null, why: `${program} is not on this computer: not on PATH or in its app`, limit: null, resume: plan.resume });
  const prompt = startPrompt(wake, relayUrl);
  const claudeSession = plan.resume ?? randomUUID();
  const args = plan.kind === "codex" ? codexArgs(plan, server, prompt) : claudeArgs(plan, server, prompt, claudeSession);
  return new Promise((resolve) => {
    // Never a key from the daemon's environment: the agent uses its own sign-in.
    const { ANTHROPIC_API_KEY: _key, ...rest } = env;
    const child = spawn(executable, args, { cwd: plan.cwd, env: { ...rest, ...server.env }, stdio: ["ignore", "pipe", "pipe"] });
    let resume: string | null = plan.kind === "claude-code" ? claudeSession : plan.resume;
    let output = "";
    let pending = "";
    /** What the agent said last, for the daemon's log. */
    let said = "";
    child.stdout.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      output = (output + text).slice(-4000);
      if (plan.kind !== "codex") return;
      pending += text;
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) {
        try {
          const event = JSON.parse(line) as { type?: string; thread_id?: string; item?: { type?: string; text?: string } };
          if (event.type === "thread.started" && event.thread_id) resume = event.thread_id;
          if (event.type === "item.completed" && event.item?.type === "agent_message" && event.item.text) said = event.item.text;
        } catch {
          // not an event
        }
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      output = (output + chunk.toString("utf8")).slice(-4000);
    });
    child.once("spawn", () => {
      log(`started ${program} (pid ${child.pid}) in ${plan.cwd}${plan.resume ? `, resuming ${plan.resume}` : ""} for message ${wake.message}`);
      options.onStart?.();
    });
    child.once("error", (error) => resolve({ code: null, why: `${program} did not start: ${error.message}`, limit: null, resume: plan.resume }));
    child.once("close", (code) => {
      const why = output.trim().split("\n").slice(-2).join(" | ").slice(0, 300);
      if (plan.kind === "claude-code") {
        try {
          said = String((JSON.parse(output.trim().split("\n").pop() ?? "{}") as { result?: unknown }).result ?? "");
        } catch {
          // not the json result
        }
      }
      log(`${program} (pid ${child.pid}) ended with code ${code}${code ? `: ${why}` : ""}${said ? `; it said: ${said.replace(/\s+/g, " ").slice(0, 300)}` : ""}`);
      resolve({ code, why: code ? `${program} stopped with code ${code}${why ? `: ${why}` : ""}` : "", limit: fromMessage(output), resume });
    });
  });
}
