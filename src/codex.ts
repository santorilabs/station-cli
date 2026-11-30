// Codex threads on this computer, and the two ways into one.
//
// Codex gives every shell command it runs `CODEX_THREAD_ID`, and a Codex
// process holds `<codex home>/thread-writer-locks/<thread>.lock` open while
// the thread is live. The nearest `codex` above the caller holding that
// lock is the thread's host:
//
// - Terminal Codex: `codex queue --thread <id> --message=<text>` puts the
//   message in Codex's own queue, first in, first out. The terminal runs
//   it as a turn when its current one allows.
// - The Codex app (`codex app-server` under ChatGPT.app): its window
//   router at `<codex home>/ipc/ipc.sock` asks the window that has the
//   thread open to start a turn. Only while the thread is idle, so a
//   message waits for the turn under way to end, as it does in Claude Code.
//
// Agent Relay (crates/relay-node/src/relay/codex/) reads Codex the same
// way; queue.rs, ipc.rs and rollout.rs are what this follows. It also
// installs a Codex hook to deliver inside a running turn; Station leaves
// the person's Codex settings alone.
import { execFile, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync, statSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import * as zlib from "node:zlib";

import { systemPs, type Outcome, type Ps } from "./claude.js";

export interface CodexSession {
  thread: string;
  /** The Codex process that holds the thread's lock. */
  pid: number;
  procStart: string | null;
  /** That process's own binary, so delivery never depends on PATH. */
  executable: string;
  /** "app": the Codex app's app-server. "terminal": a Codex in a terminal,
   * or the shared app-server it runs on. "exec": `codex exec`, one task with
   * nobody to take more. */
  host: "app" | "terminal" | "exec";
}

/** Pids that hold a file open. */
export type Holders = (path: string) => number[];

export const systemHolders: Holders = (path) => {
  try {
    return execFileSync("lsof", ["-t", path], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      env: { ...process.env, PATH: `${process.env.PATH ?? ""}:/usr/sbin:/usr/bin` },
    })
      .split("\n")
      .map((line) => Number(line.trim()))
      .filter((pid) => Number.isInteger(pid) && pid > 0);
  } catch {
    return []; // lsof exits 1 when nobody holds it
  }
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function codexHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.CODEX_HOME || join(homedir(), ".codex");
}

export const lockPath = (home: string, thread: string) => join(home, "thread-writer-locks", `${thread}.lock`);

/** Which kind of Codex a process is, from its arguments. The Codex app runs
 * its app-server over stdio. Terminal Codex starts a shared one that listens
 * on a socket (`app-server --listen unix:// --managed-daemon`) and holds the
 * thread there; the terminal still takes `codex queue`. */
export function hostOf(executable: string, args: string): CodexSession["host"] {
  // The arguments also carry a terminal Codex's first prompt, so only the
  // subcommand counts: the first word that is not a flag or a flag's value.
  const rest = args.startsWith(executable) ? args.slice(executable.length) : args.replace(/^\S+/, "");
  const words = rest.trim().split(/\s+/).filter(Boolean);
  let subcommand: string | undefined;
  for (let i = 0; i < words.length; i++) {
    if (words[i].startsWith("-")) {
      if (VALUE_FLAGS.has(words[i])) i++;
      continue;
    }
    subcommand = words[i];
    break;
  }
  if (subcommand === "app-server") return words.some((word) => word.startsWith("--listen")) ? "terminal" : "app";
  if (subcommand === "exec" || subcommand === "e") return "exec";
  return "terminal";
}

/** Codex's flags that take a value as the next word. */
const VALUE_FLAGS = new Set([
  "-c",
  "--config",
  "-s",
  "--sandbox",
  "-a",
  "--ask-for-approval",
  "-m",
  "--model",
  "-p",
  "--profile",
  "-C",
  "--cd",
  "-i",
  "--image",
  "--enable",
  "--disable",
  "--remote",
  "--remote-auth-token-env",
  "--add-dir",
  "--local-provider",
]);

function describe(home: string, thread: string, pid: number, ps: Ps, holders: Holders): CodexSession | null {
  const executable = ps(pid, "comm");
  if (!executable || basename(executable) !== "codex") return null;
  if (!holders(lockPath(home, thread)).includes(pid)) return null;
  return { thread, pid, procStart: ps(pid, "lstart"), executable, host: hostOf(executable, ps(pid, "args") ?? "") };
}

/** A thread seen from inside Codex's sandbox: its rollout's first line says
 * which Codex started it (the app, `codex exec`, or a terminal). */
export function sandboxedThread(home: string, thread: string, env: NodeJS.ProcessEnv = process.env): CodexSession | null {
  const rollout = rolloutPath(home, thread);
  if (!rollout || !existsSync(lockPath(home, thread))) return null;
  let originator = "";
  try {
    const first = JSON.parse(firstLine(rollout)) as { payload?: { originator?: string } };
    originator = first.payload?.originator ?? "";
  } catch {
    return null;
  }
  const host: CodexSession["host"] = /desktop|app/i.test(originator) ? "app" : /exec/i.test(originator) ? "exec" : "terminal";
  return { thread, pid: 0, procStart: null, executable: env.CODEX_EXECUTABLE ?? "codex", host };
}

/** A rollout's first line (its session_meta), read without the rest of
 * a plain file. It carries Codex's instructions, so it can run long. */
function firstLine(path: string): string {
  if (path.endsWith(".zst")) return unzst(path).toString("utf8").split("\n")[0];
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(1024 * 1024);
    const read = readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, read).toString("utf8").split("\n")[0];
  } finally {
    closeSync(fd);
  }
}

/** The folder the thread runs in, from its rollout's session_meta, while
 * that folder is there. */
export function threadFolder(home: string, thread: string): string | null {
  const rollout = rolloutPath(home, thread);
  return rollout ? rolloutFolder(rollout) : null;
}

function rolloutFolder(rollout: string): string | null {
  try {
    const cwd = (JSON.parse(firstLine(rollout)) as { payload?: { cwd?: unknown } }).payload?.cwd;
    return typeof cwd === "string" && existsSync(cwd) ? cwd : null;
  } catch {
    return null;
  }
}

/** The folder Codex worked in last on this computer: the thread written to
 * last (a resumed older chat writes to its old rollout), while its folder
 * is there. Null when Codex has no thread here. */
export function lastFolder(home: string): string | null {
  const written = (path: string) => {
    try {
      return statSync(path).mtimeMs;
    } catch {
      return 0;
    }
  };
  const newest = [...rollouts(home)].map((path) => ({ path, at: written(path) })).sort((a, b) => b.at - a.at);
  // Past these, a person with many deleted folders gets none.
  for (const { path } of newest.slice(0, 50)) {
    const cwd = rolloutFolder(path);
    if (cwd) return cwd;
  }
  return null;
}

/** The Codex thread this process runs inside: `CODEX_THREAD_ID`, vouched for
 * by the nearest `codex` above it holding the thread's lock. */
export function callingThread(
  home: string,
  env: NodeJS.ProcessEnv = process.env,
  from: number = process.ppid,
  ps: Ps = systemPs,
  holders: Holders = systemHolders,
): CodexSession | null {
  const thread = env.CODEX_THREAD_ID?.trim().toLowerCase();
  if (!thread || !UUID.test(thread)) return null;
  let pid = from;
  for (let hops = 0; hops < 64 && pid > 1; hops++) {
    const executable = ps(pid, "comm");
    if (!executable) break;
    if (basename(executable) === "codex") return describe(home, thread, pid, ps, holders);
    const parent = Number(ps(pid, "ppid"));
    if (!Number.isInteger(parent) || parent <= 1 || parent === pid) break;
    pid = parent;
  }
  // Codex's own sandbox hides the Codex above a command it runs: on macOS
  // ps and lsof are refused, and on Linux the command runs in a process
  // namespace of its own, whose first process is the sandbox's and not the
  // thread's Codex. The thread is then vouched for by its own files: its
  // rollout, and its writer lock while it is loaded.
  return inCodexSandbox(env, ps) ? sandboxedThread(home, thread, env) : null;
}

/** Whether this process runs in Codex's sandbox. Codex sets CODEX_SANDBOX
 * on macOS, and CODEX_SANDBOX_NETWORK_DISABLED wherever the sandbox has no
 * network (Linux sets only this one). A Linux sandbox with network sets
 * neither, but its first process is Codex's. */
function inCodexSandbox(env: NodeJS.ProcessEnv = process.env, ps: Ps = systemPs): boolean {
  if (env.CODEX_SANDBOX || env.CODEX_SANDBOX_NETWORK_DISABLED) return true;
  const first = ps(1, "comm");
  return !!first && basename(first) === "codex";
}

/** Why `callingThread` found nothing, step by step, for a process Codex
 * started (it has `CODEX_THREAD_ID`); null when it is not one. */
export function whyNoThread(
  home: string,
  env: NodeJS.ProcessEnv = process.env,
  from: number = process.ppid,
  ps: Ps = systemPs,
  holders: Holders = systemHolders,
): string | null {
  const raw = env.CODEX_THREAD_ID;
  if (raw === undefined) return null;
  const thread = raw.trim().toLowerCase();
  if (!UUID.test(thread)) return `CODEX_THREAD_ID is "${raw.slice(0, 60)}", not a thread id.`;
  const chain: string[] = [];
  let pid = from;
  for (let hops = 0; hops < 64 && pid > 1; hops++) {
    const executable = ps(pid, "comm");
    if (!executable) {
      chain.push(`${pid} (cannot see it)`);
      return `Station cannot look at the processes above it (${chain.join(" -> ")}). Codex's sandbox may hide them: run the station command again with full access.`;
    }
    chain.push(`${pid} ${basename(executable)}`);
    if (basename(executable) === "codex") {
      const holding = holders(lockPath(home, thread));
      if (!holding.length && !existsSync(lockPath(home, thread))) return `No Codex has thread ${thread} open (no ${lockPath(home, thread)}).`;
      if (!holding.length) return `Station cannot see who holds ${lockPath(home, thread)}. Codex's sandbox may hide it: run the station command again with full access.`;
      return `The Codex above this command (${chain.join(" -> ")}) does not hold thread ${thread}; pid ${holding.join(", ")} does.`;
    }
    const parent = Number(ps(pid, "ppid"));
    if (!Number.isInteger(parent) || parent <= 1 || parent === pid) break;
    pid = parent;
  }
  return `No codex process above this command (${chain.join(" -> ")}).`;
}

/** The Codex that holds `thread` now; a thread resumed elsewhere is found
 * again. Null when no Codex has it open. */
export function liveThread(home: string, thread: string, ps: Ps = systemPs, holders: Holders = systemHolders): CodexSession | null {
  for (const pid of holders(lockPath(home, thread))) {
    const session = describe(home, thread, pid, ps, () => [pid]);
    if (session) return session;
  }
  return null;
}

/** The thread's rollout: `sessions/<yyyy>/<mm>/<dd>/rollout-…-<thread>.jsonl`,
 * newest day first. Codex compresses older rollouts in place to
 * `.jsonl.zst`; the plain file wins when both are there. */
export function rolloutPath(home: string, thread: string): string | null {
  for (const names of rolloutDays(home)) {
    const found = names.find((file) => file.endsWith(`-${thread}.jsonl`)) ?? names.find((file) => file.endsWith(`-${thread}.jsonl.zst`));
    if (found) return found;
  }
  return null;
}

/** Each day's rollouts, newest day first and newest first within it. */
function* rolloutDays(home: string): Generator<string[]> {
  const root = join(home, "sessions");
  // A file where a folder is expected (Finder's .DS_Store), or a folder gone since it was listed, holds no threads.
  const down = (dir: string) => {
    try {
      return readdirSync(dir).sort().reverse();
    } catch {
      return [];
    }
  };
  for (const year of down(root))
    for (const month of down(join(root, year)))
      for (const day of down(join(root, year, month))) {
        const dir = join(root, year, month, day);
        yield down(dir).filter((file) => file.startsWith("rollout-")).map((file) => join(dir, file));
      }
}

function* rollouts(home: string): Generator<string> {
  for (const names of rolloutDays(home)) yield* names;
}

const TAIL_BYTES = 4 * 1024 * 1024;

/** Whether the rollout's last turn is still open: a `task_started` with no
 * `task_complete` or `turn_aborted` after it. A turn ends with one of those
 * near the end of the file, so a tail with neither is a turn still going. */
export function turnRunning(lines: string[]): boolean {
  let open: boolean | null = null;
  for (const line of lines) {
    if (!line.includes('"event_msg"')) continue;
    let type: unknown;
    try {
      type = (JSON.parse(line) as { payload?: { type?: unknown } }).payload?.type;
    } catch {
      continue;
    }
    if (type === "task_started") open = true;
    else if (type === "task_complete" || type === "turn_aborted") open = false;
  }
  return open ?? true;
}

// Node reads zstd itself from 22.15 and 23.8 (zlib.zstdDecompressSync).
// On older Node, Station uses the zstd command when it is installed.
const nodeZstd = (zlib as { zstdDecompressSync?: (data: Buffer) => Buffer }).zstdDecompressSync;
let zstdCommand: boolean | null = null;

/** Whether this computer can read a `.zst` rollout. */
export function readsZst(): boolean {
  if (nodeZstd) return true;
  if (zstdCommand === null) {
    try {
      execFileSync("zstd", ["--version"], { stdio: "ignore" });
      zstdCommand = true;
    } catch {
      zstdCommand = false;
    }
  }
  return zstdCommand;
}

function unzst(path: string): Buffer {
  if (nodeZstd) return nodeZstd(readFileSync(path));
  if (!readsZst()) throw new Error(`Cannot read ${path}: this Node has no zstd and the zstd command is not installed.`);
  return execFileSync("zstd", ["-dcq", path], { maxBuffer: 1024 * 1024 * 1024 });
}

/** The last 4 MB of a file, split into whole lines. A `.zst` file is
 * decompressed whole first: zstd cannot start partway in. */
export function tailLines(path: string): string[] {
  if (path.endsWith(".zst")) {
    const data = unzst(path);
    const start = Math.max(0, data.length - TAIL_BYTES);
    const lines = data.subarray(start).toString("utf8").split("\n");
    return start > 0 ? lines.slice(1) : lines;
  }
  const size = statSync(path).size;
  const start = Math.max(0, size - TAIL_BYTES);
  const buffer = Buffer.alloc(size - start);
  const fd = openSync(path, "r");
  try {
    readSync(fd, buffer, 0, buffer.length, start);
  } finally {
    closeSync(fd);
  }
  const lines = buffer.toString("utf8").split("\n");
  return start > 0 ? lines.slice(1) : lines;
}

/** Whether the thread is between turns. Unknown counts as busy. */
export function threadIdle(home: string, thread: string): boolean {
  const path = rolloutPath(home, thread);
  if (!path) return false;
  try {
    return !turnRunning(tailLines(path));
  } catch {
    return false;
  }
}

export const stopDeliveryMarker = (token: string): string => `[Station delivery: ${token}]`;

/** Codex 0.172 spills Stop reasons over 2,500 approximate tokens, at four UTF-8 bytes per token. */
export const STOP_OUTPUT_BYTES = 10_000;

/** Codex persists an accepted Stop reason as a user-role hook_prompt,
 * before the turn's terminal event: `<hook_prompt hook_run_id="stop:…">`
 * then the reason, ending in our marker (tests/fixtures holds a real
 * Codex 0.171 turn). A veto never records that prompt. A spill preview
 * adds a footer after our marker and does not count. */
export function stopDeliveryStatus(home: string, thread: string, turnId: string, token: string): "accepted" | "ended" | "running" | "unknown" {
  let status: "ended" | "running" | "unknown" = "unknown";
  try {
    const path = rolloutPath(home, thread);
    if (!path) return status;
    const marker = stopDeliveryMarker(token) + "</hook_prompt>";
    for (const line of tailLines(path)) {
      if (!line.includes(token) && !line.includes(turnId)) continue;
      try {
        const { type, payload } = JSON.parse(line) as {
          type?: string;
          payload?: { type?: string; turn_id?: string; role?: string; content?: { type?: string; text?: string }[] };
        };
        if (type === "response_item" && payload?.type === "message" && payload.role === "user" &&
          Array.isArray(payload.content) && payload.content.some((item) => item?.type === "input_text" &&
            typeof item.text === "string" && item.text.startsWith("<hook_prompt ") &&
            item.text.endsWith(marker))) return "accepted";
        if (type === "event_msg" && payload?.turn_id === turnId) {
          if (payload.type === "task_started") status = "running";
          if (payload.type === "task_complete" || payload.type === "turn_aborted") status = "ended";
        }
      } catch {
        // The writer may still be adding the last line.
      }
    }
  } catch {
    // The rollout may be moving or not yet visible.
  }
  return status;
}

/** Codex takes text, tabs and newlines; any other control character could
 * edit or submit what it is part of. */
export const MAX_TEXT_BYTES = 14_336;
const CUT_NOTE = "\n\n[cut short: the rest is in the room]";

export function cleanText(text: string): string {
  // eslint-disable-next-line no-control-regex
  let clean = text.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F‎‏‪-‮⁦-⁩]/g, "");
  if (Buffer.byteLength(clean) > MAX_TEXT_BYTES) {
    const kept = Buffer.from(clean).subarray(0, MAX_TEXT_BYTES - Buffer.byteLength(CUT_NOTE)).toString("utf8");
    clean = kept.replace(/�+$/, "") + CUT_NOTE;
  }
  return clean;
}

// ---- terminal Codex: its own queue ----

export const queueArgs = (thread: string, text: string) => ["queue", "--thread", thread, `--message=${text}`];

/** Codex prints `Queued message <item> for thread <id>.`; anything else, or
 * a non-zero exit, queued nothing. */
export function queued(code: number, stdout: string): boolean {
  return code === 0 && stdout.includes("Queued message ");
}

const QUEUE_TIMEOUT_MS = 20_000;

function queueMessage(home: string, session: CodexSession, text: string): Promise<Outcome> {
  return new Promise((resolve) => {
    execFile(
      session.executable,
      queueArgs(session.thread, text),
      // In the thread's own folder, where Codex reads its project config.
      // Never the daemon's: that is whichever session started it, and once
      // that folder is deleted Codex fails "failed to resolve config cwd".
      { cwd: threadFolder(home, session.thread) ?? homedir(), timeout: QUEUE_TIMEOUT_MS, env: { ...process.env, CODEX_HOME: home }, maxBuffer: 64 * 1024 },
      (error, stdout, stderr) => {
        if (error && (error as { killed?: boolean }).killed) {
          return resolve({ kind: "in-doubt", reason: "codex queue did not finish in time." });
        }
        const code = error ? Number((error as { code?: unknown }).code ?? 1) : 0;
        if (queued(code, String(stdout))) return resolve({ kind: "delivered" });
        const line = (String(stderr) || String(stdout)).split("\n").map((l) => l.trim()).find(Boolean) ?? `codex exited with code ${code}`;
        resolve({ kind: "retry", reason: `codex queue: ${line.slice(0, 300)}` });
      },
    );
  });
}

// ---- the Codex app: its window router ----

/** The app refuses frames larger than this. */
export const MAX_FRAME_BYTES = 268_435_456;

/** A 4-byte little-endian length, then that many bytes of JSON. */
export function encodeFrame(message: unknown): Buffer {
  const payload = Buffer.from(JSON.stringify(message), "utf8");
  if (!payload.length || payload.length > MAX_FRAME_BYTES) throw new Error("frame size out of range");
  const header = Buffer.alloc(4);
  header.writeUInt32LE(payload.length, 0);
  return Buffer.concat([header, payload]);
}

/** Splits a byte stream into frames; keeps a partial one for later. */
export function frameReader(): (chunk: Buffer) => unknown[] {
  let pending = Buffer.alloc(0);
  return (chunk) => {
    pending = Buffer.concat([pending, chunk]);
    const out: unknown[] = [];
    while (pending.length >= 4) {
      const length = pending.readUInt32LE(0);
      if (!length || length > MAX_FRAME_BYTES) throw new Error("malformed frame");
      if (pending.length < 4 + length) break;
      const body = pending.subarray(4, 4 + length).toString("utf8");
      pending = pending.subarray(4 + length);
      try {
        out.push(JSON.parse(body));
      } catch {
        // not JSON: skip it
      }
    }
    return out;
  };
}

/** Method versions the app checks exactly (Agent Relay's, from app build 153). */
const VERSIONS = { initialize: 0, "thread-owner-discovery": 1, "thread-follower-start-turn": 2 } as const;
type Method = keyof typeof VERSIONS;

export function ipcRequest(method: Method, params: unknown, source: string, requestId: string, target?: string, timeoutMs?: number) {
  return {
    type: "request",
    requestId,
    sourceClientId: source,
    version: VERSIONS[method],
    method,
    params,
    ...(target ? { targetClientId: target } : {}),
    ...(timeoutMs ? { timeoutMs } : {}),
  };
}

export function startTurnParams(thread: string, text: string, messageId: string) {
  return {
    conversationId: thread,
    turnStart: {
      request: { threadId: thread, clientUserMessageId: messageId, input: [{ type: "text", text, text_elements: [] }] },
      context: {},
    },
  };
}

interface Reply {
  type?: string;
  requestId?: string;
  resultType?: string;
  error?: unknown;
  handledByClientId?: string;
  result?: { clientId?: string };
}

/** One connection to the router: send a request, wait for its reply. The
 * router also asks every client what it can handle; Station says nothing. */
function routerLink(socketPath: string) {
  let socket: Socket | null = null;
  const waiting = new Map<string, (reply: Reply | null) => void>();
  let closed = false;
  const read = frameReader();
  const fail = () => {
    closed = true;
    for (const done of waiting.values()) done(null);
    waiting.clear();
  };
  const open = () =>
    new Promise<boolean>((resolve) => {
      const link = connect(socketPath);
      socket = link;
      link.once("connect", () => resolve(true));
      link.once("error", () => {
        fail();
        resolve(false);
      });
      link.on("close", fail);
      link.on("data", (chunk) => {
        let messages: unknown[];
        try {
          messages = read(chunk);
        } catch {
          link.destroy();
          return;
        }
        for (const message of messages as Reply[]) {
          if (message.type === "client-discovery-request" && message.requestId) {
            link.write(encodeFrame({ type: "client-discovery-response", requestId: message.requestId, response: { canHandle: false } }));
          } else if (message.type === "response" && message.requestId && waiting.has(message.requestId)) {
            waiting.get(message.requestId)!(message);
            waiting.delete(message.requestId);
          }
        }
      });
    });
  const request = (method: Method, params: unknown, source: string, waitMs: number, target?: string, timeoutMs?: number) =>
    new Promise<Reply | null>((resolve) => {
      if (closed || !socket) return resolve(null);
      const id = randomUUID();
      const timer = setTimeout(() => {
        waiting.delete(id);
        resolve(null);
      }, waitMs);
      waiting.set(id, (reply) => {
        clearTimeout(timer);
        resolve(reply);
      });
      socket.write(encodeFrame(ipcRequest(method, params, source, id, target, timeoutMs)));
    });
  const close = () => {
    (socket as Socket | null)?.destroy();
  };
  return { open, request, close };
}

const errorText = (reply: Reply | null) =>
  reply ? (typeof reply.error === "string" ? reply.error : JSON.stringify(reply.error ?? reply.resultType)) : "no answer";

async function hello(link: ReturnType<typeof routerLink>): Promise<{ client: string } | { error: string }> {
  if (!(await link.open())) return { error: "The Codex app is not running." };
  const reply = await link.request("initialize", { clientType: "station-cli" }, "initializing-client", 5_000);
  const client = reply?.resultType === "success" ? reply.result?.clientId : undefined;
  return client ? { client } : { error: `The Codex app did not let Station in: ${errorText(reply)}` };
}

/** Asks the window that has the thread open to start a turn with `text`. */
async function appTurn(home: string, thread: string, text: string, messageId: string): Promise<Outcome> {
  const link = routerLink(join(home, "ipc", "ipc.sock"));
  try {
    const me = await hello(link);
    if ("error" in me) return { kind: "retry", reason: me.error };
    const owner = await link.request("thread-owner-discovery", { hostId: "local", conversationId: thread }, me.client, 12_000);
    if (owner?.resultType !== "success" || !owner.handledByClientId) {
      const detail = owner?.error === "no-client-found" ? "" : ` (${errorText(owner)})`;
      return { kind: "retry", reason: `No Codex window has this chat open.${detail}` };
    }
    const started = await link.request(
      "thread-follower-start-turn",
      startTurnParams(thread, text, messageId),
      me.client,
      32_000,
      owner.handledByClientId,
      30_000,
    );
    if (!started) return { kind: "in-doubt", reason: "The Codex app did not answer the new turn." };
    if (started.resultType !== "success") return { kind: "retry", reason: `The Codex app refused the turn: ${errorText(started)}` };
    return { kind: "delivered" };
  } finally {
    link.close();
  }
}

/** Whether the Codex app's router lets Station in, for `station doctor`. */
export async function appAnswers(home: string): Promise<string> {
  const link = routerLink(join(home, "ipc", "ipc.sock"));
  try {
    const me = await hello(link);
    return "error" in me ? me.error : "The Codex app answers.";
  } finally {
    link.close();
  }
}

/** Puts `text` into the thread as a new user turn. */
export async function deliverCodex(
  home: string,
  thread: string,
  messageId: string,
  text: string,
  ps: Ps = systemPs,
  holders: Holders = systemHolders,
): Promise<Outcome> {
  const session = liveThread(home, thread, ps, holders);
  if (!session) return { kind: "retry", reason: "No Codex has that thread open." };
  const clean = cleanText(text);
  if (session.host === "terminal") return queueMessage(home, session, clean);
  if (session.host === "exec") return { kind: "retry", reason: "codex exec runs one task and takes no more messages." };
  if (!threadIdle(home, thread)) return { kind: "retry", reason: "Codex is in the middle of a turn." };
  return appTurn(home, thread, clean, messageId);
}
