// The daemon's side of a local install: it asks the relay for wakes
// (GET /cli/wakes, which also tells the relay this computer's installs are
// on), and for each one reaches the agent here:
//
// - The agent's last chat on this computer (its newest Claude Code or Codex
//   window, in any room) open: the ask goes into it, and the relay hears
//   `started` (or `queued` while the chat is busy).
// - That chat closed: the ask continues the same chat in the background
//   (codex exec resume, claude -p --resume), so the work is in it when the
//   person opens it again, not in a hidden thread of its own.
// - The agent out of usage (limits.ts): the relay hears `out`, and hands
//   the ask to another of the person's agents.
// - A session here that took an ask (the relay lists them with each read,
//   as `held`) runs out of usage while it works: its files say so, and the
//   relay hears it (POST /cli/limits), so the ask's sender reads `out` with
//   the reset time. It hears again once the limit clears. Nothing is handed
//   on from there.
// - Otherwise Station starts the agent with no window open (starts.ts),
//   with a seat of its own in the room, and the relay hears `started`; a
//   start that fails is `failed`, and the ask becomes unreachable.
//
// One run at a time for each agent in each room: a wake that comes while
// one runs waits for it.
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { claudeHome, lastFolder as lastClaudeFolder, transcriptPath, type Outcome } from "./claude.js";
import { codexHome, lastFolder, rolloutPath } from "./codex.js";
import { readCredentials, readJson, writeJson, type Credentials } from "./home.js";
import { agentLimit, describeLimit, type Limit } from "./limits.js";
import { readPending } from "./login.js";
import { call, RelayError } from "./relay.js";
import type { Seat } from "./seats.js";
import { mcpCommand } from "./self.js";
import { delivers, deliverTo, isLocalKind, isRunning, type AgentSession, type Harness, type LocalKind } from "./sessions.js";
import { chatsOf, folderOf, forgetChat, loadStarts, planFor, saveChat, startPrompt, saveStart, startAgent, startedSessionId, type RunEnd, type Started, type Wake } from "./starts.js";

export type WakeOutcome = "started" | "open" | "queued" | "failed" | "out";

/** What waking needs from the daemon. */
export interface WakingDeps {
  home: string;
  log: (line: string) => void;
  seats: () => Seat[];
  /** Takes a seat for a session Station starts, and holds it. */
  join: (session: AgentSession, url: string) => Promise<Seat>;
  /** Lets go of the started session's seat when its run ends. */
  leave: (seat: Seat) => void;
  /** Starts the agent; tests pass their own. */
  start?: typeof startAgent;
  /** Whether a session of this kind is out of usage; tests pass their own. */
  limitOf?: (harness: Harness, id: string) => Limit | null;
  wait?: (ms: number) => Promise<void>;
  /** An hour's sign-in for the install's agent; tests pass their own. */
  signIn?: (home: string, credentials: Credentials, install: string) => Promise<{ token: string }>;
  /** Puts an ask into an open chat; tests pass their own. */
  deliver?: (chat: Seat, messageId: string, text: string) => Promise<Outcome>;
  /** Takes an unclaimed ask back from its window hook, or confirms it was already taken. */
  releaseAsk?: (chat: Seat, messageId: string) => Promise<boolean>;
  /** Whether a seat's window is open now; tests pass their own. */
  isOpen?: (seat: Seat) => boolean;
  /** The folder the agent worked in last by its own records; tests pass their own. */
  ownFolder?: (kind: LocalKind) => string | null;
  /** Whether a chat's conversation is still on this computer to resume; tests pass their own. */
  hasChat?: (chat: Seat) => boolean;
}

export interface WakeAnswer {
  wakes: Wake[];
  installs: { id: string; agent: string; kind: string; name: string; on: boolean }[];
  /** This computer's seats that hold an ask now. */
  held?: { seat: string; room: string; messages: number[] }[];
}

/** The newest session of the agent on this computer whose files say how
 * much usage it has left, and the folder it worked in. */
function lastSession(seats: Seat[], agent: string, room?: string): Seat | null {
  const mine = seats.filter((seat) => seat.agentId === agent && seat.cwd).sort((a, b) => b.joinedAt.localeCompare(a.joinedAt));
  return (room ? mine.find((seat) => seat.roomId === room) : null) ?? mine[0] ?? null;
}

/** This computer's secret for one of its installs, kept in installs.json
 * (asked for from the relay the first time), traded for an hour's sign-in
 * as the install's agent. */
export async function installSignIn(home: string, credentials: Credentials, install: string): Promise<{ token: string }> {
  const path = join(home, "installs.json");
  const secrets = readJson<Record<string, string>>(path, {});
  const trade = (secret: string) => call<{ token: string }>(credentials.relayUrl, "/installs/token", null, { body: { secret } });
  if (secrets[install]) {
    try {
      return await trade(secrets[install]);
    } catch (error) {
      if (!(error instanceof RelayError && error.status === 401)) throw error;
    }
  }
  const { secret } = await call<{ secret: string }>(credentials.relayUrl, `/cli/installs/${install}/secret`, { token: credentials.token }, { method: "POST" });
  writeJson(path, { ...readJson<Record<string, string>>(path, {}), [install]: secret });
  return trade(secret);
}

/** The agent's last chat on this computer: the newest Claude Code or Codex
 * window session it had, in any room, open now or not. `continued`: the
 * chats Station continued in the background (chatsOf). Such a chat's row in
 * the room of that ask is a shell's since the run joined as one; it is
 * still that chat, and is read here as the kind it is. */
export function lastChat(seats: Seat[], agent: string, continued: Record<string, LocalKind> = {}): Seat | null {
  return seats
    .filter((seat) => seat.agentId === agent)
    .map((seat) => (seat.harness === "shell" && continued[seat.sessionId] ? { ...seat, harness: continued[seat.sessionId] } : seat))
    .filter((seat) => seat.harness === "claude-code" || seat.harness === "codex")
    .sort((a, b) => b.joinedAt.localeCompare(a.joinedAt))[0] ?? null;
}

export function wakeCredentials(home: string): Credentials | null {
  const credentials = readCredentials(home);
  if (!credentials?.agent) return credentials;
  return credentials.allowHooks !== undefined && credentials.secret ? { ...credentials, token: credentials.secret } : null;
}

export function createWaking(deps: WakingDeps) {
  const { home, log } = deps;
  const start = deps.start ?? startAgent;
  const limitOf = deps.limitOf ?? ((harness: Harness, id: string) => agentLimit(harness, id));
  const deliver = deps.deliver ?? ((chat: Seat, messageId: string, text: string) => deliverTo(chat.harness, chat.sessionId, messageId, text, chat.codexHome, chat.claudeHome));
  const isOpen = deps.isOpen ?? ((seat: Seat) => delivers(seat.harness) && isRunning(seat.harness, seat.sessionId, seat.codexHome, seat.claudeHome));
  const openJoined = (seat: Seat) => !seat.left && isOpen(seat);
  const sleep = deps.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  // Where the run will look: the daemon's own Claude Code or Codex home, since it
  // starts the agent with the daemon's environment. Not the home the chat joined
  // from: a conversation kept only there is one the run cannot resume.
  const hasChat = deps.hasChat ?? ((chat: Seat) => (chat.harness === "codex" ? rolloutPath(codexHome(), chat.sessionId) : transcriptPath(claudeHome(), chat.sessionId)) !== null);
  const ownFolder = deps.ownFolder ?? ((kind: LocalKind) => (kind === "codex" ? lastFolder(codexHome()) : lastClaudeFolder(claudeHome())));
  /** Where a run of its own starts: the folder the agent last worked in
   * here (its seat in this room, else its newest), the one `station add`
   * ran in, or where the agent last worked by its own records. With none
   * of those (no window of it joined from this computer and no `station
   * add` here), a folder Station keeps for it, so an ask is never lost for
   * want of a folder. */
  function startFolder(kind: LocalKind, wake: Wake): string {
    const known = [lastSession(deps.seats(), wake.agent.id, wake.room)?.cwd, folderOf(home, wake.agent.id), ownFolder(kind)].find((dir): dir is string => Boolean(dir) && existsSync(dir!));
    if (known) return known;
    const own = join(home, "work", kind);
    mkdirSync(own, { recursive: true });
    return own;
  }
  /** Runs under way, by agent and room. */
  const runs = new Map<string, Promise<void>>();
  /** The asks being started or waiting to be, by agent, room and message. */
  const asks = new Set<string>();
  let installsOn = false;
  let stopped = false;
  /** What the relay last heard about each seat that holds an ask: out, and why, or null. */
  const toldOut = new Map<string, string | null>();

  /** Reads the files of each session here that holds an ask, and tells the
   * relay when one runs out of usage or its limit clears. */
  async function watchHeld(credentials: Credentials, held: NonNullable<WakeAnswer["held"]>): Promise<void> {
    const seats = deps.seats();
    for (const key of [...toldOut.keys()]) if (!held.some((one) => one.seat === key)) toldOut.delete(key);
    for (const one of held) {
      const session = seats.find((seat) => seat.participantId === one.seat);
      if (!session || (session.harness !== "claude-code" && session.harness !== "codex")) continue;
      const limit = limitOf(session.harness, session.sessionId);
      const out = limit?.state === "out" && !limit.switchModel ? describeLimit(session.harness, limit) : null;
      // Said once per change. A seat not heard about yet (a daemon that just
      // started) is said either way, so a limit that cleared meanwhile clears.
      if (toldOut.has(one.seat) && toldOut.get(one.seat) === out) continue;
      try {
        await call(credentials.relayUrl, "/cli/limits", { token: credentials.token }, { body: { seat: one.seat, out } });
        toldOut.set(one.seat, out);
        if (out) log(`seat ${one.seat} holds message ${one.messages.join(", ")}: ${out}`);
      } catch (error) {
        log(`limit for seat ${one.seat} not sent: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  async function withWakeCredentials<T>(original: Credentials, send: (credentials: Credentials) => Promise<T>): Promise<T> {
    const replacement = () => {
      const current = wakeCredentials(home);
      return current && !current.agent && current.userId === original.userId && current.relayUrl === original.relayUrl && current.token !== original.token ? current : null;
    };
    try {
      // A legacy sign-in can still be valid for the install that read this wake.
      return await send(original);
    } catch (error) {
      if (!(error instanceof RelayError && error.status === 401) || original.agent || !original.userId) throw error;
      // The relay rotates the bearer before the login helper saves it here.
      for (let attempt = 0; attempt < 8; attempt++) {
        const current = replacement();
        if (current) return send(current);
        const pending = readPending(home);
        if (pending?.relayUrl !== original.relayUrl || pending.asAgent || pending.error) break;
        await sleep(250);
      }
      const current = replacement();
      if (current) return send(current);
      throw error;
    }
  }

  async function answer(credentials: Credentials, wake: Wake, outcome: WakeOutcome, why?: string): Promise<void> {
    const send = () => withWakeCredentials(credentials, (current) => call(current.relayUrl, "/cli/wakes", { token: current.token }, { body: { room: wake.room, message: wake.message, agent: wake.agent.id, outcome, ...(why ? { why } : {}) } }));
    try {
      await send().catch((error: unknown) => {
        if (outcome === "started" && error instanceof RelayError && error.status === 0) return send();
        throw error;
      });
    } catch (error) {
      log(`wake ${wake.message} answer ${outcome} not sent: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** Out of usage, by the agent's newest session here, or the room's earlier start. */
  function outOfUsage(kind: LocalKind, wake: Wake): string | null {
    const sessions: [Harness, string][] = [];
    const known = loadStarts(home)[`${wake.agent.id}:${wake.room}`];
    if (known?.resume) sessions.push([kind, known.resume]);
    const last = lastSession(deps.seats(), wake.agent.id);
    if (last && last.harness !== "shell") sessions.push([last.harness, last.sessionId]);
    for (const [harness, id] of sessions) {
      const limit = limitOf(harness, id);
      if (limit?.state === "out" && !limit.switchModel) return describeLimit(harness, limit);
    }
    return null;
  }

  async function run(credentials: Credentials, wake: Wake, kind: LocalKind, last: Seat | null = null): Promise<void> {
    const out = outOfUsage(kind, wake);
    if (out) {
      log(`wake ${wake.message}: ${out}`);
      await answer(credentials, wake, "out", out.replace(/\.$/, ""));
      return;
    }
    // The agent's last chat, closed: the ask continues that same chat in the
    // background, so it is there when the person opens it. Else a run of its own.
    const folder = last?.cwd ?? folderOf(home, wake.agent.id);
    let plan: Started;
    // A chat whose folder is gone (a removed worktree), or whose conversation is
    // (deleted, or kept under another home), cannot go on: a run of its own instead.
    // Its seat may sit in another room than the ask's, where a failed run would
    // never mark it, so it is checked before every run, not after one fails.
    const continues = last && folder && existsSync(folder) && hasChat(last) ? last : null;
    if (continues && folder) plan = { kind, session: continues.sessionId, cwd: folder, resume: continues.sessionId };
    else {
      const fresh = planFor(home, wake, kind, startFolder(kind, wake));
      // One agent, one presence in a room: a run of its own acts as the agent's
      // seat there that no session holds now (a codex exec that ended, a closed
      // window), so it takes that seat back rather than a second one.
      const there = deps.seats().find((seat) => seat.agentId === wake.agent.id && seat.roomId === wake.room && !isOpen(seat) && seat.sessionId !== fresh.session);
      plan = there ? { ...fresh, session: there.sessionId } : fresh;
    }
    // The join below takes the chat's seat in this room as a shell's: kept, so the next ask still finds the chat.
    if (continues) saveChat(home, continues.sessionId, kind);
    let seat: Seat;
    try {
      seat = await deps.join({ harness: "shell", id: plan.session, cwd: plan.cwd, name: null, why: null, host: kind }, `${credentials.relayUrl}/${wake.room}`);
    } catch (error) {
      await answer(credentials, wake, "failed", `${wake.agent.name} could not take a seat in the room: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    // The started agent signs in as itself, with an hour's sign-in its install's secret bought (decision A).
    let signIn: { token: string };
    try {
      signIn = await withWakeCredentials(credentials, (current) => (deps.signIn ?? installSignIn)(home, current, wake.install));
    } catch (error) {
      deps.leave(seat);
      await answer(credentials, wake, "failed", `${wake.agent.name} could not sign in to Station: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    // In a file only this user reads, never in the agent's command line, which anyone here can list.
    const tokenFile = join(home, `sign-in-${plan.session}`);
    writeFileSync(tokenFile, signIn.token, { mode: 0o600 });
    const server = {
      command: mcpCommand(),
      env: {
        STATION_STARTED: `${kind}:${plan.session}`,
        STATION_AGENT_TOKEN_FILE: tokenFile,
        STATION_AGENT_NAME: wake.agent.name,
        STATION_RELAY_URL: credentials.relayUrl,
        ...(process.env.STATION_HOME ? { STATION_HOME: process.env.STATION_HOME } : {}),
      },
    };
    let told = false;
    const end: RunEnd = await start(plan, wake, credentials.relayUrl, server, {
      log,
      onStart: () => {
        told = true;
        void answer(credentials, wake, "started");
      },
    });
    rmSync(tokenFile, { force: true });
    deps.leave(seat);
    if (end.code === 0) {
      if (!continues) saveStart(home, wake.agent.id, wake.room, { ...plan, resume: end.resume });
      return;
    }
    // A thread Codex cannot resume any more: the next start is a new one.
    if (plan.resume && /no (?:rollout|session|thread|conversation)|not found/i.test(end.why)) {
      saveStart(home, wake.agent.id, wake.room, { ...plan, resume: null });
      // A chat that is gone is no chat to go back to: the next ask must not pick it again by the record above.
      if (continues) forgetChat(home, continues.sessionId);
    }
    if (end.limit?.state === "out") await answer(credentials, wake, "out", describeLimit(kind, end.limit).replace(/\.$/, ""));
    else await answer(credentials, wake, "failed", end.why || `${wake.agent.name} stopped before it answered`);
    if (!told) log(`wake ${wake.message}: ${end.why}`);
  }

  async function handle(credentials: Credentials, wake: Wake): Promise<void> {
    const kind = wake.agent.kind;
    // The session it is for (sent to it, or the one that began the thread), while its window is open;
    // else the agent's last chat here: its newest Claude Code or Codex window, in any room.
    const seats = credentials.agent ? deps.seats().filter(openJoined) : deps.seats();
    const asked = wake.seat ? seats.find((seat) => seat.participantId === wake.seat && seat.agentId === wake.agent.id) : undefined;
    const last = wake.seat_only ? asked ?? null : (asked && isOpen(asked) ? asked : lastChat(seats, wake.agent.id, chatsOf(home)));
    const key = `${wake.agent.id}:${last ? last.sessionId : wake.room}`;
    // One run per ask, however often it is handed out.
    const ask = `${wake.agent.id}:${wake.room}:${wake.message}`;
    if (asks.has(ask)) return;
    asks.add(ask);
    try {
      // Its window is open: the ask goes into that chat, once it can take a turn.
      // Not while a background run of that chat is under way: the run's own process holds
      // the session then, and takes nothing more. The ask waits for the run to end (below).
      if (last && !runs.has(key) && isOpen(last) && (await intoWindow(credentials, wake, last))) return;
      if (wake.seat_only) {
        await answer(credentials, wake, "failed", "the addressed window is not open on this computer");
        return;
      }
      // Someone else's ask: Station starts the agent only for its own person.
      if (credentials.agent || wake.may_start === false) {
        await answer(credentials, wake, "failed", credentials.agent ? "no window of it is open on this computer" : `Station starts ${wake.agent.name} only for messages from its own person or their agents, and no window of it is open here`);
        return;
      }
      if (!isLocalKind(kind)) {
        await answer(credentials, wake, "failed", `this computer cannot start ${wake.agent.name}`);
        return;
      }
      const before = runs.get(key);
      // A run of that chat is under way: this ask goes in when it ends.
      if (before) await answer(credentials, wake, "queued");
      const next = (before ?? Promise.resolve()).then(() => run(credentials, wake, kind, last)).catch((error: unknown) => log(`wake ${wake.message} failed: ${error instanceof Error ? error.message : String(error)}`));
      runs.set(key, next);
      await next;
      if (runs.get(key) === next) runs.delete(key);
    } finally {
      asks.delete(ask);
    }
  }

  /** Puts the ask into the agent's open chat, waiting while it is busy.
   * False when the chat closed meanwhile: the ask then continues it in the background. */
  async function intoWindow(credentials: Credentials, wake: Wake, chat: Seat): Promise<boolean> {
    let told = false;
    const messageId = `station-ask-${wake.room}-${wake.message}`;
    const started = async () => {
      log(`wake ${wake.message}: put into ${wake.agent.name}'s open chat ${chat.sessionId}`);
      await answer(credentials, wake, "started");
      return true;
    };
    for (let attempt = 0; attempt < 120 && isOpen(chat); attempt++) {
      const outcome = await deliver(chat, messageId, startPrompt(wake, credentials.relayUrl, false));
      if (outcome.kind !== "retry") return started();
      if (!told) {
        told = true;
        await answer(credentials, wake, "queued");
      }
      await sleep(15_000);
    }
    return await deps.releaseAsk?.(chat, messageId) ? started() : false;
  }

  return {
    /** Whether any install on this computer is on: the daemon stays up for it. */
    installsOn: () => installsOn,
    running: () => runs.size > 0,
    /** One read of the relay's wakes. */
    async once(waitSeconds = 25): Promise<WakeAnswer | null> {
      const credentials = wakeCredentials(home);
      if (!credentials || (credentials.agent && !deps.seats().some(openJoined))) {
        installsOn = false;
        return null;
      }
      const got = await call<WakeAnswer>(credentials.relayUrl, `/cli/wakes?wait=${waitSeconds}&seat_only=1&notices=1`, { token: credentials.token });
      installsOn = got.installs.some((install) => install.on);
      for (const wake of got.wakes) {
        log(`wake for ${wake.agent.name} in room ${wake.room}, message ${wake.message}`);
        void handle(credentials, wake);
      }
      await watchHeld(credentials, got.held ?? []);
      return got;
    },
    /** Reads wakes until stopped. A computer that is not signed in has no installs. */
    async loop(): Promise<void> {
      while (!stopped) {
        try {
          const got = await this.once();
          if (!got) await sleep(wakeCredentials(home)?.agent ? 1_000 : 30_000);
        } catch (error) {
          log(`wakes not read: ${error instanceof Error ? error.message : String(error)}`);
          await sleep(15_000);
        }
      }
    },
    stop(): void {
      stopped = true;
    },
    handle,
  };
}

export { startedSessionId, type Started };
