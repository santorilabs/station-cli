// `station login`: sign this computer in through the website.
//
// The CLI makes a secret and opens the website's /cli/login with the
// secret's sha256. The person, signed in there (or signing up first),
// approves; the website sends the browser back to 127.0.0.1 on this
// computer with a one-time code; the CLI trades the code and its secret for
// a token (relay: cliAuth.ts). The code alone is useless, so a browser
// history leaks nothing, and the code only ever reaches this computer, so a
// login link someone else sends you gets them nothing.
//
// The command does not have to wait for the browser. A small helper,
// started detached (`station login-helper`), listens for the code for ten
// minutes and saves the sign-in. `station login` prints the link and exits;
// in a terminal it also waits and says who signed in. An agent posts the
// link and carries on: the next command that needs the sign-in waits a
// moment for the helper (`finishLogin`). The secret sits in
// ~/.station/login.json, readable only by this user, until the helper is
// done with it.
import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { openSync } from "node:fs";
import { createServer } from "node:http";
import { hostname } from "node:os";

import { DEFAULT_WEB, files, readCredentials, readJson, remove, writeJson, type Credentials } from "./home.js";
import { call } from "./relay.js";

/** How long the helper listens for the website's answer. */
export const LISTEN_MS = 10 * 60_000;

export function newVerifier(): string {
  return randomBytes(32).toString("base64url");
}

export function challengeOf(verifier: string): string {
  return createHash("sha256").update(verifier, "utf8").digest("base64url");
}

export function loginUrl(webUrl: string, port: number, state: string, challenge: string, label: string, signUp = false): string {
  const params = new URLSearchParams({ port: String(port), state, challenge, host: label });
  const connect = `/cli/login?${params}`;
  // Someone with no account yet: the sign-up page, which comes back here.
  return signUp ? `${webUrl}/signup?next=${encodeURIComponent(connect)}` : `${webUrl}${connect}`;
}

/** A sign-in under way: what the helper needs, and what it reports. */
export interface PendingLogin {
  relayUrl: string;
  webUrl: string;
  verifier: string;
  state: string;
  label: string;
  signUp: boolean;
  startedAt: number;
  /** Set by the helper once it listens. */
  pid?: number;
  url?: string;
  /** Set by the helper when the sign-in failed. */
  error?: string;
}

export function readPending(home: string): PendingLogin | null {
  return readJson<PendingLogin | null>(files(home).login, null);
}

function alive(pid: number | undefined): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function openBrowser(url: string): void {
  const command = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  execFile(command, args, () => {});
}

const page = (title: string, body: string) =>
  `<!doctype html><meta charset="utf-8"><title>${title}</title><body style="font-family:system-ui;max-width:420px;margin:120px auto;color:#141516"><h2 style="font-weight:500">${title}</h2><p style="color:#5c5f62">${body}</p></body>`;

/** Listens on 127.0.0.1 for the website to send the browser back with a code. */
function awaitCode(state: string, waitMs: number): Promise<{ port: number; code: Promise<string> }> {
  return new Promise((resolveStart, rejectStart) => {
    let settle: { resolve: (code: string) => void; reject: (error: Error) => void };
    const code = new Promise<string>((resolve, reject) => {
      settle = { resolve, reject };
    });
    const server = createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (url.pathname !== "/callback") {
        response.writeHead(404).end();
        return;
      }
      const ok = url.searchParams.get("state") === state && url.searchParams.get("code");
      response.writeHead(ok ? 200 : 400, { "Content-Type": "text/html; charset=utf-8" });
      response.end(
        ok
          ? page("Station CLI connected", "You can close this tab and go back to your agent.")
          : page("That did not work", "Run station login again."),
      );
      server.close();
      clearTimeout(timer);
      if (ok) settle.resolve(url.searchParams.get("code")!);
      else settle.reject(new Error("The website sent back something Station did not ask for. Run station login again."));
    });
    const timer = setTimeout(() => {
      server.close();
      settle.reject(new Error("Nobody finished signing in within ten minutes. Run station login again."));
    }, waitMs);
    server.on("error", rejectStart);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") return rejectStart(new Error("Could not listen for the website's answer."));
      resolveStart({ port: address.port, code });
    });
  });
}

/** The helper: listens, then trades the code for a token and saves it.
 * `station login-helper` runs it in its own process; tests call it here. */
export async function runHelper(home: string, waitMs = LISTEN_MS): Promise<void> {
  const pending = readPending(home);
  if (!pending) return;
  const mine = () => readPending(home)?.verifier === pending.verifier;
  // Only while the file is still this sign-in's: a newer login replaces it.
  const report = (more: Partial<PendingLogin>) => {
    if (mine()) writeJson(files(home).login, { ...readPending(home), ...more });
  };
  try {
    const { port, code } = await awaitCode(pending.state, waitMs);
    report({ pid: process.pid, url: loginUrl(pending.webUrl, port, pending.state, challengeOf(pending.verifier), pending.label, pending.signUp) });
    const granted = await code;
    // Logged out, or a newer login, since this one started: save nothing.
    if (!mine()) return;
    const answer = await call<{ token: string; user_id: string; name: string }>(pending.relayUrl, "/cli/token", null, {
      body: { code: granted, verifier: pending.verifier },
    });
    // Station's own site is not saved, so a sign-in follows DEFAULT_WEB when the domain moves.
    const site = pending.webUrl === DEFAULT_WEB ? {} : { webUrl: pending.webUrl };
    const credentials: Credentials = { relayUrl: pending.relayUrl, ...site, token: answer.token, userId: answer.user_id, name: answer.name };
    if (!mine()) return;
    writeJson(files(home).credentials, credentials);
    remove(files(home).login);
  } catch (error) {
    report({ error: error instanceof Error ? error.message : String(error) });
  }
}

/** Starts a sign-in: the helper listens, and this returns its link. */
export async function startLogin(
  home: string,
  relayUrl: string,
  webUrl: string,
  signUp: boolean,
  launch: (home: string) => void = spawnHelper,
): Promise<PendingLogin & { url: string }> {
  // A newer login replaces one still listening.
  const before = readPending(home);
  if (before?.pid && alive(before.pid)) process.kill(before.pid, "SIGTERM");
  const pending: PendingLogin = {
    relayUrl,
    webUrl,
    verifier: newVerifier(),
    state: randomBytes(16).toString("base64url"),
    label: hostname().replace(/\.local$/, ""),
    signUp,
    startedAt: Date.now(),
  };
  writeJson(files(home).login, pending);
  launch(home);
  for (let i = 0; i < 100; i++) {
    const now = readPending(home);
    if (now?.verifier !== pending.verifier) break;
    if (now.url) return now as PendingLogin & { url: string };
    if (now.error) throw new Error(now.error);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Could not start the sign-in. See ${files(home).log}.`);
}

function spawnHelper(home: string): void {
  const log = openSync(files(home).log, "a", 0o600);
  // With this process's own node flags: run from source (--import tsx) or
  // under a preload, the helper needs the same to start at all.
  const child = spawn(process.execPath, [...process.execArgv, process.argv[1], "login-helper"], {
    detached: true,
    stdio: ["ignore", log, log],
    env: { ...process.env, STATION_HOME: home },
  });
  child.unref();
}

/** For a command that needs the sign-in: while a login is under way, waits
 * up to `waitMs` for it to end, even when an older sign-in is saved (the
 * login may be switching accounts). The sign-in on disk once no login is
 * under way, or null while one still is. A failed login is cleared and
 * says why. */
export async function finishLogin(home: string, waitMs: number): Promise<Credentials | null> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const pending = readPending(home);
    if (!pending) return readCredentials(home);
    if (pending.error) {
      remove(files(home).login);
      throw new Error(`The sign-in did not finish: ${pending.error}`);
    }
    if (!alive(pending.pid)) {
      // The helper is gone without a word: the login is over.
      if (readPending(home)?.verifier === pending.verifier) remove(files(home).login);
      continue;
    }
    if (Date.now() >= deadline) return null;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

/** Stops a login under way: `station logout`, so a Connect clicked later
 * signs nobody back in. */
export function cancelLogin(home: string): void {
  const pending = readPending(home);
  remove(files(home).login);
  if (pending?.pid && pending.pid !== process.pid && alive(pending.pid)) process.kill(pending.pid, "SIGTERM");
}

/** The link of a login still waiting for the person, if there is one. */
export function waitingAt(home: string): string | null {
  const pending = readPending(home);
  return pending && !pending.error && alive(pending.pid) && pending.url ? pending.url : null;
}
