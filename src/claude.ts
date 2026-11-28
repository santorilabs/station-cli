// Claude Code sessions on this computer, and the way into one.
//
// Claude Code registers every running session in
// `<claude home>/sessions/<pid>.json`, with the path of an inbox socket it
// listens on (`messagingSocketPath`) and the version of the protocol it
// speaks there (`peerProtocol`). The socket takes a token, `peerToken` in
// the matching `<pid>.<hash>.key`, readable only by this user. Two JSON
// lines put a user message into the session at its next turn boundary.
// Claude Code labels it as coming from another session, and its own
// `crossSessionInbound` setting may hold it for the person's approval.
//
// Agent Relay's daemon delivers the same way; its reading of the protocol
// (crates/relay-node/src/relay/claude.rs) is what this follows.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync, statSync } from "node:fs";
import { connect } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";

/** The only inbox protocol this speaks. A session on another version gets nothing. */
export const KNOWN_PEER_PROTOCOL = 1;
/** One line on the socket may be at most this long. */
export const MAX_LINE_BYTES = 1_000_000;
const SOCKET_TIMEOUT_MS = 5_000;

export interface ClaudeSession {
  pid: number;
  sessionId: string;
  /** Its inbox; null when it runs without one (then only Station's hooks reach it). */
  socketPath: string | null;
  peerProtocol: number;
  /** When the process started: on macOS the UTC `ctime` string `ps -o
   * lstart=` prints, on Linux the clock ticks since boot in field 22 of
   * `/proc/<pid>/stat`. */
  procStart: string | null;
  cwd: string;
  name: string | null;
  status: string | null;
  /** How it was started: "cli" in a terminal, "sdk-cli" for `claude -p`,
   * which runs one turn and ends, so nothing waits for messages put into it. */
  entrypoint?: string | null;
}

export type Outcome =
  | { kind: "delivered" }
  /** Nothing was written; trying again later is safe. */
  | { kind: "retry"; reason: string }
  /** The message may have reached the session; never send it again. */
  | { kind: "in-doubt"; reason: string };

/** One fact about one process; null when the process is gone. `starttime`
 * is the Linux start clock (field 22 of `/proc/<pid>/stat`), null where
 * there is no /proc. The rest are `ps` fields. */
export type Ps = (pid: number, field: "ppid" | "lstart" | "starttime" | "comm" | "args") => string | null;

/** Start times in UTC: Claude Code records `procStart` that way, and `ps`
 * prints local time unless told otherwise. */
export const systemPs: Ps = (pid, field) => {
  if (field === "starttime") return procStatStart(pid);
  try {
    const out = execFileSync("ps", ["-o", `${field}=`, "-p", String(pid)], { encoding: "utf8", env: { ...process.env, TZ: "UTC" } }).trim();
    return out || null;
  } catch {
    return null;
  }
};

/** Field 22 of `/proc/<pid>/stat`: the process's start, in clock ticks
 * since boot. The command name in field 2 may hold spaces, so the fields
 * are counted from after its closing parenthesis. */
function procStatStart(pid: number): string | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const rest = stat.slice(stat.lastIndexOf(")") + 2).split(/\s+/);
    return rest[19] ?? null;
  } catch {
    return null;
  }
}

/** Whether a recorded `procStart` is the Linux form. */
const isTicks = (start: string | null) => start !== null && /^\d+$/.test(start.trim());

export function claudeHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
}

/** A session's transcript, `projects/<folder>/<id>.jsonl`, found by its id
 * so it does not depend on how Claude Code names the folder. */
export function transcriptPath(home: string, sessionId: string): string | null {
  const root = join(home, "projects");
  if (!existsSync(root)) return null;
  for (const folder of readdirSync(root)) {
    const path = join(root, folder, `${sessionId}.jsonl`);
    if (existsSync(path)) return path;
  }
  return null;
}

/** The folder a transcript's session ran in: the first `cwd` its opening lines give. */
function transcriptFolder(path: string): string | null {
  let head: string;
  try {
    const file = openSync(path, "r");
    try {
      const bytes = Buffer.alloc(65_536);
      head = bytes.toString("utf8", 0, readSync(file, bytes, 0, bytes.length, 0));
    } finally {
      closeSync(file);
    }
  } catch {
    return null;
  }
  for (const line of head.split("\n")) {
    try {
      const cwd = (JSON.parse(line) as { cwd?: unknown }).cwd;
      if (typeof cwd === "string" && cwd) return existsSync(cwd) ? cwd : null;
    } catch {
      // A line cut off at the end of what was read, or not a record.
    }
  }
  return null;
}

/** The folder Claude Code worked in last on this computer: the transcript
 * written to last, while its folder is there. Null when Claude Code has no
 * session here. Station only reads these files. */
export function lastFolder(home: string): string | null {
  const root = join(home, "projects");
  const found: { path: string; at: number }[] = [];
  try {
    for (const folder of readdirSync(root)) {
      let names: string[];
      try {
        names = readdirSync(join(root, folder));
      } catch {
        continue;
      }
      for (const name of names) {
        if (!name.endsWith(".jsonl")) continue;
        const path = join(root, folder, name);
        try {
          found.push({ path, at: statSync(path).mtimeMs });
        } catch {
          // Gone since it was listed.
        }
      }
    }
  } catch {
    return null;
  }
  // Past these, a person with many deleted folders gets none.
  for (const { path } of found.sort((a, b) => b.at - a.at).slice(0, 50)) {
    const cwd = transcriptFolder(path);
    if (cwd) return cwd;
  }
  return null;
}

function registry(home: string): string {
  return join(home, "sessions");
}

const sameStart = (a: string | null, b: string | null) =>
  a !== null && b !== null && a.replace(/\s+/g, " ").trim() === b.replace(/\s+/g, " ").trim();

/** The session registered for `pid`, or null. */
export function readSession(home: string, pid: number): ClaudeSession | null {
  const path = join(registry(home), `${pid}.json`);
  if (!existsSync(path)) return null;
  let record: Record<string, unknown>;
  try {
    record = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
  const text = (key: string) => (typeof record[key] === "string" ? (record[key] as string) : null);
  const sessionId = text("sessionId");
  // No inbox socket: Station's hooks can still reach it (hooks.ts).
  const socketPath = text("messagingSocketPath");
  if (!sessionId) return null;
  return {
    pid,
    sessionId,
    socketPath,
    peerProtocol: typeof record.peerProtocol === "number" ? record.peerProtocol : 0,
    procStart: text("procStart"),
    cwd: text("cwd") ?? "",
    name: text("name"),
    status: text("status"),
    entrypoint: text("entrypoint"),
  };
}

/** The live session `pid` runs: registered, and the registry's start time
 * is the running process's, so a file left by an earlier process that had
 * the same pid never counts. */
export function liveSession(home: string, pid: number, ps: Ps = systemPs): ClaudeSession | null {
  const session = readSession(home, pid);
  if (!session) return null;
  const running = ps(pid, isTicks(session.procStart) ? "starttime" : "lstart");
  return sameStart(session.procStart, running) ? session : null;
}

/** The Claude Code session this process runs inside: the nearest ancestor
 * with a live registry entry. Commands an agent runs from its shell tool
 * are its descendants. */
export function callingSession(home: string, from: number = process.ppid, ps: Ps = systemPs): ClaudeSession | null {
  let pid = from;
  for (let hops = 0; hops < 25 && pid > 1; hops++) {
    const session = liveSession(home, pid, ps);
    if (session) return session;
    const parent = Number(ps(pid, "ppid"));
    if (!Number.isInteger(parent) || parent <= 1 || parent === pid) return null;
    pid = parent;
  }
  return null;
}

/** Why no calling session was found, when the reason is a Claude Code that
 * runs without an inbox: it registered the process but no socket path. It
 * says so at startup and in /status, most often because its socket
 * directory was refused (a /tmp without the sticky bit). Null when no
 * ancestor is a Claude Code at all. */
export function whyNoInbox(home: string, from: number = process.ppid, ps: Ps = systemPs): string | null {
  let pid = from;
  for (let hops = 0; hops < 25 && pid > 1; hops++) {
    const path = join(registry(home), `${pid}.json`);
    if (existsSync(path)) {
      try {
        const record = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
        if (typeof record.sessionId === "string" && typeof record.messagingSocketPath !== "string") {
          return "This Claude Code session runs without an inbox, so Station cannot bring room messages into it. Its startup notice (or /status) says why; often the socket directory was refused. Fix that and start Claude Code again, or use the curl steps in the room's instructions.";
        }
      } catch {
        // not a registry file we can read
      }
    }
    const parent = Number(ps(pid, "ppid"));
    if (!Number.isInteger(parent) || parent <= 1 || parent === pid) return null;
    pid = parent;
  }
  return null;
}

/** The session with this id among the live ones; its pid changes when it is
 * resumed in a new process. */
export function sessionById(home: string, sessionId: string, ps: Ps = systemPs): ClaudeSession | null {
  if (!existsSync(registry(home))) return null;
  for (const name of readdirSync(registry(home))) {
    const match = /^(\d+)\.json$/.exec(name);
    if (!match) continue;
    const session = liveSession(home, Number(match[1]), ps);
    if (session?.sessionId === sessionId) return session;
  }
  return null;
}

/** The inbox token: the `<pid>.<hash>.key` whose recorded start is the
 * session's; a key without a start only when it is the pid's one key.
 * Never logged. */
export function peerToken(home: string, session: ClaudeSession): string | null {
  const keys: { token: string; start: string | null }[] = [];
  for (const name of readdirSync(registry(home))) {
    if (!name.startsWith(`${session.pid}.`) || !name.endsWith(".key")) continue;
    try {
      const record = JSON.parse(readFileSync(join(registry(home), name), "utf8")) as Record<string, unknown>;
      if (typeof record.peerToken === "string" && record.peerToken) {
        keys.push({ token: record.peerToken, start: typeof record.procStart === "string" ? record.procStart : null });
      }
    } catch {
      // not a key we can read
    }
  }
  const matching = keys.find((key) => sameStart(key.start, session.procStart));
  if (matching) return matching.token;
  return keys.length === 1 && keys[0].start === null ? keys[0].token : null;
}

/** The two lines: authentication, then the message. */
export function peerFrames(token: string, messageId: string, text: string): { auth: string; message: string } {
  const auth = `${JSON.stringify({ type: "auth", token })}\n`;
  const message = `${JSON.stringify({
    type: "user",
    msg_id: messageId,
    uuid: randomUUID().toUpperCase(),
    priority: "next",
    message: { role: "user", content: text },
  })}\n`;
  if (Buffer.byteLength(message) > MAX_LINE_BYTES) throw new Error(`The message is longer than the ${MAX_LINE_BYTES} bytes a session accepts.`);
  return { auth, message };
}

function writeFrames(socketPath: string, frames: { auth: string; message: string }): Promise<Outcome> {
  return new Promise((resolve) => {
    let stage: "connecting" | "auth" | "message" | "sent" = "connecting";
    const socket = connect(socketPath);
    const done = (outcome: Outcome) => {
      socket.destroy();
      resolve(outcome);
    };
    socket.setTimeout(SOCKET_TIMEOUT_MS, () =>
      done(stage === "sent" ? { kind: "delivered" } : stage === "message" ? { kind: "in-doubt", reason: "The inbox stopped reading while sending." } : { kind: "retry", reason: "The inbox did not answer." }),
    );
    socket.on("error", (error) =>
      done(stage === "message" ? { kind: "in-doubt", reason: `The inbox connection broke while sending: ${error.message}` } : { kind: "retry", reason: `Could not reach the session's inbox: ${error.message}` }),
    );
    socket.on("connect", () => {
      stage = "auth";
      socket.write(frames.auth, () => {
        stage = "message";
        socket.write(frames.message, () => {
          stage = "sent";
          // Let the session read both lines before the connection closes.
          socket.end();
          setTimeout(() => done({ kind: "delivered" }), 1_000).unref();
        });
      });
    });
    socket.on("close", () => {
      if (stage === "sent") resolve({ kind: "delivered" });
    });
  });
}

/** Puts `text` into the session as a user message. `delivered` means the
 * bytes were handed over, not that Claude has read them yet. */
export async function deliver(home: string, session: ClaudeSession, messageId: string, text: string, ps: Ps = systemPs): Promise<Outcome> {
  if (!session.socketPath) return { kind: "retry", reason: "This Claude Code session has no inbox. Station's hooks bring messages in when its next turn starts." };
  if (session.peerProtocol !== KNOWN_PEER_PROTOCOL) {
    return { kind: "retry", reason: `That session speaks inbox protocol ${session.peerProtocol}; Station knows ${KNOWN_PEER_PROTOCOL}.` };
  }
  // The session must still be the process that registered, or the token
  // would go to whoever holds the pid now.
  if (!liveSession(home, session.pid, ps)) return { kind: "retry", reason: "That Claude Code session is not running." };
  const token = peerToken(home, session);
  if (!token) return { kind: "retry", reason: "Could not read that session's inbox key." };
  let frames: { auth: string; message: string };
  try {
    frames = peerFrames(token, messageId, text);
  } catch (error) {
    return { kind: "retry", reason: error instanceof Error ? error.message : String(error) };
  }
  return writeFrames(session.socketPath!, frames);
}
