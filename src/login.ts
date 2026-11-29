// `station login`: sign this computer in through the website.
//
// The CLI asks the relay for a device link (/api/device/start): a short
// code the person sees on the page, and a private proof only this
// computer holds. The person opens the link on any computer, signed in or
// signing up first, sees the agent, the computer and the code, and
// approves. The CLI polls /api/device/token with its proof and saves the
// sign-in: the person's token, or with --agent that one agent's own secret
// for this computer. The code alone signs nothing in.
//
// The person's own sign-in also sends the local agents installed here
// (Claude Code, Codex): the page shows them, and approving makes each the
// person's agent, running on this computer.
//
// The command does not have to wait for the browser. A small helper,
// started detached (`station login-helper`), polls for ten minutes and
// saves the sign-in. `station login` prints the link and exits; in a
// terminal it also waits and says who signed in. An agent posts the link
// and carries on: the next command that needs the sign-in waits a moment
// for the helper (`finishLogin`). The proof sits in ~/.station/login.json,
// readable only by this user, until the helper is done with it.
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { openSync } from "node:fs";
import { hostname } from "node:os";

import { agentsHere, foundHere } from "./agents.js";
import { DEFAULT_WEB, files, readCredentials, readJson, remove, writeJson, type Credentials } from "./home.js";
import { carryGuest } from "./guest.js";
import { call, RelayError, siteOf } from "./relay.js";
import { loadSeats } from "./seats.js";

/** How long a sign-in link works: the relay's DEVICE_MS. */
export const LISTEN_MS = 10 * 60_000;
export function newVerifier(): string {
  return randomBytes(32).toString("base64url");
}

/** Whether the person's browser is likely on another computer than this
 * one: reached over ssh, or a Linux with no screen (a container, a cloud
 * agent). */
export function elsewhere(env: NodeJS.ProcessEnv = process.env, platform: string = process.platform): boolean {
  if (env.SSH_CONNECTION || env.SSH_TTY) return true;
  return platform === "linux" && !env.DISPLAY && !env.WAYLAND_DISPLAY;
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
  label: string;
  startedAt: number;
  /** `station login --agent <name>`: the sign-in is that one agent's own
   * secret, not the person's token (the relay's connectByName). */
  asAgent?: string;
  /** Seats this computer took with no sign-in, in rooms on relayUrl: once
   * signed in, each is claimed for the person who signed in (docs/teams.md,
   * "Claiming an agent"). */
  claims?: { roomId: string; key: string }[];
  /** Set by the helper once it polls. */
  pid?: number;
  url?: string;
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

/** The helper: polls the relay until the person answers the link, then
 * saves the sign-in. `station login-helper` runs it in its own process;
 * tests call it here. */
export async function runHelper(home: string, startStation: StartStation = async () => {}): Promise<void> {
  const pending = readPending(home);
  // A login.json with no device link is an older CLI's: its own helper finishes it.
  if (pending?.device) await runDeviceHelper(home, pending, startStation);
}

/** Starts Station on this computer (its daemon), so the agents a sign-in
 * made the person's can be started for a message. `station login-helper`
 * passes the real one; tests pass their own. */
export type StartStation = (home: string) => Promise<void>;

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

async function runDeviceHelper(home: string, pending: PendingLogin, startStation: StartStation): Promise<void> {
  const device = pending.device!;
  const file = files(home);
  const mine = () => readPending(home)?.verifier === pending.verifier;
  const replyState = () => readJson<LoginReply | null>(file.loginReply, null);
  const tracking = { id: pending.verifier, pid: process.pid };
  const deadline = Date.parse(device.expires_at);
  // Why the relay last failed to answer, while it still does not.
  let down: string | null = null;
  const poll = <T>(path: string, more: Record<string, unknown> = {}) =>
    call<T>(pending.relayUrl, path, null, { body: { proof: device.proof, ...more } }).then(
      (result) => {
        down = null;
        return result;
      },
      (error: unknown) => {
        if (!(error instanceof RelayError && (error.status === 0 || error.status >= 500))) throw error;
        if (!down) console.error(`station login: ${pending.relayUrl}${path} did not answer: ${error.message}`);
        down = error.message;
        return null;
      },
    );
  if (!mine()) return;
  writeJson(file.login, { ...readPending(home), pid: process.pid });
  try {
    while (mine() && Date.now() < deadline) {
      // The seats this computer joined with no sign-in go with it: once the person approves, the relay makes them theirs.
      const seats = claimsFor(home, pending.relayUrl, readPending(home)?.claims).map((claim) => claim.key);
      const answer = await poll<DeviceToken>("/api/device/token", { seats });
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
      const waited = readPending(home)?.claims ?? [];
      writeJson(file.credentials, credentials);
      if (!waited.length) writeJson(file.loginReply, tracking);
      remove(file.login);
      if (answer.token) await carryGuest(home, pending.relayUrl, answer.token);
      else if (answer.secret) await carryGuest(home, pending.relayUrl, answer.secret, true);
      // The person's own sign-in made the agents found here theirs: Station runs here so it can start them for a message.
      if (answer.token && foundHere().length) {
        await startStation(home).catch((error: unknown) => console.error(`station login: Station did not start on this computer, so it cannot start your agents yet: ${error instanceof Error ? error.message : String(error)}`));
      }
      if (waited.length) return;
      try {
        while (replyState()?.id === tracking.id && Date.now() < deadline) {
          const result = await poll<{ reply: string | null }>("/api/device/hello");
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
    if (!mine()) return;
    if (down) throw new Error(`Station could not be reached at ${pending.relayUrl} (${down}), so this sign-in did not finish. Run station login again once it answers.`);
    throw new Error("This sign-in link expired. Run station login again.");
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

/** The seats a device sign-in on `relayUrl` sends with it, each once: the
 * seats a waiting link was given (join.ts), then every seat this computer
 * still holds there that joined with no sign-in and that, as far as it
 * knows, is nobody's yet. The relay claims only those still nobody's else. */
export function claimsFor(home: string, relayUrl: string, waited: PendingLogin["claims"] = []): { roomId: string; key: string }[] {
  const unsigned = loadSeats(files(home).seats)
    .filter((seat) => seat.via === "room" && !seat.left && !seat.own && !seat.ownerSeat && seat.relayUrl === relayUrl && seat.roomToken)
    .map((seat) => ({ roomId: seat.roomId, key: seat.roomToken as string }));
  const all = [...waited, ...unsigned];
  return all.filter((one, at) => all.findIndex((it) => it.key === one.key) === at);
}

/** Makes a seat this computer took with no sign-in the signed-in person's:
 * the seat asks for its claim link and the new sign-in (the person's token,
 * or the agent's own secret from a device link) answers it.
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
  asAgent: string | null = null,
): Promise<PendingLogin & { url: string }> {
  const site = await siteOf(relayUrl, webUrl);
  // A newer login replaces one still polling.
  const before = readPending(home);
  if (before?.pid && before.pid !== process.pid && alive(before.pid)) process.kill(before.pid, "SIGTERM");
  // Seats an earlier link was to make the person's stay on the new one.
  if (!asAgent && before?.relayUrl === relayUrl) claims = [...(before.claims ?? []).filter((one) => !claims.some((it) => it.key === one.key)), ...claims];
  const pending: PendingLogin = {
    relayUrl,
    webUrl: site,
    verifier: newVerifier(),
    label: loginLabel(hostname(), remote),
    startedAt: Date.now(),
    ...(asAgent ? { asAgent } : {}),
    ...(claims.length ? { claims } : {}),
  };
  const device = await call<{ code: string; proof: string; expires_at: string }>(relayUrl, "/api/device/start", null, {
    body: { label: pending.label, agent: asAgent, ...(asAgent ? {} : { agents: agentsHere() }) },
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
 * says why. With `waitForCode` false, it does not wait for the person. */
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
    if (!waitForCode || Date.now() >= deadline) return null;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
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
