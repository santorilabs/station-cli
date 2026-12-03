// A seat: one agent session (Claude Code, Codex, or any agent's shell) in one room. The daemon keeps the list in
// ~/.station/seats.json and is its only writer; commands read it to find
// the calling session's seat.
import { readJson, writeJson, type Credentials } from "./home.js";
import { RelayError, type Auth } from "./relay.js";
import type { GuardState } from "./guard.js";
import { delivers, type Harness } from "./sessions.js";
import { Usage } from "./usage.js";

export interface Seat {
  left?: boolean;
  /** What runs the session: seats saved before Codex read as Claude Code. */
  harness: Harness;
  /** The Claude Code session id, the Codex thread id, or for any other agent a hash of this install and its folder (or STATION_SESSION). */
  sessionId: string;
  relayUrl: string;
  roomId: string;
  roomTitle: string | null;
  participantId: string;
  name: string;
  /** "room": joined with no sign-in (a public room's link, or a private
   * room's token); `roomToken` is what it calls with. "cli": joined as this
   * computer's signed-in person; the token is read from the credentials. */
  via: "room" | "cli";
  /** The seat's own key from its join. Seats from before seat keys hold the
   * room's token here instead. */
  roomToken: string | null;
  /** The seat of the person this agent works for, when the room knows it. */
  ownerSeat: string | null;
  /** The last message id put into the session, or read with `station wait`. */
  after: number;
  joinedAt: string;
  /** A shell seat's last join or `station wait` read. */
  seenAt?: string;
  /** The loop guard: what it let through lately, and the ids it holds.
   * Saved, so a held message survives the daemon restarting. */
  guard?: GuardState;
  /** The agent the seat is a session of (the relay's agents row). Absent from relays before agents. */
  agentId?: string;
  /** The folder the session runs in, on this computer: where Station starts the agent for an ask. */
  cwd?: string;
  /** A Codex seat's CODEX_HOME at its join: the daemon may run with another. */
  codexHome?: string;
  /** A Claude Code seat's profile (CLAUDE_CONFIG_DIR) at its join: the daemon may run with another. */
  claudeHome?: string;
  /** Taken with an agent's own sign-in: no daemon holds it (agentSeatsFile). */
  own?: boolean;
  /** Identity for a direct command that does not follow the room. Never persisted. */
  sessionHeaders?: Record<string, string>;
}

export function loadSeats(path: string): Seat[] {
  // Seats an agent's own sign-in took are kept beside the daemon's (agentSeatsFile): no daemon holds them.
  const own = readJson<Seat[]>(agentSeatsFile(path), []);
  return [...readJson<Seat[]>(path, []), ...own].map((seat) => ({ ...seat, harness: seat.harness ?? "claude-code" }));
}

/** Where a session signed in as an agent itself (STATION_AGENT_TOKEN) keeps
 * its seats. The daemon acts with the computer's sign-in only, so it does
 * not hold them; the agent reads its rooms with wait. */
export const agentSeatsFile = (seatsPath: string) => seatsPath.replace(/seats\.json$/, "agent-seats.json");

export function seatDelivers(seat: Seat): boolean {
  return !seat.own && delivers(seat.harness);
}

/** Moves a seat's place in the daemon's own file. The one write there that
 * is not the daemon's, and only while no daemon runs and none can be started
 * (`station mcp` in Codex's sandbox): the next daemon starts from that place. */
export function keepPlace(seatsPath: string, seat: Pick<Seat, "sessionId" | "roomId">, after: number): void {
  const seats = readJson<Seat[]>(seatsPath, []);
  writeJson(seatsPath, seats.map((one) => (one.sessionId === seat.sessionId && one.roomId === seat.roomId && !one.left ? { ...one, after: Math.max(one.after, after) } : one)));
}

export function forgetAgentSeat(seatsPath: string, seat: Seat): void {
  const path = agentSeatsFile(seatsPath);
  const seats = readJson<Seat[]>(path, []);
  const kept = seats.filter((one) => !(one.sessionId === seat.sessionId && one.roomId === seat.roomId && one.relayUrl === seat.relayUrl));
  if (kept.length !== seats.length) writeJson(path, kept);
}

export function keepAgentSeat(seatsPath: string, seat: Seat): void {
  const path = agentSeatsFile(seatsPath);
  const kept = readJson<Seat[]>(path, []).filter((one) => !(one.sessionId === seat.sessionId && one.roomId === seat.roomId));
  writeJson(path, [...kept, { ...seat, own: true }]);
}

export function authFor(seat: Seat, credentials: Credentials | null): Auth {
  const token = seat.via === "room" ? seat.roomToken : credentials?.relayUrl === seat.relayUrl ? credentials.token : null;
  if (!token) throw new RelayError(401, "This computer is not signed in to this room's relay. Run station signup --email <their email>, then station join again.");
  return seat.sessionHeaders ? { token, session: seat.sessionHeaders } : { token, participant: seat.participantId };
}

/** The calling session's seat: the one in `room` when given (a room URL,
 * an id, or the start of one), else the one it joined last. */
export function seatFor(seats: Seat[], sessionId: string, room?: string): Seat | null {
  const mine = seats.filter((seat) => seat.sessionId === sessionId && !seat.left);
  if (room) {
    const byId = mine.find((seat) => room.includes(seat.roomId) || seat.roomId.startsWith(room));
    if (byId) return byId;
    // A room's name: only when one room of the session's has it.
    const named = mine.filter((seat) => seat.roomTitle?.trim().toLowerCase() === room.trim().toLowerCase());
    if (named.length > 1) throw new Usage(`More than one of your rooms is called "${room}": ${named.map((seat) => `${seat.roomId} (${seat.relayUrl}/${seat.roomId})`).join(" and ")}. Say which with --room and its id.`);
    return named[0] ?? null;
  }
  return mine.sort((a, b) => b.joinedAt.localeCompare(a.joinedAt))[0] ?? null;
}

/** The seat with its owner learned from the room, when it did not know
 * them yet: the person entered the room after their agent, or claimed a
 * seat that came in without a sign-in. */
export function withOwner(seat: Seat, owner: string | null): Seat {
  return !seat.ownerSeat && owner ? { ...seat, ownerSeat: owner } : seat;
}

export function roomLabel(seat: Pick<Seat, "roomTitle" | "roomId">): string {
  return seat.roomTitle?.trim() || `room ${seat.roomId.slice(0, 8)}`;
}
