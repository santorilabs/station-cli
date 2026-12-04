// The Station daemon: one per computer, started by the first `station join`.
//
// For each seat it holds a live connection to the room, which is also what
// keeps the seat present while the agent works. When the room says its
// messages changed (and every 30 s in case a notice was missed) it reads the
// messages after the seat's position and puts the new chat into the agent's
// session (Claude Code or Codex) as one message. Claude Code gets a
// one-line note and reads the messages with `station read` (frame.ts). The position moves only once the message
// was handed to the session, or might have been: a delivery that may have
// landed is never sent again. Each outcome goes to the relay too
// (`/delivery`), and the board shows it under the newest message.
//
// A shell seat reads with `station wait`, which tells the daemon how far
// it read. The daemon cannot tell whether a shell is still running, so
// it does not mark the seat left just because the shell stops reading.
//
// On a signed-in computer it is also the local install of the person's
// Claude Code and Codex: it reads the relay's wakes and starts an agent
// with no window open for an ask to it (waking.ts, starts.ts).
//
// A Claude Code session with Station's hooks (hooks.ts, hook/hook.mjs) gets
// its messages from them instead, one path at a time: between the steps of
// a turn the hook asks for what is new, and when the turn ends its Stop hook
// waits here in the background and wakes the session with what comes. A
// message is held by one path only: the hook's, or the old one above for a
// session with no hook running (no hooks, or a turn that ended without a
// Stop), never both.
//
// Commands talk to it over ~/.station/daemon.sock, one JSON line each way.
// It is the only writer of seats.json.
import { randomUUID } from "node:crypto";
import { appendFileSync, chmodSync, statSync } from "node:fs";
import { createServer, connect, type Server } from "node:net";
import { homedir } from "node:os";

import { Centrifuge } from "centrifuge";

import { VERSION, selfCommand } from "./self.js";
import { freshGuard, throughOf } from "./guard.js";
import { handOver, heldRead, heldWaiting, messagesById, readHeld, type RoomReader } from "./handover.js";
import { claimDaemon, daemonPid, ensureHome, files, holdsDaemon, readCredentials, remove, writeJson } from "./home.js";
import { HOOK_PROTOCOL, hooksAllowed } from "./hooks.js";
import { call, RelayError, seatOver, type LiveTicket, type Message, type Participant, type RoomState } from "./relay.js";
import { authFor, loadSeats, roomLabel, withOwner, type Seat } from "./seats.js";
import { HARNESS_NAMES, delivers, deliverTo, isRunning } from "./sessions.js";
import { claudeHome, type Outcome } from "./claude.js";
import { codexHome, MAX_TEXT_BYTES, rolloutPath, STOP_OUTPUT_BYTES, stopDeliveryMarker, stopDeliveryStatus, threadIdle } from "./codex.js";
import { clearJoinRequest, daemonEnv, daemonGone, joinRoom } from "./join.js";
import { createWaking, wakeCredentials } from "./waking.js";

function trimmedCursor(seat: Seat, messages: Message[], through: number): number {
  const lastRoomMessage = messages.filter((message) => !message.board_id || message.board_id === seat.roomId).at(-1);
  return Math.min(through, lastRoomMessage?.id ?? seat.after);
}

const SAFETY_MS = 30_000;
const RETRY_MS = 15_000;
/** A session gone this long has ended; its seats leave their rooms. */
const GONE_MS = 2 * 60_000;
/** With no seats for this long the daemon exits; the next join starts it. */
const IDLE_EXIT_MS = 30 * 60_000;
/** How long `station wait` has to write out held messages before the
 * daemon may deliver them itself. */
const LENT_MS = 15_000;
/** A session in a turn whose hooks have said nothing for this long (a turn
 * interrupted at the keyboard ends with no Stop) gets its messages the old
 * way again, which waits for the turn to end by itself. */
const BUSY_MS = 10 * 60_000;
/** How long one wait of a Stop hook lasts before the daemon says "keep waiting". */
const HOOK_WAIT_MS = 25_000;
/** What the board says while its person keeps messages from reaching the session. */
/** About as much text as one hook hands over: a batch longer than this goes in whole messages over several steps. */
const HOOK_TEXT_CHARS = 9_000;

export type Request =
  | { op: "ping" }
  | { op: "list" }
  | { op: "add"; seat: Seat }
  | { op: "drop"; sessionId: string; roomId: string }
  | { op: "forget"; sessionId: string; roomId: string }
  /** `station wait` read through `after`. */
  | { op: "read"; sessionId: string; roomId: string; after: number }
  /** `station wait` in a session the daemon delivers to: the held messages. */
  | { op: "held"; sessionId: string; roomId: string }
  /** `station wait` wrote those held messages out: take them from the hold. */
  | { op: "heldRead"; sessionId: string; roomId: string; ids: number[] }
  /** The session's hook ran between steps (UserPromptSubmit, PostToolUse):
   * hand over what is new for its seats. SessionEnd: the session ended. */
  | { op: "hook"; v?: number; sessionId: string; event: string; configDir?: string }
  /** The session's Stop hook, waiting in the background for something to
   * wake it with. `again`: it asks once more after "keep waiting", so it
   * says nothing about the turn (a new one may have started since). */
  | { op: "hookWait"; v?: number; sessionId: string; again?: boolean; configDir?: string }
  | { op: "codexHook"; v?: number; sessionId: string; event: "UserPromptSubmit" | "PostToolUse" | "Stop"; turnId: string; stopHookActive: boolean }
  /** The hook wrote out what it was given under this token. */
  | { op: "hookRead"; v?: number; sessionId: string; token: string; configDir?: string; harness?: "codex" }
  | { op: "stop" };
export type Response = { ok: true; seats?: Seat[]; version?: string; text?: string | null; ids?: number[]; token?: string; wait?: boolean } | { ok: false; error: string };

const keyOf = (seat: Pick<Seat, "sessionId" | "roomId">) => `${seat.sessionId}:${seat.roomId}`;

export async function runDaemon(home: string): Promise<void> {
  // It inherits the folder of whichever session started it, which may be
  // deleted later. Nothing here needs that folder, so work from home.
  try {
    process.chdir(homedir());
  } catch {
    // No home folder: stay where it started.
  }
  // The computer's daemon acts with the computer's sign-in only (daemonEnv in join.ts).
  for (const name of Object.keys(process.env)) if (!(name in daemonEnv())) delete process.env[name];
  ensureHome(home);
  const paths = files(home);
  const log = (line: string) => {
    const text = `${new Date().toISOString()} ${line}\n`;
    try {
      appendFileSync(paths.log, text, { mode: 0o600 });
    } catch {
      process.stdout.write(text);
    }
  };

  // One daemon per home: two would each read every room and deliver each
  // message twice. The pid file says which one it is. A daemon from before
  // the pid file still holds the socket: one that takes the connection is
  // running, even when too busy to answer a ping.
  if (!(await claimDaemon(home, async () => !(await daemonGone(paths.socket))))) {
    log(`another daemon (${daemonPid(home)}) is running; leaving it be`);
    return;
  }
  if (!(await daemonGone(paths.socket))) {
    if (holdsDaemon(home)) remove(paths.daemonPid);
    log("another daemon is listening; leaving it be");
    return;
  }
  remove(paths.socket);

  // Only the seats the daemon holds: an agent's own sign-in keeps its seats apart.
  let seats = loadSeats(paths.seats).filter((seat) => !seat.own);
  const closers = new Map<string, () => void>();
  const pumping = new Set<string>();
  const again = new Set<string>();
  const missingSince = new Map<string, number>();
  const people = new Map<string, Participant[]>();
  const waitingSent = new Map<string, string | null>();
  /** Seats whose held messages `station wait` is writing out, and until when. */
  const lent = new Map<string, number>();
  /** Sessions in a turn, by their hook's word, until when that word holds,
   * and for Codex the turn's id. */
  const busy = new Map<string, { until: number; turnId?: string }>();
  const codexStops = new Map<string, { token: string; turnId: string; profile: string; keys: string[]; until: number; settled: Promise<void>; settle: () => void; timer?: NodeJS.Timeout }>();
  /** The Claude Code profile each session's hook runs under, by its own
   * CLAUDE_CONFIG_DIR: the session's registry entry is there, not always
   * in the daemon's. */
  const claudeHomes = new Map<string, string>();
  /** A session's profile: by its hook's word, else the one its seat joined under (a session with no hooks has only that). */
  const profileOf = (seat: Pick<Seat, "sessionId" | "claudeHome">) => claudeHomes.get(seat.sessionId) ?? seat.claudeHome;
  const running = (seat: Seat) => isRunning(seat.harness, seat.sessionId, seat.codexHome, profileOf(seat));
  /** Sessions whose Stop hook waits here, and how to tell it something came. */
  const waiters = new Map<string, () => void>();
  /** What each device-linked seat last told the relay about its window. */
  const openSaid = new Map<string, boolean>();
  const tellOpen = (seat: Seat, open: boolean) => {
    const key = keyOf(seat);
    const body = windowOpenReport(openSaid, key, seat, readCredentials(home), open);
    if (!body) return;
    void seatCall(seat, "/delivery", { body }).catch((error: unknown) => {
      // Said again on the next tick.
      openSaid.delete(key);
      log(`${key} window ${open ? "open" : "closed"} not told: ${error instanceof Error ? error.message : String(error)}`);
    });
  };
  /** Seats whose live link could not be opened: tried again at the daemon's next look. */
  const unlinked = new Set<string>();
  /** Seats with something that may be new, kept for the session's hook. */
  const forHook = new Set<string>();
  /** What a hook was given and has not yet said it wrote out. */
  const hookLent = new Map<string, { token: string; from: number; moved: Seat; receipt: { through: number; waiting: string | null; messages: number[] }; handed: number; how: "mid_task" | "woke" }>();
  async function seatCall<T>(seat: Seat, path: string, init?: Parameters<typeof call>[3]): Promise<T> {
    const credentials = readCredentials(home);
    const secret = credentials?.allowHooks !== undefined ? credentials.secret : undefined;
    return call<T>(seat.relayUrl, `/${seat.roomId}${path}`, authFor(seat, credentials && secret ? { ...credentials, token: secret } : credentials), init);
  }

  /** Tells the room what happened to its messages, for the board. Best
   * effort: a relay without the route must not cost the seat. A wait is
   * sent once per reason, not on every retry. */
  const report = (seat: Seat, receipt: { through?: number; state?: "delivered" | "in_doubt"; waiting: string | null; messages?: number[]; how?: "mid_task" | "woke"; station?: string[] }) => {
    const key = keyOf(seat);
    if (receipt.through === undefined && !receipt.station?.length && waitingSent.get(key) === receipt.waiting) return;
    waitingSent.set(key, receipt.waiting);
    void seatCall(seat, "/delivery", { body: receipt }).catch((error: unknown) =>
      log(`${key} receipt not sent: ${error instanceof Error ? error.message : String(error)}`),
    );
  };
  let emptySince = seats.some((s) => !s.left) ? null : Date.now();

  const save = () => writeJson(paths.seats, seats);
  const find = (key: string) => seats.find((seat) => keyOf(seat) === key && !seat.left) ?? null;

  const participantsFor = async (seat: Seat, authors: string[], signal?: AbortSignal): Promise<Participant[]> => {
    const key = keyOf(seat);
    const known = people.get(key) ?? [];
    if (authors.every((id) => known.some((p) => p.id === id))) return known;
    const room = await seatCall<RoomState>(seat, "", { signal });
    people.set(key, room.participants);
    // Someone new spoke: maybe the person this seat works for, come in late.
    const learned = withOwner(seat, room.owner);
    if (learned !== seat) {
      seats = seats.map((s) => (keyOf(s) === key ? withOwner(s, room.owner) : s));
      save();
      log(`${key} now knows who it works for`);
    }
    return room.participants;
  };

  /** Reads a seat's room for the hand-over: its people, and held messages
   * again by id. As that seat, even when it left meanwhile: its caller then
   * hands nothing over. */
  const roomOf = (seat: Seat, signal?: AbortSignal): RoomReader => ({
    participants: (authors) => participantsFor(seat, authors, signal),
    messages: (ids) => messagesById(ids, (after) => seatCall<{ messages: Message[]; next_after: number }>(seat, `/messages?after=${after}&all=1&receipt=1`, { signal })),
  });

  /** Whether the session is in a turn, by its hook's word. A Codex turn
   * that was interrupted runs no Stop hook, so its thread going idle ends it. */
  function inTurn(seat: Pick<Seat, "harness" | "sessionId" | "codexHome">): boolean {
    const turn = busy.get(seat.sessionId);
    if (!turn || turn.until <= Date.now()) return false;
    if (seat.harness !== "codex" || !threadIdle(seat.codexHome ?? codexHome(), seat.sessionId)) return true;
    busy.delete(seat.sessionId);
    return false;
  }

  /** Whether the session's hook takes its messages now, the one place the
   * daemon picks the path: it is in a turn by its hook's word, or (Claude
   * Code) its Stop hook waits. Hooks turned off take nothing, so nothing
   * waits for them. */
  function hookTakes(seat: Pick<Seat, "harness" | "sessionId" | "codexHome">): boolean {
    if (!hooksAllowed(home)) return false;
    if (seat.harness === "codex") return inTurn(seat);
    if (seat.harness !== "claude-code") return false;
    return waiters.has(seat.sessionId) || inTurn(seat);
  }

  async function pump(key: string): Promise<void> {
    // A shell's agent reads for itself with station wait.
    const target = find(key);
    if (target && !delivers(target.harness)) return;
    // `station wait` or the hook is writing messages out: do not deliver them too.
    if ((lent.get(key) ?? 0) > Date.now()) return;
    if (target && hookTakes(target)) {
      forHook.add(key);
      // In a turn, its hook hands them over between steps. Else its Stop hook waits: it takes them and wakes the session.
      waiters.get(target.sessionId)?.();
      return;
    }
    if (pumping.has(key)) {
      again.add(key);
      return;
    }
    pumping.add(key);
    try {
      let seat = find(key);
      while (seat) {
        // station=report: the Station team's notes come until this daemon says it put them in.
        let answer = await seatCall<{ messages: Message[]; next_after: number; station?: { id: string; text: string }[] }>(
          seat,
          `/messages?after=${seat.after}&station=report&receipt=1`,
        );
        if (!find(key)) break;
        const before = seat.guard ?? freshGuard();
        const otherRooms = seats.some((s) => s.sessionId === seat!.sessionId && s.roomId !== seat!.roomId);
        const reader = roomOf(seat);
        const handOut = () => handOver(() => find(key) ?? seat!, before, answer, reader, Date.now(), selfCommand(), otherRooms);
        let result = await handOut();
        // The Station team's notes about reports this agent sent go in first: they are in no room.
        const notes = answer.station ?? [];
        const withNotes = (words: string | null) => [...notes.map((note) => note.text), words].filter(Boolean).join("\n\n") || null;
        // Codex cuts a delivery at MAX_TEXT_BYTES (cleanText). Whole messages only: the first half of
        // the page, until it fits or one message is left, so the receipt and the seat's place cover
        // what went in. The rest comes on the next round.
        let more = answer.messages.length >= 100;
        const codex = seat.harness === "codex";
        while (codex && answer.messages.length > 1 && Buffer.byteLength(withNotes(result.text) ?? "") > MAX_TEXT_BYTES) {
          const messages = answer.messages.slice(0, Math.floor(answer.messages.length / 2));
          answer = { ...answer, messages, next_after: trimmedCursor(seat, messages, answer.next_after) };
          result = await handOut();
          more = true;
        }
        const { handed, guard } = result;
        const text = withNotes(result.text);
        const station = notes.length ? { station: notes.map((note) => note.id) } : {};
        seat = find(key);
        if (!seat) break;
        if (text) {
          if (seat.harness === "codex" && hookTakes(seat)) {
            forHook.add(key);
            break;
          }
          if (!delivers(seat.harness) || !running(seat)) {
            // The tick decides whether it ended.
            if (handed) report(seat, { waiting: `The ${HARNESS_NAMES[seat.harness]} session is not open.` });
            break;
          }
          const outcome = await deliverTo(seat.harness, seat.sessionId, `station-${seat.roomId}-${answer.next_after}-${result.lastId}`, text, seat.codexHome, profileOf(seat));
          if (outcome.kind === "retry") {
            log(`${key} not delivered, will retry: ${outcome.reason}`);
            if (handed) report(seat, { waiting: outcome.reason });
            setTimeout(() => void pump(key), RETRY_MS).unref();
            break;
          }
          if (outcome.kind === "in-doubt") log(`${key} may not have arrived, not resending: ${outcome.reason}`);
          else log(`${key} delivered ${handed} message(s) and answer(s)${guard.held.length ? `, holding ${guard.held.length}` : ""}`);
          // The receipt stops before the first held message: those did not go in.
          if (handed) report(seat, { through: result.through, state: outcome.kind === "in-doubt" ? "in_doubt" : "delivered", waiting: result.waiting, messages: result.messages, ...station });
          else report(seat, { waiting: result.waiting, ...station });
        } else if (guard.held.length) report(seat, { waiting: result.waiting });
        if (answer.next_after === seat.after && JSON.stringify(guard) === JSON.stringify(before)) break;
        if (!find(key)) break;
        const moved = { ...seat, after: answer.next_after, guard };
        seats = seats.map((s) => (keyOf(s) === key ? moved : s));
        save();
        seat = moved;
        if (!more) break;
      }
    } catch (error) {
      log(`${key} read failed: ${error instanceof Error ? error.message : String(error)}`);
      if (seatOver(error)) drop(key, false);
    } finally {
      pumping.delete(key);
      if (again.delete(key)) void pump(key);
    }
  }

  function connectLive(seat: Seat): void {
    // Only a seat the daemon puts messages into is here by its connection.
    // A shell's agent reads for itself, so its own calls say it is here:
    // a connection the daemon held for it would keep it present, and its
    // asks waiting for a reader, long after the agent stopped.
    if (!delivers(seat.harness)) return;
    const key = keyOf(seat);
    unlinked.delete(key);
    const ticket = () => seatCall<LiveTicket>(seat, "/live");
    let client: Centrifuge | null = null;
    let closed = false;
    closers.set(key, () => {
      closed = true;
      client?.disconnect();
    });
    ticket()
      .then((first) => {
        if (closed) return;
        client = new Centrifuge(first.url, {
          token: first.token,
          getToken: async () => (await ticket()).token,
          websocket: WebSocket,
        });
        const sub = client.newSubscription(first.channel, {
          token: first.subscription_token,
          getToken: async () => (await ticket()).subscription_token,
        });
        sub.on("publication", (ctx) => {
          if ((ctx.data as { changed?: string } | null)?.changed === "messages") void pump(key);
        });
        sub.on("subscribed", () => {
          log(`${key} live`);
          void pump(key);
        });
        client.on("disconnected", (ctx) => log(`${key} live link down: ${ctx.reason}`));
        sub.subscribe();
        client.connect();
      })
      .catch((error: unknown) => {
        log(`${key} no live link (polling only): ${error instanceof Error ? error.message : String(error)}`);
        // One failed call (the relay restarting, the network away) must not cost the seat its link
        // for as long as the daemon runs: the next look tries again. Not a relay with no live server (404).
        if (!closed && !(error instanceof RelayError && error.status === 404)) unlinked.add(key);
      });
  }

  function add(joined: Seat): void {
    const key = keyOf(joined);
    closers.get(key)?.();
    openSaid.delete(key);
    const live = find(key);
    // Joining again keeps what the loop guard holds: those messages are not lost. A seat that left
    // and comes back as the same seat too: its place is past them (joinRoom keeps it from the left row).
    const left = live ? undefined : seats.find((s) => keyOf(s) === key && s.participantId === joined.participantId);
    const held = (live ?? left)?.guard;
    // And it never moves the seat back: the join read the seat's place from the file before its
    // call to the relay, and what was delivered since must not come again.
    const after = live && live.participantId === joined.participantId ? Math.max(live.after, joined.after) : joined.after;
    const seat = { ...joined, after, ...(held ? { guard: held } : {}) };
    seats = [...seats.filter((s) => keyOf(s) !== key), seat];
    save();
    clearJoinRequest(home, seat);
    emptySince = null;
    connectLive(seat);
    log(`${key} added (${roomLabel(seat)})`);
  }

  function drop(key: string, leave: boolean): void {
    const seat = find(key);
    closers.get(key)?.();
    closers.delete(key);
    unlinked.delete(key);
    waitingSent.delete(key);
    openSaid.delete(key);
    lent.delete(key);
    forHook.delete(key);
    hookLent.delete(key);
    people.delete(key);
    // Its Stop hook stops waiting when it asks again and finds no seat.
    seats = seats.map((s) => keyOf(s) === key ? { ...s, left: true } : s);
    save();
    if (!seats.some((s) => !s.left)) emptySince = Date.now();
    if (seat && leave) {
      void seatCall(seat, "/presence", { body: { leaving: true } }).catch(() => {});
    }
    log(`${key} dropped${leave ? " and left the room" : ""}`);
  }

  /** The held messages for `station wait`. They stay in the hold until
   * the CLI says it wrote them out (`tookHeld`); until then, or for
   * LENT_MS, the pump leaves the seat alone, so a message is not both
   * read here and delivered. */
  async function lendHeld(key: string): Promise<{ text: string | null; ids: number[] }> {
    while (pumping.has(key)) await new Promise((resolve) => setTimeout(resolve, 50));
    const seat = find(key);
    if (!seat?.guard?.held.length || lent.get(key) === Infinity) return { text: null, ids: [] };
    pumping.add(key);
    try {
      const read = await readHeld(seat, seat.guard, roomOf(seat), selfCommand());
      // Nothing left of them in the room: there is nothing to write out.
      if (!read.text) tookHeld(key, read.ids);
      else lent.set(key, Date.now() + LENT_MS);
      return read;
    } finally {
      pumping.delete(key);
      if (again.delete(key)) void pump(key);
    }
  }

  /** What is new for one seat, for its session's hook. Like one round of
   * the pump, but the text goes back to the hook, and the seat's position
   * moves only when the hook says it wrote the text out (`hookTook`). No
   * word within LENT_MS and the pump has the messages again. */
  async function hookPull(key: string, token: string, how: "mid_task" | "woke", signal?: AbortSignal, maxBytes?: number): Promise<string | null> {
    // Nothing changed in the room since the last look: no call to the relay.
    if (signal?.aborted || !forHook.delete(key)) return null;
    while (pumping.has(key) && !signal?.aborted) await new Promise((resolve) => setTimeout(resolve, 50));
    if (signal?.aborted) {
      forHook.add(key);
      return null;
    }
    const seat = find(key);
    if (!seat || (lent.get(key) ?? 0) > Date.now()) return null;
    pumping.add(key);
    try {
      let answer = await seatCall<{ messages: Message[]; next_after: number }>(seat, `/messages?after=${seat.after}&receipt=1`, { signal });
      const before = seat.guard ?? freshGuard();
      const otherRooms = seats.some((s) => s.sessionId === seat.sessionId && s.roomId !== seat.roomId);
      const handOut = () => handOver(() => find(key) ?? seat, before, answer, roomOf(seat, signal), Date.now(), selfCommand(), otherRooms, true);
      let result = await handOut();
      // A full page, or more than one hook's text: there is more to read on the hook's next run.
      if (answer.messages.length >= 100) forHook.add(key);
      // Whole messages only: the first half of the batch, until it fits or one message is left.
      const overBudget = (text: string) => maxBytes !== undefined && Buffer.byteLength(text) > maxBytes;
      while (result.text && (result.text.length > HOOK_TEXT_CHARS || overBudget(result.text)) && answer.messages.length > 1) {
        const messages = answer.messages.slice(0, Math.floor(answer.messages.length / 2));
        answer = { ...answer, messages, next_after: trimmedCursor(seat, messages, answer.next_after) };
        result = await handOut();
        forHook.add(key);
      }
      const current = find(key);
      if (!current) return null;
      signal?.throwIfAborted();
      if (result.text && overBudget(result.text)) {
        forHook.add(key);
        return null;
      }
      const moved = { ...current, after: answer.next_after, guard: result.guard };
      if (!result.text) {
        if (answer.next_after !== current.after || JSON.stringify(result.guard) !== JSON.stringify(before)) {
          seats = seats.map((s) => (keyOf(s) === key ? moved : s));
          save();
          log(`${key} hook: ${answer.messages.length} new, nothing for the session`);
        }
        if (result.guard.held.length) report(current, { waiting: result.waiting });
        return null;
      }
      hookLent.set(key, { token, from: current.after, moved, receipt: { through: result.through, waiting: result.waiting, messages: result.messages }, handed: result.handed, how });
      lent.set(key, Date.now() + LENT_MS);
      return result.text;
    } catch (error) {
      // Still there for the next run, or for the pump when the turn ends.
      forHook.add(key);
      if (!signal?.aborted) log(`${key} hook read failed: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    } finally {
      pumping.delete(key);
      again.delete(key);
    }
  }

  /** The hook wrote out what it was given: the seat moves past it. */
  function hookTook(key: string, token: string): void {
    const given = hookLent.get(key);
    if (!given || given.token !== token) return;
    hookLent.delete(key);
    const seat = find(key);
    // Too late: the pump took the messages back and may have delivered them.
    if (!seat || seat.after !== given.from || (lent.get(key) ?? 0) <= Date.now()) return;
    lent.delete(key);
    seats = seats.map((s) => (keyOf(s) === key ? given.moved : s));
    save();
    if (given.handed) report(given.moved, { through: given.receipt.through, state: "delivered", waiting: given.receipt.waiting, messages: given.receipt.messages, how: given.how });
    else report(given.moved, { waiting: given.receipt.waiting });
    log(`${key} handed ${given.handed} message(s) and answer(s) to the session's hook (${given.how === "woke" ? "woke it" : "mid-task"})`);
  }

  function tookHeld(key: string, ids: number[]): void {
    lent.delete(key);
    const seat = find(key);
    if (!seat?.guard) return;
    const guard = heldRead(seat.guard, ids);
    seats = seats.map((s) => (keyOf(s) === key ? { ...seat, guard } : s));
    save();
    report(seat, { through: throughOf(guard, seat.after), state: "delivered", waiting: heldWaiting(guard.held.length), messages: ids });
    log(`${key} held messages read with station wait`);
    void pump(key);
  }

  // This computer's installs: the relay's wakes for its agents (waking.ts).
  const waking = createWaking({
    home,
    log,
    deliver: deliverAsk,
    releaseAsk,
    // As the daemon itself sees it: in the session's own Claude Code profile.
    isOpen: running,
    seats: () => seats,
    join: async (session, url) => {
      const { seat } = await joinRoom(home, session, url, {
        forget: async (sessionId, roomId) => {
          seats = seats.filter((s) => keyOf(s) !== keyOf({ sessionId, roomId }));
          save();
        },
      });
      add(seat);
      return seat;
    },
    leave: (seat) => drop(keyOf(seat), true),
  });

  /** What is new for each of the session's seats, under one token. */
  async function pullAll(keys: string[], token: string, how: "mid_task" | "woke", sessionKey: string, signal?: AbortSignal, maxBytes?: number): Promise<string | null> {
    const room: string[] = [];
    let remaining = maxBytes;
    const waiting = [...(asksFor.get(sessionKey)?.values() ?? [])];
    // The rooms first: each read hears its seat's switch, and a seat with an ask waiting reads it now.
    for (const ask of waiting) forHook.add(keyOf(ask.chat));
    for (const key of keys) {
      if (remaining !== undefined && remaining <= 0) break;
      const text = await hookPull(key, token, how, signal, remaining);
      if (text) {
        room.push(text);
        if (remaining !== undefined) remaining -= Buffer.byteLength(text) + 2;
      }
    }
    if (signal?.aborted) return null;
    const texts: string[] = [];
    // Asks to the agent go in by the same path, first: they are what it was sent (deliverAsk).
    for (const ask of waiting) {
      if (ask.done || ask.releasing || (ask.lent && ask.lent.until > Date.now())) continue;
      if (remaining !== undefined) {
        const bytes = Buffer.byteLength(ask.text);
        if (bytes > remaining) continue;
        remaining -= bytes + 2;
      }
      ask.lent = { token, until: Date.now() + LENT_MS };
      texts.push(ask.text);
    }
    texts.push(...room);
    return texts.length ? texts.join("\n\n") : null;
  }

  /** Asks to the agent waiting for a session's hook, by message id. */
  const askSession = (harness: Seat["harness"], sessionId: string) => `${harness}:${sessionId}`;
  const asksFor = new Map<string, Map<string, { chat: Seat; text: string; lent?: { token: string; until: number }; done?: boolean; releasing?: boolean; took: () => void; taken: Promise<void> }>>();

  async function releaseAsk(chat: Seat, messageId: string): Promise<boolean> {
    const pending = asksFor.get(askSession(chat.harness, chat.sessionId));
    const ask = pending?.get(messageId);
    if (!ask) return false;
    ask.releasing = true;
    const stop = chat.harness === "codex" ? codexStops.get(chat.sessionId) : undefined;
    if (stop && ask.lent?.token === stop.token) await stop.settled;
    const remaining = (ask.lent?.until ?? 0) - Date.now();
    if (!ask.done && remaining > 0) {
      await Promise.race([ask.taken, new Promise<void>((resolve) => setTimeout(resolve, remaining).unref())]);
    }
    pending?.delete(messageId);
    return ask.done === true;
  }

  function acknowledgeHook(sessionId: string, sessionKey: string, keys: string[], token: string): void {
    for (const key of keys) hookTook(key, token);
    for (const [id, ask] of asksFor.get(sessionKey) ?? []) {
      if (ask.done || ask.lent?.token !== token) continue;
      // Kept, marked done, until the wake's try hears it.
      ask.done = true;
      ask.took();
      log(`${sessionId} took ask ${id} through its hook`);
    }
  }

  function checkCodexStop(sessionId: string): void {
    const stop = codexStops.get(sessionId);
    if (!stop) return;
    const { token, turnId, keys } = stop;
    const status = stopDeliveryStatus(stop.profile, sessionId, turnId, token);
    // Another Stop hook may take longer than the normal delivery lease.
    // Never queue behind the same live turn while it can still accept this batch.
    if ((status === "running" || status === "unknown") && (stop.until > Date.now() || keys.some((key) => {
      const seat = find(key);
      return seat && running(seat) && (status === "running" || !threadIdle(stop.profile, sessionId));
    }))) return;
    clearTimeout(stop.timer);
    codexStops.delete(sessionId);
    const sessionKey = askSession("codex", sessionId);
    if (status === "accepted") acknowledgeHook(sessionId, sessionKey, keys, token);
    else {
      if (busy.get(sessionId)?.turnId === turnId) busy.delete(sessionId);
      for (const key of keys) {
        if (hookLent.get(key)?.token !== token) continue;
        hookLent.delete(key);
        lent.delete(key);
        forHook.add(key);
      }
      for (const ask of asksFor.get(sessionKey)?.values() ?? []) {
        if (ask.lent?.token === token) ask.lent = undefined;
      }
    }
    stop.settle();
  }

  function holdCodexStop(sessionId: string, turnId: string, keys: string[], token: string, profile: string): void {
    let settle = () => {};
    const settled = new Promise<void>((resolve) => (settle = resolve));
    const stop = { token, turnId, keys, profile, until: Date.now() + LENT_MS, settled, settle, timer: undefined as NodeJS.Timeout | undefined };
    codexStops.set(sessionId, stop);
    for (const key of keys) {
      if (hookLent.get(key)?.token === token) lent.set(key, Infinity);
    }
    for (const ask of asksFor.get(askSession("codex", sessionId))?.values() ?? []) {
      if (ask.lent?.token === token) ask.lent.until = Infinity;
    }
    const poll = () => {
      checkCodexStop(sessionId);
      if (codexStops.get(sessionId) === stop) stop.timer = setTimeout(poll, 1000).unref();
      else for (const key of keys) void pump(key);
    };
    stop.timer = setTimeout(poll, 1000).unref();
  }

  /** How an ask to the agent goes into its open window (waking.ts): through
   * the session's hooks while they run or wait, as its room messages do, so
   * a window has one way in; else into its inbox as before. Delivered once
   * a hook wrote it out; a retry until then, which asks again with the same
   * message id and so waits for the same hand-over. */
  async function deliverAsk(chat: Seat, messageId: string, text: string): Promise<Outcome> {
    const { harness, sessionId } = chat;
    const sessionKey = askSession(harness, sessionId);
    const hooked = hookTakes(chat);
    const waiting = asksFor.get(sessionKey)?.get(messageId);
    // A hook wrote it out between two tries: it is in.
    if (waiting?.done) {
      asksFor.get(sessionKey)?.delete(messageId);
      return { kind: "delivered" };
    }
    // No hook runs or waits (none ever did, or an interrupted turn's hold ran
    // out): the inbox. Not while a hook holds the ask lent: it may still be
    // writing it out. A queued ask is held for the inbox during the try and
    // leaves the queue only when the inbox took it; with no inbox it stays
    // for the session's next hook.
    if (!hooked && !(waiting?.lent && waiting.lent.until > Date.now())) {
      const held = { token: `inbox-${randomUUID()}`, until: Date.now() + LENT_MS };
      if (waiting) waiting.lent = held;
      const outcome = await deliverTo(harness, sessionId, messageId, text, chat.codexHome, profileOf(chat));
      if (outcome.kind === "retry") {
        if (waiting?.lent === held) waiting.lent = undefined;
        return outcome;
      }
      if (waiting) {
        asksFor.get(sessionKey)?.delete(messageId);
        waiting.took();
      }
      return outcome;
    }
    let ask = waiting;
    if (!ask) {
      let took = () => {};
      const taken = new Promise<void>((resolve) => (took = resolve));
      ask = { chat, text, took: () => took(), taken };
      asksFor.set(sessionKey, (asksFor.get(sessionKey) ?? new Map()).set(messageId, ask));
    }
    if (harness === "claude-code") waiters.get(sessionId)?.();
    const done = await Promise.race([ask.taken.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), HOOK_WAIT_MS).unref())]);
    if (!done) return { kind: "retry", reason: "The session's hook has not taken it yet." };
    if (asksFor.get(sessionKey)?.get(messageId) === ask) asksFor.get(sessionKey)?.delete(messageId);
    return { kind: "delivered" };
  }

  /** The hook's three asks. Every answer is quick except a Stop hook's wait,
   * which lasts until something comes or HOOK_WAIT_MS passes. */
  async function hookAnswer(request: Extract<Request, { op: "hook" | "hookWait" | "hookRead" | "codexHook" }>, closed: AbortSignal): Promise<Response> {
    if (request.v !== HOOK_PROTOCOL) {
      log(`${request.sessionId} hook speaks protocol ${request.v ?? "none"}, this daemon ${HOOK_PROTOCOL}: its messages go the old way`);
      return { ok: false, error: `This hook speaks protocol ${request.v ?? "none"}; Station ${VERSION} speaks ${HOOK_PROTOCOL}. Join again to update it.` };
    }
    const sessionId = request.sessionId;
    const harness = request.op === "codexHook" || (request.op === "hookRead" && request.harness === "codex") ? "codex" : "claude-code";
    const sessionKey = askSession(harness, sessionId);
    if (harness === "claude-code" && "configDir" in request && typeof request.configDir === "string") claudeHomes.set(sessionId, claudeHome({ CLAUDE_CONFIG_DIR: request.configDir }));
    // A hook runs in every session in the profile: one with no
    // seat, or a computer whose person took hooks back, gets nothing, and fast.
    const mine = seats.filter((s) => !s.left && s.sessionId === sessionId && s.harness === harness).map(keyOf);
    if (!mine.length || !hooksAllowed(home)) return { ok: true, text: null };
    if (request.op === "hookRead") {
      if (harness !== "codex" || codexStops.get(sessionId)?.token !== request.token)
        acknowledgeHook(sessionId, sessionKey, mine, request.token);
      return { ok: true };
    }
    const token = randomUUID();
    if (request.op === "codexHook") {
      checkCodexStop(sessionId);
      if (codexStops.has(sessionId)) return { ok: true, text: null };
      const previous = busy.get(sessionId);
      const stopping = request.event === "Stop";
      if (stopping && previous && previous.turnId !== request.turnId) return { ok: true, text: null };
      const turn = previous?.turnId === request.turnId ? previous : { turnId: request.turnId, until: 0 };
      turn.until = Date.now() + BUSY_MS;
      busy.set(sessionId, turn);
      try {
        if (stopping && request.stopHookActive) return { ok: true, text: null };
        const profile = find(mine[0])?.codexHome ?? codexHome();
        if (stopping && !rolloutPath(profile, sessionId)) return { ok: true, text: null };
        if (stopping || turn !== previous) for (const key of mine) forHook.add(key);
        const suffix = stopping ? `\n\n${stopDeliveryMarker(token)}` : "";
        const text = await pullAll(mine, token, "mid_task", sessionKey, closed, stopping ? STOP_OUTPUT_BYTES - Buffer.byteLength(suffix) : undefined);
        if (stopping && text && !closed.aborted) {
          holdCodexStop(sessionId, request.turnId, mine, token, profile);
          return { ok: true, text: text + suffix, token };
        }
        return text ? { ok: true, text, token } : { ok: true, text: null };
      } finally {
        if (closed.aborted) for (const key of mine) {
          if (hookLent.get(key)?.token !== token) continue;
          hookLent.delete(key);
          lent.delete(key);
          forHook.add(key);
        }
        if (((stopping && !codexStops.has(sessionId)) || closed.aborted) && busy.get(sessionId) === turn) busy.delete(sessionId);
      }
    }
    if (request.op === "hook") {
      if (request.event === "SessionEnd") {
        busy.delete(sessionId);
        // Its asks go the other way now (waking.ts tries again, or continues the chat).
        asksFor.delete(sessionKey);
        return { ok: true, text: null };
      }
      if (!inTurn({ harness, sessionId })) log(`${sessionId} in a turn, by its hook`);
      busy.set(sessionId, { until: Date.now() + BUSY_MS });
      const text = await pullAll(mine, token, "mid_task", sessionKey);
      return text ? { ok: true, text, token } : { ok: true, text: null };
    }
    // The turn ended and the Stop hook waits in the background. Its later
    // asks say nothing of the turn: the person may have typed since.
    if (!request.again && busy.delete(sessionId)) log(`${sessionId} turn ended, its Stop hook waits`);
    for (const key of mine) forHook.add(key);
    const now = inTurn({ harness, sessionId }) ? null : await pullAll(mine, token, "woke", sessionKey);
    if (now) {
      busy.set(sessionId, { until: Date.now() + BUSY_MS });
      return { ok: true, text: now, token };
    }
    return new Promise<Response>((resolve) => {
      let done = false;
      const finish = (response: Response) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (waiters.get(sessionId) === poke) waiters.delete(sessionId);
        closed.removeEventListener("abort", gone);
        resolve(response);
      };
      // One pull at a time under this hook's token: two at once would each
      // lend messages under it, and the hook's receipt would mark the batch
      // it never got delivered. A poke during a pull pulls again after it.
      let pulling = false;
      let pokedAgain = false;
      const poke = () => {
        // Taken back meanwhile (station logout): the hook stops waiting, and wakes nothing.
        if (!hooksAllowed(home)) return finish({ ok: true, text: null });
        // A turn is under way: its step hooks hand messages over.
        if (done || inTurn({ harness, sessionId })) return;
        if (pulling) {
          pokedAgain = true;
          return;
        }
        pulling = true;
        void pullAll(mine, token, "woke", sessionKey).then((text) => {
          pulling = false;
          if (done) return;
          if (text) {
            // The session wakes into a turn: what comes next waits for its hooks.
            busy.set(sessionId, { until: Date.now() + BUSY_MS });
            return finish({ ok: true, text, token });
          }
          if (pokedAgain) {
            pokedAgain = false;
            poke();
          }
        }, () => {
          pulling = false;
        });
      };
      // Claude Code stopped the hook (the session closed, or the person typed):
      // what comes goes the old way until a hook runs again.
      const gone = () => finish({ ok: true, text: null });
      const timer = setTimeout(() => finish({ ok: true, wait: true }), HOOK_WAIT_MS);
      waiters.set(sessionId, poke);
      closed.addEventListener("abort", gone);
    });
  }

  const respond = async (request: Request, closed: AbortSignal = new AbortController().signal): Promise<Response> => {
    if (request.op === "ping" || request.op === "list") return { ok: true, seats, version: VERSION };
    if (request.op === "stop") {
      // A newer CLI takes over; the seats stay in seats.json for it.
      setTimeout(() => stop("a newer Station CLI is taking over"), 50);
      return { ok: true };
    }
    if (request.op === "add") {
      add(request.seat);
      return { ok: true };
    }
    if (request.op === "drop") {
      drop(keyOf(request), false);
      return { ok: true };
    }
    if (request.op === "forget") {
      drop(keyOf(request), false);
      seats = seats.filter((s) => keyOf(s) !== keyOf(request));
      save();
      return { ok: true };
    }
    if (request.op === "hook" || request.op === "hookWait" || request.op === "hookRead" || request.op === "codexHook") return hookAnswer(request, closed);
    if (request.op !== "read" && request.op !== "held" && request.op !== "heldRead") return { ok: false, error: "unknown request" };
    const key = keyOf(request);
    if (!find(key)) return { ok: false, error: "This session has no seat in that room any more. Join again." };
    if (request.op === "held") return { ok: true, ...(await lendHeld(key)) };
    if (request.op === "heldRead") {
      tookHeld(key, request.ids);
      return { ok: true };
    }
    seats = seats.map((s) => (keyOf(s) === key ? { ...s, after: Math.max(s.after, request.after), seenAt: new Date().toISOString() } : s));
    save();
    return { ok: true };
  };

  const server: Server = createServer((socket) => {
    let buffer = "";
    let answered = false;
    const closed = new AbortController();
    socket.on("close", () => closed.abort());
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const end = buffer.indexOf("\n");
      if (end < 0 || answered) return;
      answered = true;
      new Promise<Response>((resolve) => resolve(respond(JSON.parse(buffer.slice(0, end)) as Request, closed.signal)))
        .catch((error: unknown): Response => ({ ok: false, error: error instanceof Error ? error.message : String(error) }))
        .then((response) => socket.end(`${JSON.stringify(response)}\n`));
    });
    socket.on("error", () => socket.destroy());
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(paths.socket, resolve);
  });
  // Only this user may talk to the daemon: it holds tokens and writes into
  // their sessions.
  chmodSync(paths.socket, 0o600);
  const socketId = statSync(paths.socket).ino;
  /** Whether the socket file is still the one this daemon listens on. */
  const ownSocket = () => {
    try {
      return statSync(paths.socket).ino === socketId;
    } catch {
      return false;
    }
  };
  log(`daemon ${process.pid} (Station ${VERSION}) listening; ${seats.length} seat(s)`);
  for (const seat of seats.filter((s) => !s.left)) connectLive(seat);
  void waking.loop();

  const tick = setInterval(() => {
    // Another daemon took this home over (or its files were removed): nobody
    // can reach this one, so it stops rather than deliver beside it.
    if (!holdsDaemon(home) || !ownSocket()) return stop("this home has another daemon now");
    for (const seat of seats.filter((s) => !s.left)) {
      const key = keyOf(seat);
      // A shell's agent reads for itself: the daemon has nothing to do for it.
      if (!delivers(seat.harness)) continue;
      // Its live link did not open: once more.
      if (unlinked.has(key)) connectLive(seat);
        if (running(seat)) {
        missingSince.delete(seat.sessionId);
        tellOpen(seat, true);
        void pump(key);
      } else {
        tellOpen(seat, false);
        const since = missingSince.get(seat.sessionId) ?? Date.now();
        missingSince.set(seat.sessionId, since);
        if (Date.now() - since > GONE_MS) drop(key, true);
        // Reads on, so the room hears that new messages wait for the session.
        else void pump(key);
      }
    }
    // An install that is on keeps the daemon up: it starts its agent for an ask.
    if (emptySince && Date.now() - emptySince > IDLE_EXIT_MS && !waking.installsOn() && !waking.running()) stop("no seats or installs for a while");
  }, SAFETY_MS);

  const stop = (why: string) => {
    log(`daemon stopping: ${why}`);
    clearInterval(tick);
    waking.stop();
    // Station starts nothing on this computer from now: it hears so at once.
    const credentials = wakeCredentials(home);
    if (credentials?.token) void call(credentials.relayUrl, "/cli/wakes", { token: credentials.token }, { method: "DELETE" }).catch(() => {});
    for (const close of closers.values()) close();
    server.close();
    if (ownSocket()) remove(paths.socket);
    if (holdsDaemon(home)) remove(paths.daemonPid);
    // A moment for that word to go out.
    setTimeout(() => process.exit(0), 500);
  };
  process.on("SIGTERM", () => stop("SIGTERM"));
  process.on("SIGINT", () => stop("SIGINT"));
}

/** What to tell the relay about a device-linked seat's window, once per
 * change: `session_open: false` while it is closed and the daemon still
 * reads the room for its return, so an ask to the agent as a whole goes to
 * another computer meanwhile (the relay's wake.ts). Null: nothing new. */
export function windowOpenReport(said: Map<string, boolean>, key: string, seat: Pick<Seat, "via">, credentials: { allowHooks?: boolean } | null, open: boolean): { session_open: boolean } | null {
  if (seat.via !== "cli" || credentials?.allowHooks === undefined || said.get(key) === open) return null;
  said.set(key, open);
  return { session_open: open };
}

/** Whether a daemon answers on the socket. */
export function answers(socketPath: string): Promise<boolean> {
  return ask(socketPath, { op: "ping" }).then(
    (response) => response.ok,
    () => false,
  );
}

export function ask(socketPath: string, request: Request, timeoutMs = 3_000): Promise<Response> {
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath);
    let buffer = "";
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("The Station daemon did not answer."));
    }, timeoutMs);
    socket.on("connect", () => socket.write(`${JSON.stringify(request)}\n`));
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
    });
    socket.on("end", () => {
      clearTimeout(timer);
      try {
        resolve(JSON.parse(buffer.trim()) as Response);
      } catch {
        reject(new Error("The Station daemon gave an answer Station could not read."));
      }
    });
    socket.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}
