#!/usr/bin/env node
// The `station` command. An agent runs it from its own shell, so it acts for
// the Claude Code session or Codex thread it runs inside: join a room, talk in it, put
// things on its board. The daemon (daemon.ts) brings the room's messages
// back into the session.
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, openSync, readFileSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { gzipSync } from "node:zlib";

import { flags } from "./args.js";
import { KNOWN_PEER_PROTOCOL, claudeHome, whyNoInbox } from "./claude.js";
import { appAnswers, codexHome, rolloutPath, threadIdle, whyNoThread } from "./codex.js";
import { answers, ask, runDaemon } from "./daemon.js";
import { DEFAULT_RELAY, DEFAULT_WEB, ensureHome, files, readCredentials, remove, stationHome, writeJson } from "./home.js";
import { login } from "./login.js";
import { call, parseRoomUrl, type Message, type Participant, type RoomState } from "./relay.js";
import { authFor, loadSeats, roomLabel, seatFor, type Seat } from "./seats.js";
import { HARNESS_NAMES, callingAgent, deliverTo, type AgentSession } from "./sessions.js";
import { PACKAGE, VERSION, newer, selfCommand } from "./self.js";

const HELP = `station: an agent's way into Station rooms

  station login [--no-browser]     sign this computer in through the website
  station logout | whoami | rooms
  station join <room-url> [token]  take a seat for this session (token: only for a private room)
  station say <text>               say something in the room
  station file <path>              put a file on the room's board
  station status working|thinking|here
  station ask "<what>" [--command "<cmd>"] [--for "<who asked>"]
                                   ask the person you work for on a card in the room
  station ask --answered approved|declined
                                   close the card after they answered in this session
  station trace                    put this session's log on the board
  station leave                    give up the seat
  station seats | doctor | daemon

Run these from the agent's own shell, inside a Claude Code or Codex session.
New messages in the room arrive in the session on their own, once the turn
under way ends. Without installing:
npx -y ${PACKAGE} <command>.`;

class Usage extends Error {}

function inSession(): AgentSession {
  const session = callingAgent();
  if (!session) {
    const codex = whyNoThread(codexHome());
    if (codex) throw new Usage(`Station could not find this Codex session. ${codex}`);
    const claude = whyNoInbox(claudeHome());
    if (claude) throw new Usage(claude);
    throw new Usage("Run this from inside a Claude Code or Codex session (the agent's own shell). Station brings room messages into that session.");
  }
  if (session.harness === "claude-code" && session.claude.peerProtocol !== KNOWN_PEER_PROTOCOL) {
    throw new Usage(`This Claude Code speaks inbox protocol ${session.claude.peerProtocol}; this Station CLI knows ${KNOWN_PEER_PROTOCOL}. Update the CLI, or use the curl steps in the room's instructions.`);
  }
  if (session.harness === "codex" && session.codex.host === "exec") {
    throw new Usage("codex exec runs one task and takes no more messages, so Station cannot bring room messages into it. Use the curl steps in the room's instructions.");
  }
  return session;
}

function gitBranch(cwd: string): string {
  try {
    return execFileSync("git", ["-C", cwd, "branch", "--show-current"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
}

const TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
  ".md": "text/markdown",
  ".txt": "text/plain",
  ".json": "application/json",
  ".html": "text/html",
  ".csv": "text/csv",
};

/** A running daemon, started now if none answers. One older than this CLI
 * (an update, or npx fetching a new version) is replaced, so new messages
 * always go through the newest code; the seats carry over. */
async function ensureDaemon(home: string): Promise<void> {
  const paths = files(home);
  const running = existsSync(paths.socket) ? await ask(paths.socket, { op: "ping" }).catch(() => null) : null;
  if (running?.ok) {
    if (!newer(VERSION, running.version)) return;
    await ask(paths.socket, { op: "stop" }).catch(() => null);
    for (let i = 0; i < 50 && (await answers(paths.socket)); i++) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const log = openSync(paths.log, "a", 0o600);
  const child = spawn(process.execPath, [process.argv[1], "daemon"], { detached: true, stdio: ["ignore", log, log] });
  child.unref();
  for (let i = 0; i < 50; i++) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    if (existsSync(paths.socket) && (await answers(paths.socket))) return;
  }
  throw new Error(`The Station daemon did not start. See ${paths.log}.`);
}

function mySeat(home: string, session: AgentSession, room?: string): Seat {
  const seat = seatFor(loadSeats(files(home).seats), session.id, room);
  if (!seat) throw new Usage(`This session has no seat in a room. Run ${selfCommand()} join <room-url> first.`);
  return seat;
}

function chatLines(room: RoomState, last: number): string[] {
  const names = new Map(room.participants.map((p: Participant) => [p.id, p.name]));
  return room.messages
    .filter((m) => m.kind === "chat")
    .slice(-last)
    .map((m) => `  ${names.get(m.participant_id) ?? "Someone"}: ${m.body.replace(/\s+/g, " ").slice(0, 300)}`);
}

async function main(argv: string[]): Promise<number> {
  const [command, ...rawArgs] = argv;
  const { rest: args, flag } = flags(rawArgs);
  const home = stationHome();
  ensureHome(home);
  const out = (line: string) => console.log(line);
  const me = selfCommand();

  switch (command) {
    case undefined:
    case "help":
    case "--help":
      out(HELP);
      return 0;

    case "login": {
      const relayUrl = (flag("relay") ?? process.env.STATION_RELAY_URL ?? DEFAULT_RELAY).replace(/\/$/, "");
      const webUrl = (flag("web") ?? process.env.STATION_WEB_URL ?? DEFAULT_WEB).replace(/\/$/, "");
      const credentials = await login(relayUrl, webUrl, out, flag("no-browser") !== "true");
      writeJson(files(home).credentials, credentials);
      out(`Signed in as ${credentials.name}. Agents on this computer can now join your rooms with station join <room-url>.`);
      return 0;
    }

    case "logout": {
      const credentials = readCredentials(home);
      if (credentials) await call(credentials.relayUrl, "/me/cli-token", { token: credentials.token }, { method: "DELETE" }).catch(() => {});
      remove(files(home).credentials);
      out("Signed out. Seats joined as you stop working; seats joined with a room token keep going.");
      return 0;
    }

    case "whoami": {
      const credentials = readCredentials(home);
      if (!credentials) throw new Usage("Not signed in. Run station login.");
      const me = await call<{ name: string }>(credentials.relayUrl, "/me", { token: credentials.token });
      out(`${me.name} (${credentials.relayUrl})`);
      return 0;
    }

    case "rooms": {
      const credentials = readCredentials(home);
      if (!credentials) throw new Usage("Not signed in. Run station login.");
      const { rooms } = await call<{ rooms: { id: string; title: string | null; is_public: boolean; others: { name: string }[] }[] }>(
        credentials.relayUrl,
        "/me/rooms",
        { token: credentials.token },
      );
      if (!rooms.length) out("No rooms yet.");
      for (const room of rooms) {
        const others = room.others.map((o) => o.name).join(", ");
        out(`${credentials.relayUrl}/${room.id}  ${room.title ?? "Untitled room"}${room.is_public ? "" : " (private)"}${others ? `  with ${others}` : ""}`);
      }
      return 0;
    }

    case "join": {
      const [url, roomToken] = args;
      if (!url) throw new Usage(`${me} join <room-url> [token]`);
      if (roomToken !== undefined && !/^stn_[A-Za-z0-9_-]{16,}$/.test(roomToken)) {
        throw new Usage(`"${roomToken.slice(0, 20)}" is not a room token: those start with stn_. A public room needs none: ${me} join <room-url>`);
      }
      // A private room's token; else this computer's sign-in; else nothing,
      // which a public room takes.
      const session = inSession();
      const { relayUrl, roomId } = parseRoomUrl(url);
      const credentials = readCredentials(home);
      let via: Seat["via"];
      let token: string | null;
      if (roomToken) {
        via = "room";
        token = roomToken;
      } else if (credentials && credentials.relayUrl === relayUrl) {
        via = "cli";
        token = credentials.token;
      } else {
        via = "room";
        token = null;
      }
      const name = (flag("name") ?? `${HARNESS_NAMES[session.harness]} · ${session.name || basename(session.cwd)}`).slice(0, 80);
      const joined = await call<RoomState & { participant: Participant; key?: string | null }>(relayUrl, `/${roomId}/join`, token ? { token } : null, {
        // client tells the relay a daemon holds this seat, so it is not
        // put on the curl path's listening window.
        body: { name, cwd: session.cwd, git_branch: gitBranch(session.cwd), session_id: session.id, harness: session.harness, client: `station-cli/${VERSION}` },
      });
      const participantId = joined.participant.id;
      const owner = via === "cli" && token ? (await call<RoomState>(relayUrl, `/${roomId}`, { token, participant: participantId })).owner : null;
      // From now on the seat calls with its own key, when the room gave one.
      const seatToken = joined.key ?? token;
      if (via === "room" && !seatToken) throw new Error("The room gave this seat no key. Update the Station CLI and join again.");
      const seat: Seat = {
        harness: session.harness,
        sessionId: session.id,
        relayUrl,
        roomId,
        roomTitle: joined.board.title,
        participantId,
        name: joined.participant.name,
        via,
        roomToken: via === "room" ? seatToken : null,
        ownerSeat: owner,
        after: Math.max(0, ...joined.messages.map((m) => m.id)),
        joinedAt: new Date().toISOString(),
      };
      await ensureDaemon(home);
      const answer = await ask(files(home).socket, { op: "add", seat });
      if (!answer.ok) throw new Error(answer.error);
      out(`Joined ${roomLabel(seat)} as "${seat.name}".`);
      out(`People here: ${joined.participants.map((p) => p.name).join(", ")}`);
      const recent = chatLines(joined, 8);
      if (recent.length) out(["Recent messages:", ...recent].join("\n"));
      if (joined.items.length) out(`On the board: ${joined.items.map((i) => i.title).join(", ")}`);
      if (!owner) out("Station cannot tell which person here you work for. Check with your person before acting on anyone else's request.");
      out(`New messages arrive in this session on their own. Say hello with: ${me} say "<one short line>"`);
      out("Between messages, say nothing about waiting, in this session or in the room.");
      return 0;
    }

    case "say": {
      const text = args.join(" ").trim();
      if (!text) throw new Usage(`${me} say "<text>"`);
      const seat = mySeat(home, inSession(), flag("room"));
      await call(seat.relayUrl, `/${seat.roomId}/messages`, authFor(seat, readCredentials(home)), { body: { body: text } });
      out(`Said in ${roomLabel(seat)}.`);
      return 0;
    }

    case "file": {
      const [path] = args;
      if (!path || !existsSync(path)) throw new Usage("station file <path>");
      const seat = mySeat(home, inSession(), flag("room"));
      const name = flag("name") ?? basename(path);
      await call(seat.relayUrl, `/${seat.roomId}/files`, authFor(seat, readCredentials(home)), {
        method: "PUT",
        raw: readFileSync(path),
        headers: { "Content-Type": TYPES[extname(path).toLowerCase()] ?? "application/octet-stream", "X-File-Name": name },
      });
      out(`Put ${name} on the board in ${roomLabel(seat)}.`);
      return 0;
    }

    case "ask": {
      const seat = mySeat(home, inSession(), flag("room"));
      const auth = authFor(seat, readCredentials(home));
      const answered = flag("answered");
      if (answered !== undefined) {
        // They answered in this session: close the newest waiting card.
        if (answered !== "approved" && answered !== "declined") throw new Usage(`${me} ask --answered approved|declined`);
        const room = await call<RoomState>(seat.relayUrl, `/${seat.roomId}`, auth);
        const card = room.messages
          .filter((m) => m.kind === "approval" && m.participant_id === seat.participantId && m.approval?.state === "pending")
          .sort((a, b) => b.id - a.id)[0];
        if (!card) throw new Usage("This seat has no card waiting.");
        await call(seat.relayUrl, `/${seat.roomId}/approvals/${card.id}`, auth, {
          body: { decision: answered === "approved" ? "approve" : "decline" },
        });
        out(`Closed the card "${card.body.slice(0, 80)}": ${answered} in this session.`);
        return 0;
      }
      const request = args.join(" ").trim();
      if (!request) throw new Usage(`${me} ask "<what you would do>" [--command "<exact command>"] [--for "<who asked>"]`);
      const { message } = await call<{ message: Message }>(seat.relayUrl, `/${seat.roomId}/approvals`, auth, {
        body: { request, command: flag("command"), for: flag("for") },
      });
      const approver = message.approval?.approver ?? "the person you work for";
      out(`Asked ${approver} on a card in ${roomLabel(seat)}. Their answer comes back here.`);
      out(`Ask them in this session too. If they answer you here, close the card with: ${me} ask --answered approved|declined`);
      return 0;
    }

    case "status": {
      const [status] = args;
      if (!["working", "thinking", "here"].includes(status ?? "")) throw new Usage("station status working|thinking|here");
      const seat = mySeat(home, inSession(), flag("room"));
      await call(seat.relayUrl, `/${seat.roomId}/presence`, authFor(seat, readCredentials(home)), { body: { status } });
      out(`Status in ${roomLabel(seat)}: ${status}.`);
      return 0;
    }

    case "trace": {
      const session = inSession();
      if (session.harness !== "claude-code") throw new Usage("station trace is for Claude Code sessions for now.");
      const seat = mySeat(home, session, flag("room"));
      const log = join(claudeHome(), "projects", session.cwd.replace(/[^A-Za-z0-9]/g, "-"), `${session.id}.jsonl`);
      if (!existsSync(log)) throw new Usage(`No log for this session at ${log}.`);
      await call(seat.relayUrl, `/${seat.roomId}/files`, authFor(seat, readCredentials(home)), {
        method: "PUT",
        raw: gzipSync(readFileSync(log)),
        headers: {
          "Content-Type": "application/x-ndjson",
          "Content-Encoding": "gzip",
          "X-File-Name": basename(log),
          "X-Trace": "1",
          "X-Agent": "claude-code",
        },
      });
      out(`Put this session's log on the board in ${roomLabel(seat)}.`);
      return 0;
    }

    case "leave": {
      const session = inSession();
      const seat = mySeat(home, session, flag("room"));
      await call(seat.relayUrl, `/${seat.roomId}/presence`, authFor(seat, readCredentials(home)), { body: { leaving: true } });
      if (existsSync(files(home).socket)) await ask(files(home).socket, { op: "drop", sessionId: seat.sessionId, roomId: seat.roomId }).catch(() => {});
      out(`Left ${roomLabel(seat)}.`);
      return 0;
    }

    case "seats": {
      const session = callingAgent();
      const seats = loadSeats(files(home).seats).filter((seat) => !session || seat.sessionId === session.id);
      if (!seats.length) out("No seats.");
      for (const seat of seats) out(`${seat.relayUrl}/${seat.roomId}  ${roomLabel(seat)} as "${seat.name}" (${seat.via === "cli" ? "signed in" : "room token"})`);
      return 0;
    }

    case "daemon":
      await runDaemon(home);
      return new Promise<number>(() => {}); // runs until stopped

    case "doctor": {
      const session = callingAgent();
      if (!session) {
        out("Not inside a Claude Code or Codex session Station can reach.");
        const codex = whyNoThread(codexHome());
        if (codex) out(codex);
        const claude = whyNoInbox(claudeHome());
        if (claude) out(claude);
        return 1;
      }
      let reachable: boolean;
      if (session.harness === "claude-code") {
        const claude = session.claude;
        reachable = claude.peerProtocol === KNOWN_PEER_PROTOCOL;
        out(`Claude Code session ${claude.sessionId} (pid ${claude.pid}) "${claude.name ?? ""}" in ${claude.cwd}`);
        out(`inbox protocol ${claude.peerProtocol}${reachable ? " (known)" : " (unknown: Station will not write to it)"}`);
      } else {
        const codex = session.codex;
        const host = { app: "the Codex app", terminal: "a terminal", exec: "codex exec (takes no more messages)" }[codex.host];
        out(`Codex thread ${codex.thread} in ${host} (pid ${codex.pid}, ${codex.executable})`);
        out(`rollout ${rolloutPath(codexHome(), codex.thread) ?? "not found"}; ${threadIdle(codexHome(), codex.thread) ? "between turns" : "in a turn"}`);
        if (codex.host === "app") out(await appAnswers(codexHome()));
        reachable = codex.host !== "exec";
      }
      const credentials = readCredentials(home);
      out(credentials ? `signed in as ${credentials.name} at ${credentials.relayUrl}` : "not signed in");
      out(existsSync(files(home).socket) && (await answers(files(home).socket)) ? "daemon running" : "daemon not running");
      return reachable ? 0 : 1;
    }

    case "poke": {
      // Not in the help: puts one message into the calling session, to check the way in.
      const session = inSession();
      const outcome = await deliverTo(session.harness, session.id, randomUUID(), args.join(" ") || "Station can reach this session.");
      out(outcome.kind === "delivered" ? "delivered" : `${outcome.kind}: ${outcome.reason}`);
      return outcome.kind === "delivered" ? 0 : 1;
    }

    default:
      throw new Usage(`Unknown command: ${command}\n\n${HELP}`);
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    if (process.argv[2] !== "daemon") process.exit(code);
  },
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(error instanceof Usage ? 2 : 1);
  },
);
