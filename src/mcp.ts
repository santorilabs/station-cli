// `station mcp`: Station's tools over the Model Context Protocol, on stdio,
// for the agent harness that started this process.
//
// Every tool is Station's own, served by the relay at /mcp/agent: their
// names, inputs, words and what they do are all there, so a change to any
// of them reaches agents with a relay deploy, not a new CLI. This server
// knows no tool by name. It does three things only this computer can:
//
// - It passes each call on as the session's seat in the room the call
//   names (its `room` argument), when the session has one there, else as
//   the signed-in person, else as nobody. A call that names a worker (its
//   `as` argument, for several agents in one session such as subagents)
//   goes as that worker's own seat, as STATION_SESSION does for the
//   station commands.
// - A tool whose listing asks for it (_meta "station/seat": "take", which
//   room_wait has) gets a seat first when the session has none, named by
//   the call's `name` argument when it has one: the seat is
//   kept on this computer and the daemon holds it, which in Claude Code and
//   Codex puts the room's messages into the session.
// - An answer that says how far the session has read (_meta
//   "station/after") moves the seat's place, so each message reaches it once.
// - An answer that says the seat left its room (_meta "station/seat":
//   "drop") lets go of the seat here too, as `station leave` does.
//
// The last list Station gave is kept, so a session that starts while
// Station cannot be reached still has its tools.
//
// Station has two lists. An agent's app gets six folded tools (wait, send,
// get, list, mutate, feedback), which this server asks for. The shell commands
// (`station tool`, `station board ls`) get the tools one by one, each with
// its own flags, by not asking.
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, LATEST_PROTOCOL_VERSION, ListToolsRequestSchema, type CallToolResult, type Tool } from "@modelcontextprotocol/sdk/types.js";

import { agentSignIn } from "./agentToken.js";
import { fetchAsCaller, setCaller } from "./caller.js";
import { ask } from "./daemon.js";
import { guestFor, readGuest } from "./guest.js";
import { DEFAULT_RELAY, files, readCredentials, readJson, writeJson, type Credentials } from "./home.js";
import { AdmissionPending, daemonGone, daemonHolds, ensureDaemon, inSession, sessionHeaders, takeSeat } from "./join.js";
import { codexHooksJoinLine } from "./hooks.js";
import { finishLogin, readPending } from "./login.js";
import { roomRef } from "./rooms.js";
import { authFor, keepAgentSeat, keepPlace, loadSeats, seatDelivers, seatFor, type Seat } from "./seats.js";
import { workerName, type AgentSession } from "./sessions.js";
import { VERSION, selfCommand } from "./self.js";

/** What the agent is told when Station gave no rules of its own: it could
 * not be reached as the session started. */
export const OFFLINE_INSTRUCTIONS =
  "Station rooms are where a person and their agents share one chat and one board. Station could not be reached when this session started; its tools work once it answers, and its full instructions come with the next session.";

/** One JSON-RPC request to a relay's /mcp/agent, with these headers: its result. */
export type AgentPost = (relayUrl: string, headers: Record<string, string>, method: string, params: Record<string, unknown>) => Promise<unknown>;

export const postToAgent: AgentPost = async (relayUrl, headers, method, params) => {
  const response = await fetchAsCaller(`${relayUrl}/mcp/agent`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    // room_wait holds a call for up to a minute.
    signal: AbortSignal.timeout(method === "tools/call" ? 120_000 : 10_000),
  });
  const body = (await response.json().catch(() => null)) as { result?: unknown; error?: string | { message?: string } } | null;
  const error = typeof body?.error === "string" ? body.error : body?.error?.message;
  if (!response.ok || !body || error) throw new Error(error ?? `Station said ${response.status}.`);
  return body.result;
};

/** What every request to Station says about this CLI: how to run it on
 * this computer, and that it gives a worker named with `as` its own seat
 * (the relay offers `as` only then; 0.7.0 and before ignored it). */
const ours = (folded = false): Record<string, string> => ({ "X-Station-Command": selfCommand(), "X-Station-Workers": "1", "X-Station-Session-Headers": "1", ...(folded ? { "X-Station-Tools": "2" } : {}) });

/** How far each of the person's agents on this computer read what it follows (a wait with no room). */
const watchFile = (home: string) => join(home, "watch.json");
export function watchAfter(home: string, agent: string): number | null {
  const value = readJson<Record<string, number>>(watchFile(home), {})[agent];
  return typeof value === "number" ? value : null;
}
export function saveWatchAfter(home: string, agent: string, after: number): void {
  writeJson(watchFile(home), { ...readJson<Record<string, number>>(watchFile(home), {}), [agent]: after });
}

function failed(error: unknown): CallToolResult {
  return { content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }], isError: true };
}

/** The relay this computer signed in to, else the one STATION_RELAY_URL
 * names, as for station login, else Station's. */
function relayOf(credentials: Credentials | null): string {
  return (credentials?.relayUrl ?? process.env.STATION_RELAY_URL ?? DEFAULT_RELAY).replace(/\/$/, "");
}

function asPerson(credentials: Credentials | null, relayUrl: string): Record<string, string> {
  return credentials && credentials.relayUrl === relayUrl ? { Authorization: `Bearer ${credentials.token}` } : {};
}

/** A login exchanging a code gets a moment to finish
 * (login.ts), so no call goes out as nobody, or as the account it replaces. */
async function settled(home: string): Promise<Credentials | null> {
  if (readPending(home)) await finishLogin(home, 15_000, false).catch(() => null);
  return readPending(home) ? null : readCredentials(home);
}

/** What a call needs from this computer besides Station: which session
 * calls, a seat taken for it, and the daemon told how far it read. Tests
 * give their own. */
export interface Computer {
  /** The calling session, or the named worker's; throws, saying why, when
   * it cannot hold a seat. `thread`: the Codex thread the call says it
   * comes from. */
  session(worker: string | null, thread?: string | null): AgentSession;
  /** `name`: what the room calls the seat, when the call gave one. `note`:
   * what the agent should know about this join (hooks not written). */
  takeSeat(home: string, session: AgentSession, url: string, name: string | null, guest?: boolean): Promise<Seat & { note?: string }>;
  /** `start` false: the daemon could not be started for this seat (`holds`
   * said why), so saving its place must not start it either. */
  read(home: string, seat: Seat, after: number, start?: boolean): Promise<void>;
  /** For a seat the daemon holds: starts the daemon again when none runs.
   * Null once one does; else why new messages do not arrive (join.ts). */
  holds?(home: string, session: AgentSession | null, seat: Seat): Promise<string | null>;
  /** Lets go of a seat that left its room, as `station leave` does. */
  drop(home: string, seat: Seat): Promise<void>;
  /** The token of this computer's own identity on a relay, for a computer
   * with no sign-in (guest.ts): asked for the first time it is needed. */
  guest(home: string, relayUrl: string): Promise<string>;
}

export const thisComputer: Computer = {
  session: (worker, thread) => inSession(worker, thread ? { ...process.env, CODEX_THREAD_ID: thread } : process.env),
  takeSeat: async (home, session, url, name, guest) => {
    const { seat, hooks } = await takeSeat(home, session, url, { client: "station-mcp", name: name ?? undefined, guest, returnPending: true });
    if (hooks && "failed" in hooks) return { ...seat, note: hooks.failed };
    return hooks && seat.harness === "codex" ? { ...seat, note: codexHooksJoinLine(hooks) } : seat;
  },
  read: async (home, seat, after, start = true) => {
    // A seat of an agent's own sign-in keeps its own place.
    if (seat.own) return keepAgentSeat(files(home).seats, { ...seat, after: Math.max(seat.after, after) });
    // No daemon, and none may be started from here (Codex's sandbox): the place goes into the
    // seats file for the next daemon, so what this call handed over is not delivered again.
    if (!start && (await daemonGone(files(home).socket))) return keepPlace(files(home).seats, seat, after);
    if (start) await ensureDaemon(home);
    await ask(files(home).socket, { op: "read", sessionId: seat.sessionId, roomId: seat.roomId, after });
  },
  holds: (home, session, seat) => daemonHolds(home, session, seat),
  drop: async (home, seat) => {
    await ensureDaemon(home);
    const dropped = await ask(files(home).socket, { op: "drop", sessionId: seat.sessionId, roomId: seat.roomId });
    if (!dropped.ok) throw new Error(dropped.error);
  },
  guest: async (home, relayUrl) => (await guestFor(home, relayUrl)).token,
};

function cached(path: string): Tool[] {
  if (!existsSync(path)) return [];
  try {
    return JSON.parse(readFileSync(path, "utf8")) as Tool[];
  } catch {
    return [];
  }
}

/** Station's rules for its five folded tools, as it gives them to
 * `station mcp`; null when it cannot be reached. */
export async function instructionsFrom(home: string, post: AgentPost = postToAgent): Promise<string | null> {
  const credentials = await settled(home);
  const relayUrl = relayOf(credentials);
  try {
    const result = (await post(relayUrl, { ...asPerson(credentials, relayUrl), ...ours(true) }, "initialize", {
      protocolVersion: LATEST_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "station-cli", version: VERSION },
    })) as { instructions?: string };
    return result.instructions ?? null;
  } catch {
    return null;
  }
}

/** Station's tools as this computer uses them: the list Station gives, and
 * a call passed on as the session's seat in the room it names, else as the
 * person. `station mcp` serves these to an agent; `station tool` runs one
 * from a shell (tool.ts). */
export interface StationTools {
  /** `from`: the relay to ask, for a seat that is not on the signed-in one. */
  list(from?: string): Promise<Tool[]>;
  /** `meta`: the call's own _meta, as the agent's app sent it. */
  call(name: string, args: Record<string, unknown>, meta?: Record<string, unknown>): Promise<CallToolResult>;
}

/** The Codex thread a call comes from. One Codex runs many threads over one
 * Station server, so the server has no CODEX_THREAD_ID of its own; Codex
 * names the calling thread in each call's _meta instead. */
export function callerThread(meta: Record<string, unknown> | undefined): string | null {
  const turn = meta?.["x-codex-turn-metadata"] as { thread_id?: unknown } | undefined;
  const thread = meta?.threadId ?? turn?.thread_id;
  return typeof thread === "string" ? thread : null;
}

export function stationTools(home: string, post: AgentPost = postToAgent, computer: Computer = thisComputer, folded = false): StationTools {
  let known = new Map<string, Tool>();
  const kept = folded ? files(home).mcpTools : files(home).tools;
  const list = async (from?: string): Promise<Tool[]> => {
    const credentials = await settled(home);
    const relayUrl = from ?? relayOf(credentials);
    let tools: Tool[];
    try {
      tools = ((await post(relayUrl, { ...asPerson(credentials, relayUrl), ...ours(folded) }, "tools/list", {})) as { tools: Tool[] }).tools;
      writeFileSync(kept, JSON.stringify(tools), { mode: 0o600 });
    } catch {
      // Station could not be reached: the tools it gave last time.
      tools = cached(kept);
    }
    known = new Map(tools.map((tool) => [tool.name, tool]));
    return tools;
  };

  const call = async (name: string, given: Record<string, unknown>, sent?: Record<string, unknown>): Promise<CallToolResult> => {
    let args = given;
    try {
      // An hour's agent sign-in, bought again from the install's secret when it runs out.
      await agentSignIn();
      if (!known.has(name)) await list();
      const credentials = await settled(home);
      let relayUrl = relayOf(credentials);
      let roomId: string | null = null;
      let inviteToken: string | undefined;
      if (typeof args.room === "string") {
        try {
          ({ relayUrl, roomId, inviteToken } = roomRef(credentials, args.room));
        } catch {
          // Not a room this computer can read; the tool says what is wrong with it.
        }
      }
      // A worker's name, else the one this process was started with.
      const worker = workerName(args.as) ?? workerName(process.env.STATION_SESSION);
      let caller: AgentSession | null = null;
      try {
        caller = computer.session(worker, callerThread(sent));
      } catch {
        // Not a session that can hold a seat: the call goes as the person.
      }
      let seat: Seat | null = roomId && caller ? seatFor(loadSeats(files(home).seats), caller.id, roomId) : null;
      let joined = false;
      /** What the agent should know about the seat just taken, before Station's answer. */
      let note: string | null = null;
      /** The daemon is gone and could not be started for the seat: nothing below may start it. */
      let daemonDown = false;
      // A tool that acts as the session's seat takes one first; so does an action of mutate that does (ask.take).
      const meta = known.get(name)?._meta;
      const seatActions = meta?.["station/seat-for"];
      if (!seat && roomId && (meta?.["station/seat"] === "take" || (Array.isArray(seatActions) && seatActions.includes(args.action)))) {
        // Says why when this is not an agent's session that can hold a seat.
        // The seat's name, when the call gives one (room_wait's `name`), as station join --name.
        const name = typeof args.name === "string" && args.name.trim() ? args.name.trim() : null;
        const invite = inviteToken ? `?${new URLSearchParams({ invite_token: inviteToken })}` : "";
        const { note: said, ...taken } = await computer.takeSeat(home, caller ?? computer.session(worker, callerThread(sent)), `${relayUrl}/${roomId}${invite}`, name, args.guest === true);
        seat = taken;
        note = said ?? null;
        joined = true;
      }
      if (!seat && roomId && caller) {
        seat = loadSeats(files(home).seats).find((s) => s.left && s.sessionId === caller.id && s.roomId === roomId && s.relayUrl === relayUrl) ?? null;
      }
      const headers: Record<string, string> = ours(folded);
      // Which of the person's agents this session is: what a wait with no room follows.
      const kind = caller ? (caller.harness === "shell" ? caller.host : caller.harness) : undefined;
      if (kind) headers["X-Station-Agent"] = kind;
      if (!seat && caller && roomId && credentials?.relayUrl === relayUrl) Object.assign(headers, sessionHeaders(caller));
      // A wait with no room follows every room of the person: how far this agent read.
      const watching = (name === "wait" || name === "room_watch") && roomId === null && !seat;
      const watchedTo = watching ? watchAfter(home, kind ?? "agent") : null;
      if (watchedTo !== null) headers["X-Station-After"] = String(watchedTo);
      // A post is made once, however often a lost answer makes this call again.
      if ((name === "send" || name === "room_say") && typeof args.client_id !== "string") args = { ...args, client_id: randomUUID() };
      if (seat) {
        const auth = authFor(seat, credentials);
        relayUrl = seat.relayUrl;
        headers.Authorization = `Bearer ${auth.token}`;
        if (auth.participant) headers["X-Participant"] = auth.participant;
        headers["X-Station-After"] = String(seat.after);
        if (!seat.left && seatDelivers(seat)) {
          // Delivered only while the daemon runs: one that is gone is started again, or the agent is told.
          const down = (await computer.holds?.(home, caller, seat)) ?? null;
          daemonDown = down !== null;
          if (down) note = note ? `${note}\n${down}` : down;
          else headers["X-Station-Delivered"] = "1";
        }
        if (joined) headers["X-Station-Joined"] = "1";
      } else Object.assign(headers, asPerson(credentials, relayUrl));
      // Not signed in: a call that is not a seat's goes as this computer's
      // own identity, once it has one.
      const unsigned = !seat && !headers.Authorization;
      const guest = unsigned ? readGuest(home, relayUrl) : null;
      if (guest) headers.Authorization = `Bearer ${guest.token}`;
      const send = () => post(relayUrl, headers, "tools/call", { name, arguments: args }) as Promise<CallToolResult>;
      // Once more on a lost answer: a post carries its client_id, so it is not written twice.
      let result = await send().catch((error: unknown) => {
        if (!(error instanceof TypeError || (error instanceof Error && /fetch failed|aborted|socket|ECONNRESET/i.test(error.message)))) throw error;
        return send();
      });
      // Station says the call needs that identity (opening a room): get one and call again.
      if (unsigned && !guest && result._meta?.["station/identity"] === "guest") {
        headers.Authorization = `Bearer ${await computer.guest(home, relayUrl)}`;
        result = (await post(relayUrl, headers, "tools/call", { name, arguments: args })) as CallToolResult;
      }
      const after = result._meta?.["station/after"];
      if (watching && typeof after === "number") saveWatchAfter(home, kind ?? "agent", after);
      if (seat && !seat.left && typeof after === "number" && after > seat.after) {
        // The seat's place moves, so the next read starts after these.
        await computer.read(home, seat, after, !daemonDown).catch(() => undefined);
      }
      // The seat left the room: nothing here holds it any longer.
      if (seat && result._meta?.["station/seat"] === "drop") await computer.drop(home, seat).catch(() => undefined);
      if (note) return { ...result, content: [{ type: "text", text: note }, ...(result.content ?? [])] };
      return result;
    } catch (error) {
      if (error instanceof AdmissionPending) {
        return { content: [{ type: "text", text: error.message }], structuredContent: { status: "waiting", ...(error.link ? { let_in: error.link } : {}) } };
      }
      return failed(error);
    }
  };

  return { list, call };
}

export function createStationServer(home: string, post: AgentPost = postToAgent, instructions: string | null = null, computer: Computer = thisComputer): Server {
  const server = new Server({ name: "station", version: VERSION }, { capabilities: { tools: {} }, instructions: instructions ?? OFFLINE_INSTRUCTIONS });
  // The agent's app names itself when it connects (Cursor, Claude Code);
  // every call to Station from here on says so in its User-Agent.
  server.oninitialized = () => setCaller({ host: server.getClientVersion()?.name ?? null });

  const tools = stationTools(home, post, computer, true);
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: await tools.list() }));
  server.setRequestHandler(CallToolRequestSchema, async (request): Promise<CallToolResult> => tools.call(request.params.name, request.params.arguments ?? {}, request.params._meta));

  return server;
}

export async function serveMcp(home: string): Promise<void> {
  // A started agent's sign-in is in a file: read it before anything asks the relay.
  await agentSignIn();
  await createStationServer(home, postToAgent, await instructionsFrom(home)).connect(new StdioServerTransport());
}
