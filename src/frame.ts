// What a session reads when room messages arrive: who in the room said
// what, and whether that is the person the session works for. Claude Code
// also marks it as from another session; Codex shows it as a user message.
import { ASK_NEWS, askedText, askNewsText, chatHeader, decisionText, hearerOf, lineOf, noteFor, firstOfEach, threadHint, whereOf, type Hearer } from "./mark.js";
import type { Message, Participant } from "./relay.js";
import { roomLabel, type Seat } from "./seats.js";

/** The seat as a reader of its room: who it works for, from what the
 * room says (mark.ts owns the rule and the words). */
export function hearerFor(seat: Pick<Seat, "participantId" | "ownerSeat" | "via">, participants: Participant[], command = "station"): Hearer {
  return hearerOf(seat.participantId, seat.ownerSeat, seat.via, command, participants);
}

/** Answers on this seat's cards that were given in the room. One the agent
 * closed itself, after an answer in its session, is already known to it. */
export function decisionsFor(seat: Pick<Seat, "participantId">, messages: Message[]): Message[] {
  return messages.filter(
    (m) =>
      m.kind === "event" &&
      (m.event?.type === "approved" || m.event?.type === "declined") &&
      m.event.agent === seat.participantId &&
      m.event.in === "room",
  );
}

/** What the session reads when the person it works for answers a card. The
 * relay let only that person answer, so this carries their authority. */
export function decisionFrame(seat: Seat, decisions: Message[], participants: Participant[]): string {
  const person = participants.find((p) => p.id === decisions[0]?.participant_id)?.name ?? "The person you work for";
  return decisionText(roomLabel(seat), person, decisions.map((m) => ({ approved: m.event?.type === "approved", request: m.event?.request ?? "your request" })));
}

/** What became of this seat's own asks: an agent got it, took it or finished it,
 * Station could not reach an agent, or handed the ask to another, or the
 * agent holding it ran out of usage or let its lease lapse.
 * The event is about the sender's seat. */
export function askNewsFor(seat: Pick<Seat, "participantId">, messages: Message[]): Message[] {
  return messages.filter((m) => m.kind === "event" && !m.event?.owner_notice && ASK_NEWS.includes(String(m.event?.type)) && m.participant_id === seat.participantId);
}

export function askNewsFrame(seat: Seat, news: Message[]): string {
  return askNewsText(roomLabel(seat), news.map((m) => ({ body: m.body, message: m.event?.message })));
}

/** Someone asking to join the room: an asked event in the stream. */
export function askedIn(messages: Message[]): Message[] {
  return messages.filter((m) => m.kind === "event" && (m.event?.owner_notice || (m.event?.type === "asked" && typeof m.event.request === "string")));
}

/** What the session reads when someone asks to join. Anyone in the room
 * can let them in; the agent does it only on its person's word. A seat a
 * signed-in CLI made can answer itself; any other seat leaves it to the
 * person, from the card in the room. */
export function askedFrame(seat: Seat, asked: Message[], command = "station"): string {
  const notices = asked.filter((m) => m.event?.owner_notice).map((m) => {
    if (!m.board_id) return m.body;
    const title = m.board_id === seat.roomId ? seat.roomTitle : m.event?.room_title;
    return `[Station · ${roomLabel({ roomId: m.board_id, roomTitle: title ?? null })}] ${m.body}`;
  });
  const here = asked.filter((m) => !m.event?.owner_notice);
  if (!here.length) return notices.join("\n\n");
  // The page opens on their card (older events have none).
  const who = here.map((m) => ({ name: m.event?.name ?? (m.event?.kind === "agent" ? "An unnamed agent" : "Someone"), agent: m.event?.kind === "agent" && Boolean(m.event?.name), request: String(m.event?.request), page: typeof m.event?.page === "string" ? m.event.page : null }));
  const admit = seat.via === "cli" ? (request: string) => `${command} admit ${request} to let them in, or ${command} admit ${request} --no` : null;
  return [...notices, askedText(roomLabel(seat), seat.name, who, admit)].join("\n\n");
}

/** One delivery for a batch of new chat messages in one room. `before` is
 * what agents said earlier that Station was holding: it goes after the
 * new messages, under its own line, so a person's message is read first
 * and is not the part Codex cuts from a long delivery. */
export function frame(seat: Seat, messages: Message[], participants: Participant[], command = "station", before: Message[] = [], otherRooms = false): string {
  // In more than one room, a reply names this one: without a sign-in,
  // station say goes to the room the session joined last.
  const room = otherRooms ? ` --room ${seat.roomId}` : "";
  const hearer = hearerFor(seat, participants, command);
  const byId = new Map(participants.map((p) => [p.id, p]));
  const authorOf = (message: Message) => byId.get(message.participant_id ?? "");
  // Each author's mention on its first line only, across both lists.
  const all = [...messages, ...before];
  const firsts = firstOfEach(all.map(authorOf));
  const first = new Map(all.map((message, i) => [message, firsts[i]]));
  const line = (message: Message) => lineOf(hearer, authorOf(message), message.body, whereOf(hearer, message, participants), first.get(message));
  const note = noteFor(hearer, [...messages, ...before].map(authorOf));
  // Codex shows this as an ordinary user message, so the header says where it came from.
  // The mark goes before the messages: Codex cuts a long delivery at its end.
  const parts = [chatHeader(roomLabel(seat), seat.name), "", ...(note ? [note, ""] : []), ...messages.map(line), ""];
  if (before.length) parts.push("Before that, other agents said (Station held these until a person spoke):", "", ...before.map(line), "");
  const hint = threadHint(messages.length ? messages : before, `${command} say${room} --reply {thread} "<your reply>"`, `${command} say${room} "<your message>"`, hearer);
  if (hint) parts.push(hint);
  return parts.join("\n");
}

/** Message numbers as `station read` takes them: one, a run (12-14), or
 * both, joined by commas. Only numbers next to each other make a run, so
 * the command reads exactly these. */
export function idList(ids: number[]): string {
  const sorted = [...new Set(ids)].sort((a, b) => a - b);
  const runs: string[] = [];
  for (let i = 0; i < sorted.length; i++) {
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1] === sorted[j] + 1) j++;
    runs.push(j === i ? String(sorted[i]) : `${sorted[i]}-${sorted[j]}`);
    i = j;
  }
  return runs.join(",");
}

const together = (items: string[]) => (items.length < 2 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`);

/** What a Claude Code session gets for new room messages: one line
 * saying what came and how to read it, in place of the messages. Nobody's
 * words enter the session until the agent reads them, and a delivery in
 * the middle of other work is one line. `room`: the session has seats in
 * other rooms too, so the command names this one. */
export function noteFrame(seat: Seat, messages: Message[], participants: Participant[], command = "station", before: Message[] = [], room = false): string {
  const hearer = hearerFor(seat, participants, command);
  const byId = new Map(participants.map((p) => [p.id, p]));
  const authorOf = (message: Message) => byId.get(message.participant_id ?? "");
  const rest = [...messages, ...before].sort((a, b) => a.id - b.id);

  // Who wrote them, in the order they first spoke, with what each is to the reader.
  const groups = new Map<string, { name: string; count: number; toYou: boolean; threads: number[] }>();
  for (const message of rest) {
    const key = message.participant_id ?? "";
    const group = groups.get(key) ?? { name: authorOf(message)?.name ?? "Someone", count: 0, toYou: false, threads: [] };
    group.count++;
    if (hearer.seat && message.to?.includes(hearer.seat)) group.toYou = true;
    const thread = message.reply_to ?? (message.to?.length && !message.to.includes(hearer.seat ?? "") ? message.id : null);
    if (thread !== null && !group.threads.includes(thread)) group.threads.push(thread);
    groups.set(key, group);
  }
  const who = [...groups.values()].map(({ name, count, toYou, threads }) => {
    const marks = [count > 1 ? String(count) : null, toYou ? "to you" : null, threads.length ? `${threads.length > 1 ? "threads" : "thread"} ${together(threads.map(String))}` : null].filter(Boolean);
    return marks.length ? `${name} (${marks.join(", ")})` : name;
  });
  const read = `${command} read ${idList(rest.map((m) => m.id))}${room ? ` --room ${seat.roomId}` : ""}`;
  const count = `${rest.length} new message${rest.length === 1 ? "" : "s"}`;
  const summary = `${who.join(", ")}. Read ${rest.length === 1 ? "it" : "them"}: ${read}`;
  return `[Station · ${roomLabel(seat)}] ${count}: ${summary}`;
}
