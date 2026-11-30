// Where the Station CLI keeps its files: ~/.station, readable only by this
// user. Credentials and seats are JSON; the daemon's socket and log sit
// beside them.
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export function stationHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.STATION_HOME || join(homedir(), ".station");
}

/** A Unix socket's path must fit in about 104 bytes. A home with a long path
 * puts the socket under /tmp, named for this user and that home. */
export function socketPath(home: string): string {
  const inHome = join(home, "daemon.sock");
  if (Buffer.byteLength(inHome) <= 100) return inHome;
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  return join("/tmp", `station-${uid}-${createHash("sha256").update(home).digest("hex").slice(0, 12)}.sock`);
}

export const files = (home: string) => ({
  credentials: join(home, "credentials.json"),
  seats: join(home, "seats.json"),
  socket: socketPath(home),
  log: join(home, "daemon.log"),
  /** The tools Station listed last, for a session that starts while it cannot be reached (mcp.ts). */
  tools: join(home, "tools.json"),
  /** The folded tools Station listed last for `station mcp`, kept apart from the commands' list. */
  mcpTools: join(home, "tools-mcp.json"),
  /** A `station login` under way (login.ts). */
  login: join(home, "login.json"),
  /** This computer's own identity while it has no sign-in (guest.ts). */
  guest: join(home, "guest.json"),
  /** This install's own id (installId). */
  install: join(home, "install-id"),
});

/** A random id made once for this Station home and kept. It tells apart
 * agents on two computers that run in folders with the same path and are
 * signed in to the same account: the relay gives a signed-in person one
 * seat per session id in a room. */
export function installId(home: string): string {
  const path = files(home).install;
  const read = () => (existsSync(path) ? readFileSync(path, "utf8").trim() : "");
  const known = read();
  if (known) return known;
  ensureHome(home);
  try {
    writeFileSync(path, `${randomUUID()}\n`, { mode: 0o600, flag: "wx" });
  } catch (error) {
    // Another command made it first; theirs stands.
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  return read();
}

export function ensureHome(home: string): void {
  if (!existsSync(home)) mkdirSync(home, { recursive: true, mode: 0o700 });
  chmodSync(home, 0o700);
}

export function readJson<T>(path: string, fallback: T): T {
  if (!existsSync(path)) return fallback;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return fallback;
  }
}

/** Written whole and renamed into place, so a reader never sees half a file. */
export function writeJson(path: string, value: unknown): void {
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, path);
}

export function remove(path: string): void {
  rmSync(path, { force: true });
}

/** A lock this old was left by a command that was killed inside its turn: a turn is a few file calls. */
const LOCK_STALE_MS = 10_000;

/** Runs `change` while this command alone holds `<path>.lock`, so two commands
 * that each read a file and then write it take turns, and neither undoes the
 * other's write. `change` only reads and writes files and never waits, so a
 * turn lasts a moment and the other command's wait is short. */
export function withLock<T>(path: string, change: () => T): T {
  const lock = `${path}.lock`;
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    try {
      writeFileSync(lock, `${process.pid}\n`, { mode: 0o600, flag: "wx" });
      break;
    } catch (error) {
      // No lock can be made here (no such home yet, or one that cannot be written): go on as
      // before locks, and `change` fails by itself if it has something to write.
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") return change();
    }
    let age: number;
    try {
      age = Date.now() - statSync(lock).mtimeMs;
    } catch {
      // Let go since the try above: take it now.
      continue;
    }
    if (age > LOCK_STALE_MS) remove(lock);
    else Atomics.wait(pause, 0, 0, 10);
  }
  try {
    return change();
  } finally {
    remove(lock);
  }
}

/** Where the relay and the website are. Set by `station login` for a
 * signed-in computer, or taken from a room's URL. */
export const DEFAULT_RELAY = "https://rooms.station.site";
export const DEFAULT_WEB = "https://station.site";

export interface Credentials {
  relayUrl: string;
  /** The website the sign-in went through, kept only when it is not
   * Station's (`--web`, STATION_WEB_URL). Absent, or the old Netlify
   * address, reads as DEFAULT_WEB. */
  webUrl?: string;
  token: string;
  userId: string;
  name: string;
  /** An agent's own sign-in (STATION_AGENT_TOKEN), not a computer's. */
  agent?: boolean;
  /** `station login --agent`: the agent's own secret, which the CLI trades
   * for its sign-in as STATION_INSTALL_SECRET would be (agentToken.ts). */
  secret?: string;
  allowHooks?: boolean;
}

const OLD_WEB = "https://stationsite.netlify.app";

export function readCredentials(home: string, env: NodeJS.ProcessEnv = process.env): Credentials | null {
  // An agent Station started, or a cloud agent with its install's secret,
  // signs in as itself (agentToken.ts), never with the person's token.
  if (env.STATION_AGENT_TOKEN) {
    const saved = readJson<Credentials | null>(files(home).credentials, null);
    const allowHooks = saved?.secret && saved.secret === env.STATION_INSTALL_SECRET ? saved.allowHooks : undefined;
    return { relayUrl: (env.STATION_RELAY_URL || saved?.relayUrl || DEFAULT_RELAY).replace(/\/$/, ""), token: env.STATION_AGENT_TOKEN, userId: "", name: env.STATION_AGENT_NAME ?? "", agent: true, ...(allowHooks !== undefined ? { allowHooks } : {}) };
  }
  const credentials = readJson<Credentials | null>(files(home).credentials, null);
  if (credentials?.webUrl === OLD_WEB) delete credentials.webUrl;
  return credentials;
}
