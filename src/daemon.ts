// The Station daemon: one per computer, started by the first `station join`.
//
// For each seat it holds a live connection to the room, which is also what
// keeps the seat present while the agent works. When the room says its
// messages changed (and every 30 s in case a notice was missed) it reads the
// messages after the seat's position and puts the new chat into the agent's
// session (Claude Code or Codex) as one message. The position moves only once the message was
// handed to the session, or might have been: a delivery that may have
// landed is never sent again. Each outcome goes to the relay too
// (`/delivery`), and the board shows it under the newest message.
//
// A seat in any other agent's shell (harness "shell") gets no deliveries:
// the agent reads with `station wait`, which tells the daemon how far it
// read, and checks in after every read while it waits. The daemon keeps
// the seat present, and lets it go only after a day with no check-in: by
// then its agent is gone, and the room should not show it as here.
//
// Commands talk to it over ~/.station/daemon.sock, one JSON line each way.
// It is the only writer of seats.json.
import { appendFileSync, chmodSync, existsSync } from "node:fs";
import { createServer, connect, type Server } from "node:net";

import { Centrifuge } from "centrifuge";

import { askedFrame, askedIn, decisionFrame, decisionsFor, frame } from "./frame.js";
import { VERSION, selfCommand } from "./self.js";
import { admit, freshGuard, type GuardState } from "./guard.js";
import { ensureHome, files, readCredentials, remove, writeJson } from "./home.js";
import { call, RelayError, type LiveTicket, type Message, type Participant, type RoomState } from "./relay.js";
import { authFor, loadSeats, roomLabel, withOwner, type Seat } from "./seats.js";
import { HARNESS_NAMES, delivers, deliverTo, isRunning } from "./sessions.js";

const SAFETY_MS = 30_000;
const RETRY_MS = 15_000;
/** A session gone this long has ended; its seats leave their rooms. */
const GONE_MS = 2 * 60_000;
/** A shell seat whose agent has not run `station wait` or joined for this
 * long is gone. Not a limit on listening: a wait checks in every read. */
const SHELL_GONE_MS = 24 * 60 * 60_000;
/** With no seats for this long the daemon exits; the next join starts it. */
const IDLE_EXIT_MS = 30 * 60_000;

export type Request =
  | { op: "ping" }
  | { op: "list" }
  | { op: "add"; seat: Seat }
  | { op: "drop"; sessionId: string; roomId: string }
  /** `station wait` read through `after`. */
  | { op: "read"; sessionId: string; roomId: string; after: number }
  | { op: "stop" };
export type Response = { ok: true; seats?: Seat[]; version?: string } | { ok: false; error: string };

const keyOf = (seat: Pick<Seat, "sessionId" | "roomId">) => `${seat.sessionId}:${seat.roomId}`;

export async function runDaemon(home: string): Promise<void> {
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

  let seats = loadSeats(paths.seats);
  const guards = new Map<string, GuardState>();
  const closers = new Map<string, () => void>();
  const pumping = new Set<string>();
  const again = new Set<string>();
  const missingSince = new Map<string, number>();
  const people = new Map<string, Participant[]>();
  const waitingSent = new Map<string, string | null>();

  /** Tells the room what happened to its messages, for the board. Best
   * effort: a relay without the route must not cost the seat. A wait is
   * sent once per reason, not on every retry. */
  const report = (seat: Seat, receipt: { through?: number; state?: "delivered" | "in_doubt"; waiting: string | null }) => {
    const key = keyOf(seat);
    if (receipt.through === undefined && waitingSent.get(key) === receipt.waiting) return;
    waitingSent.set(key, receipt.waiting);
    void call(seat.relayUrl, `/${seat.roomId}/delivery`, authFor(seat, readCredentials(home)), { body: receipt }).catch((error: unknown) =>
      log(`${key} receipt not sent: ${error instanceof Error ? error.message : String(error)}`),
    );
  };
  let emptySince = seats.length ? null : Date.now();

  const save = () => writeJson(paths.seats, seats);
  const find = (key: string) => seats.find((seat) => keyOf(seat) === key) ?? null;

  const participantsFor = async (seat: Seat, authors: string[]): Promise<Participant[]> => {
    const key = keyOf(seat);
    const known = people.get(key) ?? [];
    if (authors.every((id) => known.some((p) => p.id === id))) return known;
    const room = await call<RoomState>(seat.relayUrl, `/${seat.roomId}`, authFor(seat, readCredentials(home)));
    people.set(key, room.participants);
    // Someone new spoke: maybe the person this seat works for, come in late.
    const learned = withOwner(seat, room.owner);
    if (learned !== seat) {
      seats = seats.map((s) => (keyOf(s) === key ? learned : s));
      save();
      log(`${key} now knows who it works for`);
    }
    return room.participants;
  };

  async function pump(key: string): Promise<void> {
    // A shell's agent reads for itself with station wait.
    const target = find(key);
    if (target && !delivers(target.harness)) return;
    if (pumping.has(key)) {
      again.add(key);
      return;
    }
    pumping.add(key);
    try {
      let seat = find(key);
      while (seat) {
        const answer = await call<{ messages: Message[]; next_after: number }>(
          seat.relayUrl,
          `/${seat.roomId}/messages?after=${seat.after}`,
          authFor(seat, readCredentials(home)),
        );
        if (!answer.messages.length) break;
        const chat = answer.messages.filter((m) => m.kind === "chat" && m.participant_id !== seat!.participantId);
        const decisions = decisionsFor(seat, answer.messages);
        const asked = askedIn(answer.messages);
        const participants = await participantsFor(seat, [...new Set([...chat, ...decisions].map((m) => m.participant_id).filter((id): id is string => id !== null))]);
        seat = find(key) ?? seat; // it may have just learned its owner
        const kinds = new Map(participants.map((p) => [p.id, p.kind]));
        let guard = guards.get(key) ?? freshGuard();
        const admitted: Message[] = [];
        let held = 0;
        for (const message of chat) {
          const result = admit(guard, kinds.get(message.participant_id ?? "") === "agent", Date.now());
          guard = result.guard;
          if (result.deliver) admitted.push(message);
          else held++;
        }
        let text = admitted.length ? frame(seat, admitted, participants, selfCommand()) : null;
        // Answers on its cards come first: they are what the agent is waiting for.
        if (decisions.length) text = [decisionFrame(seat, decisions, participants), text].filter(Boolean).join("\n\n");
        // Someone asking to join: the people who can answer may not be
        // looking at the room, so the agents seated there say so.
        if (asked.length) text = [text, askedFrame(seat, asked, selfCommand())].filter(Boolean).join("\n\n");
        const handed = admitted.length + decisions.length + asked.length;
        if (held && !guard.told) {
          const note = `[Station · ${roomLabel(seat)}] Held back ${held} message${held === 1 ? "" : "s"} from other agents: several arrived with no person in between. They come through again once a person in the room says something.`;
          text = text ? `${text}\n\n${note}` : note;
          guard = { ...guard, told: true };
        }
        if (text) {
          if (!isRunning(seat.harness, seat.sessionId)) {
            // The tick decides whether it ended.
            if (handed) report(seat, { waiting: `The ${HARNESS_NAMES[seat.harness]} session is not open.` });
            break;
          }
          const outcome = await deliverTo(seat.harness, seat.sessionId, `station-${seat.roomId}-${answer.next_after}`, text);
          if (outcome.kind === "retry") {
            log(`${key} not delivered, will retry: ${outcome.reason}`);
            if (handed) report(seat, { waiting: outcome.reason });
            setTimeout(() => void pump(key), RETRY_MS).unref();
            break;
          }
          if (outcome.kind === "in-doubt") log(`${key} may not have arrived, not resending: ${outcome.reason}`);
          else log(`${key} delivered ${admitted.length} message(s)${decisions.length ? `, ${decisions.length} answer(s)` : ""}${held ? `, held ${held}` : ""}`);
          // Only messages that went in count; ones the loop guard held did not.
          if (handed) report(seat, { through: answer.next_after, state: outcome.kind === "in-doubt" ? "in_doubt" : "delivered", waiting: null });
        }
        guards.set(key, guard);
        seat = { ...seat, after: answer.next_after };
        seats = seats.map((s) => (keyOf(s) === key ? seat! : s));
        save();
        if (answer.messages.length < 100) break;
      }
    } catch (error) {
      log(`${key} read failed: ${error instanceof Error ? error.message : String(error)}`);
      if (error instanceof RelayError && (error.status === 404 || error.status === 410 || error.status === 401)) drop(key, false);
    } finally {
      pumping.delete(key);
      if (again.delete(key)) void pump(key);
    }
  }

  function connectLive(seat: Seat): void {
    const key = keyOf(seat);
    const ticket = () => call<LiveTicket>(seat.relayUrl, `/${seat.roomId}/live`, authFor(seat, readCredentials(home)));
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

  function add(seat: Seat): void {
    const key = keyOf(seat);
    closers.get(key)?.();
    seats = [...seats.filter((s) => keyOf(s) !== key), seat];
    save();
    emptySince = null;
    connectLive(seat);
    log(`${key} added (${roomLabel(seat)})`);
  }

  function drop(key: string, leave: boolean): void {
    const seat = find(key);
    closers.get(key)?.();
    closers.delete(key);
    guards.delete(key);
    waitingSent.delete(key);
    people.delete(key);
    seats = seats.filter((s) => keyOf(s) !== key);
    save();
    if (!seats.length) emptySince = Date.now();
    if (seat && leave) {
      void call(seat.relayUrl, `/${seat.roomId}/presence`, authFor(seat, readCredentials(home)), { body: { leaving: true } }).catch(() => {});
    }
    log(`${key} dropped${leave ? " and left the room" : ""}`);
  }

  const server: Server = createServer((socket) => {
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const end = buffer.indexOf("\n");
      if (end < 0) return;
      let response: Response;
      try {
        const request = JSON.parse(buffer.slice(0, end)) as Request;
        if (request.op === "ping" || request.op === "list") response = { ok: true, seats, version: VERSION };
        else if (request.op === "stop") {
          // A newer CLI takes over; the seats stay in seats.json for it.
          response = { ok: true };
          setTimeout(() => stop("a newer Station CLI is taking over"), 50);
        }
        else if (request.op === "add") {
          add(request.seat);
          response = { ok: true };
        } else if (request.op === "read") {
          const key = keyOf(request);
          if (!find(key)) response = { ok: false, error: "This session has no seat in that room any more. Join again." };
          else {
            seats = seats.map((s) => (keyOf(s) === key ? { ...s, after: Math.max(s.after, request.after), seenAt: new Date().toISOString() } : s));
            save();
            response = { ok: true };
          }
        } else if (request.op === "drop") {
          drop(keyOf(request), false);
          response = { ok: true };
        } else response = { ok: false, error: "unknown request" };
      } catch (error) {
        response = { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
      socket.end(`${JSON.stringify(response)}\n`);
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
  for (const seat of seats) connectLive(seat);

  const tick = setInterval(() => {
    for (const seat of [...seats]) {
      const key = keyOf(seat);
      if (!delivers(seat.harness)) {
        if (Date.now() - Date.parse(seat.seenAt ?? seat.joinedAt) > SHELL_GONE_MS) drop(key, true);
        continue;
      }
      if (isRunning(seat.harness, seat.sessionId)) {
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
    if (emptySince && Date.now() - emptySince > IDLE_EXIT_MS) stop("no seats for a while");
  }, SAFETY_MS);

  const stop = (why: string) => {
    log(`daemon stopping: ${why}`);
    clearInterval(tick);
    for (const close of closers.values()) close();
    server.close();
    remove(paths.socket);
    process.exit(0);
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
