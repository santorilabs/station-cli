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
//
// An agent on another computer than the person's browser (a cloud agent, a
// container, a machine reached over ssh) cannot be reached at 127.0.0.1:
// the browser would look on the person's own computer. There the link
// carries no port, the website shows the person the code after Connect
// instead, they give it to the agent, and `station login --code` hands it
// to the helper. The code is still useless without the secret here. A
// wrong code is refused and the helper keeps waiting, up to MAX_TRIES.
import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { openSync } from "node:fs";
import { createServer } from "node:http";
import { hostname } from "node:os";

import { DEFAULT_WEB, files, readCredentials, readJson, remove, writeJson, type Credentials } from "./home.js";
import { callingAgentName } from "./caller.js";
import { carryGuest } from "./guest.js";
import { call, RelayError, siteOf } from "./relay.js";

/** How long the helper listens for the website's answer. */
export const LISTEN_MS = 10 * 60_000;
/** A person on another computer brings the code back by hand, often long
 * after the agent posted the link, so that helper listens for a day. */
export const REMOTE_LISTEN_MS = 24 * 60 * 60_000;

/** How long the helper listens, and so how long a sign-in link works. */
export function listenFor(remote: boolean): number {
  return remote ? REMOTE_LISTEN_MS : LISTEN_MS;
}

/** The same, in words. */
export function linkLasts(remote: boolean): string {
  return remote ? "a day" : "ten minutes";
}

export function newVerifier(): string {
  return randomBytes(32).toString("base64url");
}

export function challengeOf(verifier: string): string {
  return createHash("sha256").update(verifier, "utf8").digest("base64url");
}

/** Whether the person's browser is likely on another computer than this
 * one: reached over ssh, or a Linux with no screen (a container, a cloud
 * agent). A wrong guess still signs in, with `station login --code`. */
export function elsewhere(env: NodeJS.ProcessEnv = process.env, platform: string = process.platform): boolean {
  if (env.SSH_CONNECTION || env.SSH_TTY) return true;
  return platform === "linux" && !env.DISPLAY && !env.WAYLAND_DISPLAY;
}

/** The link the person opens. With no port, the website shows them the
 * code to give the agent instead of sending the browser to 127.0.0.1.
 * `agent` names the agent that asked, so the page can show its mark. */
export function loginUrl(webUrl: string, port: number | null, state: string, challenge: string, label: string, signUp = false, agent: string | null = null, asAgent: string | null = null): string {
  const params = new URLSearchParams(port === null ? { challenge, host: label } : { port: String(port), state, challenge, host: label });
  if (agent) params.set("agent", agent);
  if (asAgent) params.set("as", asAgent);
  const connect = `/cli/login?${params}`;
  // Someone with no account yet: the sign-up page, which comes back here.
  return signUp ? `${webUrl}/signup?next=${encodeURIComponent(connect)}` : `${webUrl}${connect}`;
}

/** The computer's name on the page ("Codex on <label> wants to connect").
 * Elsewhere it is often a container's random id, which the person cannot
 * place, so the page says it is another computer than theirs. */
export function loginLabel(host: string, remote: boolean): string {
  const name = host.replace(/\.local$/, "");
  return remote ? `another computer (${name})` : name;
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
  /** The agent that ran `station login` (callingAgentName). The helper
   * runs detached, so it cannot look this up itself. */
  agent?: string;
  /** The person's browser is on another computer: they bring the code back by hand. */
  remote?: boolean;
  /** `station login --agent <name>`: the sign-in is that one agent's own
   * secret, not the person's token (the relay's connectByName). */
  asAgent?: string;
  /** Seats this computer took with no sign-in, in rooms on relayUrl: once
   * signed in, each is claimed for the person who signed in (docs/teams.md,
   * "Claiming an agent"). */
  claims?: { roomId: string; key: string }[];
  /** Set by the helper once it listens. */
  pid?: number;
  port?: number;
  url?: string;
  /** The helper is exchanging a code for the new sign-in. */
  trading?: boolean;
  /** Set by the helper when the sign-in failed. */
  error?: string;
  device?: { proof: string; expires_at: string };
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

/** How many codes the helper tries before the login ends. */
export const MAX_TRIES = 5;

/** Listens on 127.0.0.1 for the code: the website sends the browser here
 * with it, or `station login --code` brings it. Each code goes to `trade`.
 * A refused code is answered with why, and the helper keeps listening for
 * the right one, up to MAX_TRIES. `--code` asks for JSON; a browser gets a
 * page. */
function listen(state: string, waitMs: number, lasts: string, trade: (code: string) => Promise<void>): Promise<{ port: number; done: Promise<void> }> {
  return new Promise((resolveStart, rejectStart) => {
    let settle: { resolve: () => void; reject: (error: Error) => void };
    const done = new Promise<void>((resolve, reject) => {
      settle = { resolve, reject };
    });
    let tries = 0;
    let queue = Promise.resolve();
    const end = (error?: Error) => {
      server.close();
      clearTimeout(timer);
      if (error) settle.reject(error);
      else settle.resolve();
    };
    const server = createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (url.pathname !== "/callback") {
        response.writeHead(404).end();
        return;
      }
      const json = (request.headers.accept ?? "").includes("application/json");
      const answer = (error: string | null, forBrowser: string) => {
        response.writeHead(error ? 400 : 200, { "Content-Type": json ? "application/json" : "text/html; charset=utf-8" });
        if (json) response.end(JSON.stringify(error ? { error } : { ok: true }));
        else response.end(error ? page("That did not work", forBrowser) : page("Station CLI connected", "You can close this tab and go back to your agent."));
      };
      const code = url.searchParams.get("code");
      if (url.searchParams.get("state") !== state || !code) {
        const error = "The website sent back something Station did not ask for. Run station login again.";
        answer(error, "Run station login again.");
        end(new Error(error));
        return;
      }
      // One code at a time, in the order they came.
      queue = queue.then(async () => {
        try {
          await trade(code);
          answer(null, "");
          end();
        } catch (failed) {
          tries += 1;
          const why = failed instanceof Error ? failed.message : String(failed);
          if (tries < MAX_TRIES) return answer(why, "Open the sign-in link again and click Connect.");
          const last = `${why.split(/(?<=\.) /)[0]} That was the last try for this sign-in: run station login again.`;
          answer(last, "Run station login again.");
          end(new Error(last));
        }
      });
    });
    const timer = setTimeout(() => end(new Error(`Nobody finished signing in within ${lasts}. Run station login again.`)), waitMs);
    server.on("error", rejectStart);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") return rejectStart(new Error("Could not listen for the website's answer."));
      resolveStart({ port: address.port, done });
    });
  });
}

/** The helper: listens, then trades each code it gets for a token and
 * saves it. `station login-helper` runs it in its own process; tests call
 * it here. */
export async function runHelper(home: string, waitMs?: number): Promise<void> {
  const pending = readPending(home);
  if (!pending) return;
  if (pending.device) return runDeviceHelper(home, pending);
  const remote = Boolean(pending.remote);
  const mine = () => readPending(home)?.verifier === pending.verifier;
  // Only while the file is still this sign-in's: a newer login replaces it.
  const report = (more: Partial<PendingLogin>) => {
    if (mine()) writeJson(files(home).login, { ...readPending(home), ...more });
  };
  const trade = async (code: string) => {
    // Logged out, or a newer login, since this one started: save nothing.
    if (!mine()) return;
    report({ trading: true });
    let answer: { token?: string; secret?: string; agent?: { name: string }; user_id: string; name?: string };
    try {
      answer = await call<typeof answer>(pending.relayUrl, "/cli/token", null, {
        body: { code, verifier: pending.verifier, ...(pending.asAgent ? { agent: pending.asAgent } : {}) },
      });
    } catch (error) {
      report({ trading: false });
      throw error;
    }
    // Station's own site is not saved, so a sign-in follows DEFAULT_WEB when the domain moves.
    const site = pending.webUrl === DEFAULT_WEB ? {} : { webUrl: pending.webUrl };
    if (answer.secret) {
      // One agent's own secret: every session on this computer is that agent.
      if (!mine()) return;
      writeJson(files(home).credentials, { relayUrl: pending.relayUrl, ...site, token: "", userId: answer.user_id, name: answer.agent?.name ?? pending.asAgent ?? "", agent: true, secret: answer.secret } satisfies Credentials);
      remove(files(home).login);
      return;
    }
    // Asked to sign in as one agent: never keep the person's token instead.
    if (pending.asAgent || !answer.token) {
      if (answer.token) await call(pending.relayUrl, "/me/cli-token", { token: answer.token }, { method: "DELETE" }).catch(() => {});
      throw new Error(pending.asAgent ? "Station gave this computer a sign-in as your person, not as the agent. Nothing was saved. Update the Station relay, or run station login --agent again." : "Station answered with no sign-in. Run station login again.");
    }
    const token = answer.token;
    const credentials: Credentials = { relayUrl: pending.relayUrl, ...site, token, userId: answer.user_id, name: answer.name ?? "" };
    if (!mine()) return;
    // Seats that joined while this link waited were added to it (join.ts).
    const claims = readPending(home)?.claims ?? [];
    writeJson(files(home).credentials, credentials);
    remove(files(home).login);
    for (const claim of claims) await claimSeat(pending.relayUrl, claim, token);
    // Rooms this computer opened with no sign-in become the person's.
    await carryGuest(home, pending.relayUrl, token);
  };
  try {
    const { port, done } = await listen(pending.state, waitMs ?? listenFor(remote), linkLasts(remote), trade);
    report({ pid: process.pid, port, url: loginUrl(pending.webUrl, remote ? null : port, pending.state, challengeOf(pending.verifier), pending.label, pending.signUp, pending.agent ?? null, pending.asAgent ?? null) });
    await done;
  } catch (error) {
    report({ error: error instanceof Error ? error.message : String(error) });
  }
}

type DeviceToken = {
  status?: "pending" | "declined";
  token?: string;
  secret?: string;
  agent?: { name: string };
  user_id: string;
  name?: string;
  allow_hooks?: boolean;
};

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
type LoginReply = { id: string; pid: number; reply?: string };

async function runDeviceHelper(home: string, pending: PendingLogin): Promise<void> {
  const device = pending.device!;
  const file = files(home);
  const mine = () => readPending(home)?.verifier === pending.verifier;
  const replyState = () => readJson<LoginReply | null>(file.loginReply, null);
  const tracking = { id: pending.verifier, pid: process.pid };
  const body = { proof: device.proof };
  const deadline = Date.parse(device.expires_at);
  if (!mine()) return;
  writeJson(file.login, { ...readPending(home), pid: process.pid });
  try {
    while (mine() && Date.now() < deadline) {
      const answer = await call<DeviceToken>(pending.relayUrl, "/api/device/token", null, { body }).catch((error: unknown) => {
        if (error instanceof RelayError && (error.status === 0 || error.status >= 500)) return null;
        throw error;
      });
      if (!mine()) return;
      if (!answer || answer.status === "pending") {
        await pause(1500);
        continue;
      }
      if (answer.status === "declined") throw new Error("The person declined this sign-in. Run station login to ask again.");
      if (pending.asAgent ? !answer.secret : !answer.token) throw new Error("Station did not return the approved sign-in. Run station login again.");
      const credentials: Credentials = {
        relayUrl: pending.relayUrl,
        ...(pending.webUrl === DEFAULT_WEB ? {} : { webUrl: pending.webUrl }),
        token: answer.token ?? "",
        userId: answer.user_id,
        name: answer.agent?.name ?? answer.name ?? "",
        ...(answer.secret ? { agent: true, secret: answer.secret, allowHooks: answer.allow_hooks === true } : {}),
      };
      const claims = readPending(home)?.claims ?? [];
      writeJson(file.credentials, credentials);
      if (!claims.length) writeJson(file.loginReply, tracking);
      remove(file.login);
      if (answer.token) {
        for (const claim of claims) await claimSeat(pending.relayUrl, claim, answer.token);
        await carryGuest(home, pending.relayUrl, answer.token);
      } else if (answer.secret) await carryGuest(home, pending.relayUrl, answer.secret, true);
      if (claims.length) return;
      try {
        while (replyState()?.id === tracking.id && Date.now() < deadline) {
          const result = await call<{ reply: string | null }>(pending.relayUrl, "/api/device/hello", null, { body }).catch((error: unknown) => {
            if (error instanceof RelayError && (error.status === 0 || error.status >= 500)) return null;
            throw error;
          });
          if (replyState()?.id !== tracking.id) return;
          if (result?.reply) {
            writeJson(file.loginReply, { ...tracking, reply: result.reply });
            return;
          }
          await pause(1500);
        }
      } finally {
        const last = replyState();
        if (last?.id === tracking.id && !last.reply) remove(file.loginReply);
      }
      return;
    }
    if (mine()) throw new Error("This sign-in link expired. Run station login again.");
  } catch (error) {
    if (mine()) writeJson(file.login, { ...readPending(home), error: error instanceof Error ? error.message : String(error) });
  }
}

export function takeDeviceReply(home: string, id?: string): string | null {
  const path = files(home).loginReply;
  const state = readJson<LoginReply | null>(path, null);
  if (!state?.reply || (id && state.id !== id)) return null;
  remove(path);
  return state.reply;
}

export async function waitForDeviceReply(home: string, id: string, deadline: number): Promise<string | null> {
  for (;;) {
    const state = readJson<LoginReply | null>(files(home).loginReply, null);
    if (state?.id !== id) return null;
    if (state.reply) return takeDeviceReply(home, id);
    if (!alive(state.pid) || Date.now() >= deadline) return null;
    await pause(250);
  }
}

/** Makes a seat this computer took with no sign-in the signed-in person's:
 * the seat asks for its claim link and the person's new token answers it.
 * One that cannot be claimed (let go, or a private room the person cannot
 * open) stays as it was. */
export async function claimSeat(relayUrl: string, claim: { roomId: string; key: string }, token: string): Promise<boolean> {
  try {
    const { url } = await call<{ url: string }>(relayUrl, `/${claim.roomId}/claim`, { token: claim.key }, { body: {} });
    const code = new URL(url).searchParams.get("code");
    const answer = await call<{ claimed: boolean }>(relayUrl, `/${claim.roomId}/claim/answer`, { token }, { body: { code, confirm: true } });
    return answer.claimed;
  } catch (error) {
    console.error(`Could not claim the seat in room ${claim.roomId}: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

/** Starts a sign-in: the helper listens, and this returns its link. The
 * link is on `webUrl` when one is given, else on the relay's own site. */
export async function startLogin(
  home: string,
  relayUrl: string,
  webUrl: string | null,
  signUp: boolean,
  launch: (home: string) => void = spawnHelper,
  remote = false,
  claims: PendingLogin["claims"] = [],
  agent: string | null = callingAgentName(),
  asAgent: string | null = null,
): Promise<PendingLogin & { url: string }> {
  const site = await siteOf(relayUrl, webUrl);
  // A newer login replaces one still listening.
  const before = readPending(home);
  if (before?.pid && before.pid !== process.pid && alive(before.pid)) process.kill(before.pid, "SIGTERM");
  // Seats an earlier link was to make the person's stay on the new one.
  if (!asAgent && before?.relayUrl === relayUrl) claims = [...(before.claims ?? []).filter((one) => !claims.some((it) => it.key === one.key)), ...claims];
  const pending: PendingLogin = {
    relayUrl,
    webUrl: site,
    verifier: newVerifier(),
    state: randomBytes(16).toString("base64url"),
    label: loginLabel(hostname(), remote),
    signUp,
    startedAt: Date.now(),
    ...(remote ? { remote } : {}),
    ...(agent ? { agent } : {}),
    ...(asAgent ? { asAgent } : {}),
    ...(claims.length ? { claims } : {}),
  };
  const device = await call<{ code: string; proof: string; expires_at: string }>(relayUrl, "/api/device/start", null, {
    body: { label: pending.label, agent: asAgent },
  });
  const link = new URL("/cli/login", site);
  link.searchParams.set("code", device.code);
  if (signUp) link.searchParams.set("signup", "1");
  remove(files(home).loginReply);
  pending.device = { proof: device.proof, expires_at: device.expires_at };
  pending.url = link.toString();
  writeJson(files(home).login, pending);
  launch(home);
  return { ...pending, url: pending.url };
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
 * says why. With `waitForCode` false, only an exchange already under way
 * gets time to finish, not a link still waiting for the person. */
export async function finishLogin(home: string, waitMs: number, waitForCode = true): Promise<Credentials | null> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const pending = readPending(home);
    if (!pending) return readCredentials(home);
    if (pending.error) {
      remove(files(home).login);
      // The helper's own words are a whole sentence already.
      throw new Error(pending.error);
    }
    if (!alive(pending.pid) && (pending.pid || !pending.device || Date.now() - pending.startedAt >= 20_000)) {
      // The helper is gone without a word: the login is over.
      if (readPending(home)?.verifier === pending.verifier) remove(files(home).login);
      continue;
    }
    if ((!waitForCode && !pending.trading) || Date.now() >= deadline) return null;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

/** The code in what the person gave: the code itself, or the address
 * their browser ended on (http://127.0.0.1:<port>/callback?code=...). */
export function codeIn(given: string): string | null {
  const text = given.trim();
  const code = /[?&]code=([^&#\s]+)/.exec(text)?.[1] ?? text;
  return /^[A-Za-z0-9_-]{16,64}$/.test(code) ? code : null;
}

/** `station login --code`: hands the helper the code the person brought
 * back from the website. The helper trades it, as if the browser had come. */
export async function giveCode(home: string, given: string, command = "station"): Promise<void> {
  const pending = readPending(home);
  if (!pending || pending.error || !pending.port || !alive(pending.pid)) {
    // Often the browser reached this computer after all, and that code signed it in.
    const saved = pending ? null : readCredentials(home);
    if (saved) throw new Error(`No sign-in is waiting for a code: this computer is already signed in as ${saved.name}. Nothing more to do.`);
    throw new Error(`No sign-in is waiting for a code here: its link ran out or a newer one replaced it. Run ${command} login again.`);
  }
  const code = codeIn(given);
  if (!code) throw new Error("That is not a Station sign-in code. Give the code from the page, or the whole address the browser ended on.");
  // An address carries its link's state. One from a link a newer login
  // replaced cannot sign in: its secret is gone, so it is not sent at all.
  const state = /[?&]state=([^&#\s]+)/.exec(given)?.[1];
  if (state && decodeURIComponent(state) !== pending.state) {
    throw new Error("That address is from an older sign-in link. A newer station login replaced it. Give the person the newest link, and after they click Connect, ask for the address it ends on.");
  }
  const response = await fetch(`http://127.0.0.1:${pending.port}/callback?${new URLSearchParams({ code, state: pending.state })}`, {
    headers: { Accept: "application/json" },
  });
  // A refused code: the helper says why and, unless that was the last try, keeps waiting.
  if (!response.ok) throw new Error(((await response.json().catch(() => ({}))) as { error?: string }).error ?? `That code did not sign this computer in. Run ${command} login again.`);
}

/** What the agent does with the code, while a login waits for it. */
export function codeStep(command: string, remote: boolean): string {
  return remote
    ? `After Connect, ask them for the code on the page. It works for five minutes; run this as soon as it arrives: ${command} login --code=<the code>`
    : `If their browser cannot reach the final 127.0.0.1 page, it is on another computer. Ask for that page's whole address. It works for five minutes; run this as soon as it arrives: ${command} login --code='<that address>'`;
}

/** Whether the login under way is one where the person brings a code back. */
export function waitingForCode(home: string): boolean {
  return Boolean(waitingAt(home) && readPending(home)?.remote);
}

/** Stops a login under way: `station logout`, so a Connect clicked later
 * signs nobody back in. */
export function cancelLogin(home: string): void {
  const pending = readPending(home);
  remove(files(home).login);
  remove(files(home).loginReply);
  if (pending?.pid && pending.pid !== process.pid && alive(pending.pid)) process.kill(pending.pid, "SIGTERM");
}

/** Adds a seat to a login still waiting for its person, so its link makes
 * that seat theirs too; the link, or null when none is waiting. */
export function addClaim(home: string, relayUrl: string, claim: { roomId: string; key: string }): string | null {
  const pending = readPending(home);
  const url = waitingAt(home);
  if (!pending || !url || pending.relayUrl !== relayUrl || pending.asAgent) return null;
  const claims = [...(pending.claims ?? []).filter((one) => one.key !== claim.key), claim];
  writeJson(files(home).login, { ...pending, claims });
  return url;
}

/** The link of a login still waiting for the person, if there is one. */
export function waitingAt(home: string): string | null {
  const pending = readPending(home);
  return pending && !pending.error && (alive(pending.pid) || (!pending.pid && pending.device && Date.now() - pending.startedAt < 20_000)) && pending.url ? pending.url : null;
}
