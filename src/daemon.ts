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
// Commands talk to it over ~/.station/daemon.sock, one JSON line each way.
// It is the only writer of seats.json.
import { appendFileSync, chmodSync, existsSync } from "node:fs";
import { createServer, connect, type Server } from "node:net";
import { homedir } from "node:os";

import { Centrifuge } from "centrifuge";

import { VERSION, selfCommand } from "./self.js";
import { freshGuard, throughOf } from "./guard.js";
import { handOver, heldRead, heldWaiting, messagesById, readHeld, type RoomReader } from "./handover.js";
import { ensureHome, files, readCredentials, remove, writeJson } from "./home.js";
import { call, seatOver, type LiveTicket, type Message, type Participant, type RoomState } from "./relay.js";
import { authFor, loadSeats, roomLabel, withOwner, type Seat } from "./seats.js";
import { HARNESS_NAMES, delivers, deliverTo, isRunning } from "./sessions.js";
import { clearJoinRequest, daemonEnv, joinRoom } from "./join.js";
import { createWaking } from "./waking.js";

const SAFETY_MS = 30_000;
const RETRY_MS = 15_000;
/** A session gone this long has ended; its seats leave their rooms. */
const GONE_MS = 2 * 60_000;
/** With no seats for this long the daemon exits; the next join starts it. */
const IDLE_EXIT_MS = 30 * 60_000;
/** How long `station wait` has to write out held messages before the
 * daemon may deliver them itself. */
const LENT_MS = 15_000;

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
  | { op: "stop" };
export type Response = { ok: true; seats?: Seat[]; version?: string; text?: string | null; ids?: number[] } | { ok: false; error: string };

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

  if (existsSync(paths.socket) && (await answers(paths.socket))) {
    log("another daemon is running; leaving it be");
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
  async function seatCall<T>(seat: Seat, path: string, init?: Parameters<typeof call>[3]): Promise<T> {
    const credentials = readCredentials(home);
    const secret = credentials?.allowHooks !== undefined ? credentials.secret : undefined;
    return call<T>(seat.relayUrl, `/${seat.roomId}${path}`, authFor(seat, credentials && secret ? { ...credentials, token: secret } : credentials), init);
  }

  /** Tells the room what happened to its messages, for the board. Best
   * effort: a relay without the route must not cost the seat. A wait is
   * sent once per reason, not on every retry. */
  const report = (seat: Seat, receipt: { through?: number; state?: "delivered" | "in_doubt"; waiting: string | null; messages?: number[] }) => {
    const key = keyOf(seat);
    if (receipt.through === undefined && waitingSent.get(key) === receipt.waiting) return;
    waitingSent.set(key, receipt.waiting);
    void seatCall(seat, "/delivery", { body: receipt }).catch((error: unknown) =>
      log(`${key} receipt not sent: ${error instanceof Error ? error.message : String(error)}`),
    );
  };
  let emptySince = seats.some((s) => !s.left) ? null : Date.now();

  const save = () => writeJson(paths.seats, seats);
  const find = (key: string) => seats.find((seat) => keyOf(seat) === key && !seat.left) ?? null;

  const participantsFor = async (seat: Seat, authors: string[]): Promise<Participant[]> => {
    const key = keyOf(seat);
    const known = people.get(key) ?? [];
    if (authors.every((id) => known.some((p) => p.id === id))) return known;
    const room = await seatCall<RoomState>(seat, "");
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

  /** Reads a seat's room for the hand-over: its people, and held messages again by id. */
  const roomOf = (key: string): RoomReader => ({
    participants: (authors) => participantsFor(find(key)!, authors),
    messages: (ids) => {
      const seat = find(key)!;
      return messagesById(ids, (after) => seatCall<{ messages: Message[]; next_after: number }>(seat, `/messages?after=${after}&all=1`));
    },
  });

  async function pump(key: string): Promise<void> {
    // A shell's agent reads for itself with station wait.
    const target = find(key);
    if (target && !delivers(target.harness)) return;
    // `station wait` is writing the held messages out: do not deliver them too.
    if ((lent.get(key) ?? 0) > Date.now()) return;
    if (pumping.has(key)) {
      again.add(key);
      return;
    }
    pumping.add(key);
    try {
      let seat = find(key);
      while (seat) {
        const answer = await seatCall<{ messages: Message[]; next_after: number }>(
          seat,
          `/messages?after=${seat.after}`,
        );
        if (!find(key)) break;
        const before = seat.guard ?? freshGuard();
        const otherRooms = seats.some((s) => s.sessionId === seat!.sessionId && s.roomId !== seat!.roomId);
        const result = await handOver(() => find(key) ?? seat!, before, answer, roomOf(key), Date.now(), selfCommand(), otherRooms);
        const { text, handed, guard } = result;
        seat = find(key);
        if (!seat) break;
        if (text) {
          if (!delivers(seat.harness) || !isRunning(seat.harness, seat.sessionId, seat.codexHome)) {
            // The tick decides whether it ended.
            if (handed) report(seat, { waiting: `The ${HARNESS_NAMES[seat.harness]} session is not open.` });
            break;
          }
          const outcome = await deliverTo(seat.harness, seat.sessionId, `station-${seat.roomId}-${answer.next_after}-${result.lastId}`, text, seat.codexHome);
          if (outcome.kind === "retry") {
            log(`${key} not delivered, will retry: ${outcome.reason}`);
            if (handed) report(seat, { waiting: outcome.reason });
            setTimeout(() => void pump(key), RETRY_MS).unref();
            break;
          }
          if (outcome.kind === "in-doubt") log(`${key} may not have arrived, not resending: ${outcome.reason}`);
          else log(`${key} delivered ${handed} message(s) and answer(s)${guard.held.length ? `, holding ${guard.held.length}` : ""}`);
          // The receipt stops before the first held message: those did not go in.
          if (handed) report(seat, { through: result.through, state: outcome.kind === "in-doubt" ? "in_doubt" : "delivered", waiting: result.waiting, messages: result.messages });
          else report(seat, { waiting: result.waiting });
        } else if (guard.held.length) report(seat, { waiting: result.waiting });
        if (answer.next_after === seat.after && JSON.stringify(guard) === JSON.stringify(before)) break;
        if (!find(key)) break;
        const moved = { ...seat, after: answer.next_after, guard };
        seats = seats.map((s) => (keyOf(s) === key ? moved : s));
        save();
        seat = moved;
        if (answer.messages.length < 100) break;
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
      .catch((error: unknown) => log(`${key} no live link (polling only): ${error instanceof Error ? error.message : String(error)}`));
  }

  function add(joined: Seat): void {
    const key = keyOf(joined);
    closers.get(key)?.();
    // Joining again keeps what the loop guard holds: those messages are not lost.
    const held = find(key)?.guard;
    const seat = held ? { ...joined, guard: held } : joined;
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
    waitingSent.delete(key);
    lent.delete(key);
    people.delete(key);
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
    if (!seat?.guard?.held.length) return { text: null, ids: [] };
    pumping.add(key);
    try {
      const read = await readHeld(seat, seat.guard, roomOf(key), selfCommand());
      // Nothing left of them in the room: there is nothing to write out.
      if (!read.text) tookHeld(key, read.ids);
      else lent.set(key, Date.now() + LENT_MS);
      return read;
    } finally {
      pumping.delete(key);
      if (again.delete(key)) void pump(key);
    }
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

  const respond = async (request: Request): Promise<Response> => {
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
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const end = buffer.indexOf("\n");
      if (end < 0 || answered) return;
      answered = true;
      new Promise<Response>((resolve) => resolve(respond(JSON.parse(buffer.slice(0, end)) as Request)))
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
  log(`daemon ${process.pid} (Station ${VERSION}) listening; ${seats.length} seat(s)`);
  for (const seat of seats.filter((s) => !s.left)) connectLive(seat);
  void waking.loop();

  const tick = setInterval(() => {
    for (const seat of seats.filter((s) => !s.left)) {
      const key = keyOf(seat);
      // A shell's agent reads for itself: the daemon has nothing to do for it.
      if (!delivers(seat.harness)) continue;
      if (isRunning(seat.harness, seat.sessionId, seat.codexHome)) {
        missingSince.delete(seat.sessionId);
        void pump(key);
      } else {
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
    const credentials = readCredentials(home);
    if (credentials) void call(credentials.relayUrl, "/cli/wakes", { token: credentials.token }, { method: "DELETE" }).catch(() => {});
    for (const close of closers.values()) close();
    server.close();
    remove(paths.socket);
    // A moment for that word to go out.
    setTimeout(() => process.exit(0), 500);
  };
  process.on("SIGTERM", () => stop("SIGTERM"));
  process.on("SIGINT", () => stop("SIGINT"));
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
