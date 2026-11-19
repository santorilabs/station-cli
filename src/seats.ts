// A seat: one agent session (Claude Code, Codex, or any agent's shell) in one room. The daemon keeps the list in
// ~/.station/seats.json and is its only writer; commands read it to find
// the calling session's seat.
import { readJson, type Credentials } from "./home.js";
import type { Auth } from "./relay.js";
import type { GuardState } from "./guard.js";
import type { Harness } from "./sessions.js";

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
  /** A shell seat's last join or `station wait` read: the daemon lets it go after a day without one. */
  seenAt?: string;
  /** The loop guard: what it let through lately, and the ids it holds.
   * Saved, so a held message survives the daemon restarting. */
  guard?: GuardState;
}

export function loadSeats(path: string): Seat[] {
  return readJson<Seat[]>(path, []).map((seat) => ({ ...seat, harness: seat.harness ?? "claude-code" }));
}

export function authFor(seat: Seat, credentials: Credentials | null): Auth {
  const token = seat.via === "room" ? seat.roomToken : credentials?.token;
  if (!token) throw new Error("This computer is not signed in any more. Run station login, then station join again.");
  return { token, participant: seat.participantId };
}

/** The calling session's seat: the one in `room` when given (a room URL,
 * an id, or the start of one), else the one it joined last. */
export function seatFor(seats: Seat[], sessionId: string, room?: string): Seat | null {
  const mine = seats.filter((seat) => seat.sessionId === sessionId && !seat.left);
  if (room) return mine.find((seat) => room.includes(seat.roomId) || seat.roomId.startsWith(room)) ?? null;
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
