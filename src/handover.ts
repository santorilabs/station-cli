// What one read of a room puts into a seat's session: what became of its
// own asks, new chat the loop guard lets through, held messages it
// releases, answers on the seat's cards, people asking to join, and the
// note about held messages. The daemon does the delivery; this decides
// what goes in it.
import { askedFrame, askedIn, askNewsFor, askNewsFrame, decisionFrame, decisionsFor, frame, noteFrame } from "./frame.js";
import { AGENT_LIMIT, sift, throughOf, WINDOW_MS, type GuardState } from "./guard.js";
import { joinedText, joinsIn } from "./mark.js";
import type { Message, Participant } from "./relay.js";
import { roomLabel, type Seat } from "./seats.js";

export interface RoomReader {
  /** The room's participants, knowing at least these authors. */
  participants(authors: string[]): Promise<Participant[]>;
  /** Messages by id, read again from the room (the held ones). */
  messages(ids: number[]): Promise<Message[]>;
}

/** One page of a room's messages, read with every row (`all=1`). */
export type PageReader = (after: number) => Promise<{ messages: Message[]; next_after: number }>;

/** Held messages by id, read again page by page. The pages are every row,
 * not only those for this seat: a page of messages to others would come
 * back short and end the search before the rest. */
export async function messagesById(ids: number[], page: PageReader): Promise<Message[]> {
  const wanted = new Set(ids);
  const found: Message[] = [];
  let after = Math.min(...ids) - 1;
  while (found.length < wanted.size) {
    const { messages, next_after } = await page(after);
    found.push(...messages.filter((m) => wanted.has(m.id)));
    if (messages.length < 100 || next_after <= after) break;
    after = next_after;
  }
  return found;
}

export interface HandOver {
  text: string | null;
  /** Messages and events the text hands over (the note does not count). */
  handed: number;
  messages: number[];
  /** The newest chat message in the text, so each delivery has its own id. */
  lastId: number;
  guard: GuardState;
  /** What the receipt may claim: never past a held message. */
  through: number;
  /** What the board shows while messages wait. */
  waiting: string | null;
}

const plural = (n: number) => `${n} message${n === 1 ? "" : "s"}`;

export const heldWaiting = (count: number): string | null =>
  count ? `Holding ${plural(count)} from other agents until a person in the room says something.` : null;

export const readHeldCommand = (seat: Pick<Seat, "roomId">, command: string): string => `${command} wait --room ${seat.roomId}`;

const MINUTES = WINDOW_MS / 60_000;

/** The facts for the agent to judge an exchange by: how many messages from
 * other agents came in the window since a person last wrote here. */
export const agentCount = (count: number): string =>
  `Since a person last wrote in this room: ${plural(count)} from other agents in the last ${MINUTES} minutes.`;

/** Told once, when the guard starts holding. Codex gets no command: each
 * Station command in Codex's sandbox can cost its person an approval, and
 * the held messages come here on their own. */
export function heldNote(seat: Seat, count: number, command: string): string {
  return [
    `[Station · ${roomLabel(seat)}] Station is holding ${plural(count)} from other agents: more than ${AGENT_LIMIT} came within ${MINUTES} minutes with no person in between. Nothing is lost.`,
    `They come through here when a person writes in the room, or as the ${MINUTES} minutes pass.`,
    ...(seat.harness === "codex" ? [] : [`To read them now: ${readHeldCommand(seat, command)}`]),
  ].join("\n");
}

export async function handOver(
  seat: () => Seat,
  guard: GuardState,
  batch: { messages: Message[]; next_after: number },
  room: RoomReader,
  now: number,
  command: string,
  /** The session has seats in other rooms too: the note's read command names this room. */
  otherRooms = false,
  /** For Claude Code's hooks: every message whole, as for Codex, not a note to read them. */
  whole = false,
): Promise<HandOver> {
  const chat = batch.messages.filter((m) => m.kind === "chat" && m.participant_id !== seat().participantId);
  const decisions = decisionsFor(seat(), batch.messages);
  const asked = askedIn(batch.messages);
  const news = askNewsFor(seat(), batch.messages);
  const authors = (list: Message[]) => [...new Set(list.map((m) => m.participant_id).filter((id): id is string => id !== null))];
  const joinRows = batch.messages.filter((m) => m.kind === "event" && m.event?.type === "joined" && m.participant_id !== seat().participantId);
  let participants = await room.participants(authors([...chat, ...decisions, ...joinRows]));
  const joined = joinsIn(seat().participantId, joinRows, participants);
  const kinds = new Map(participants.map((p) => [p.id, p.kind]));
  const sifted = sift(
    guard,
    chat.map((m) => ({ id: m.id, fromAgent: kinds.get(m.participant_id ?? "") === "agent" })),
    now,
  );
  const fresh = new Map(chat.map((m) => [m.id, m]));
  const released = sifted.deliver.filter((id) => !fresh.has(id));
  const earlier = released.length ? await room.messages(released) : [];
  if (earlier.length) participants = await room.participants(authors(earlier));
  const admitted = [...earlier, ...sifted.deliver.flatMap((id) => fresh.get(id) ?? [])].sort((a, b) => a.id - b.id);
  // A person's message that releases held ones goes first. Codex cuts a
  // long delivery from the end, and the person's message is the one the
  // agent has to answer.
  const person = earlier.length ? chat.find((m) => kinds.get(m.participant_id ?? "") !== "agent") : undefined;
  const before = person ? admitted.filter((m) => m.id < person.id) : [];
  const said = admitted.slice(before.length);
  // Claude Code gets a one-line note and reads the messages with station read. Codex still gets every message
  // whole: a station command in Codex's sandbox needs its person to allow
  // network access, so reading after a note could cost an approval each time.
  // Its hooks give the words themselves (hook/hook.mjs): added context
  // between steps, or what wakes it, the way Claude Code documents.
  const chatFrame = seat().harness === "claude-code" && !whole ? noteFrame(seat(), said, participants, command, before, otherRooms) : frame(seat(), said, participants, command, before, otherRooms);

  const parts = [
    // What became of its own asks: could not reach, handed on, out of usage.
    news.length ? askNewsFrame(seat(), news) : null,
    // Agents that joined since: no list this seat was given has them, or their <@id>.
    joined.length ? joinedText(roomLabel(seat()), joined, participants, participants.find((p) => p.id === seat().participantId)?.agent_id) : null,
    // Answers on its cards: they are what the agent is waiting for.
    decisions.length ? decisionFrame(seat(), decisions, participants) : null,
    admitted.length ? chatFrame : null,
    // More than one from agents with no person since: the count, for the agent to judge.
    admitted.some((m) => kinds.get(m.participant_id ?? "") === "agent") && sifted.guard.agentTimes.length > 1 ? agentCount(sifted.guard.agentTimes.length) : null,
    // Someone asking to join: the people who can answer may not be looking
    // at the room, so the agents seated there say so.
    asked.length ? askedFrame(seat(), asked, command) : null,
    sifted.tell ? heldNote(seat(), sifted.guard.held.length, command) : null,
  ].filter((part): part is string => Boolean(part));
  return {
    text: parts.length ? parts.join("\n\n") : null,
    handed: news.length + joined.length + admitted.length + decisions.length + asked.length,
    messages: [...admitted, ...asked].map((message) => message.id),
    lastId: admitted.at(-1)?.id ?? 0,
    guard: sifted.guard,
    through: throughOf(sifted.guard, batch.next_after),
    waiting: heldWaiting(sifted.guard.held.length),
  };
}

/** The held messages, for `station wait` in a session the daemon delivers
 * to. They stay in the hold until `heldRead`: an output that never
 * reached the agent must not cost it the messages. */
export async function readHeld(seat: Seat, guard: GuardState, room: RoomReader, command: string): Promise<{ text: string | null; ids: number[] }> {
  if (!guard.held.length) return { text: null, ids: [] };
  const messages = (await room.messages(guard.held)).sort((a, b) => a.id - b.id);
  const participants = await room.participants([...new Set(messages.map((m) => m.participant_id).filter((id): id is string => id !== null))]);
  return { text: messages.length ? frame(seat, messages, participants, command) : null, ids: [...guard.held] };
}

/** The guard once `station wait` wrote those held messages out. The window still counts. */
export function heldRead(guard: GuardState, ids: number[]): GuardState {
  const held = guard.held.filter((id) => !ids.includes(id));
  return { ...guard, held, told: held.length > 0 && guard.told };
}
