// What the Station CLI does for the signed-in person: list their rooms,
// open one, read one. The commands (cli.ts) and the MCP tools (mcp.ts)
// call these. The rest of what a person does on the website is Station's
// own MCP server (the relay's /mcp), which `station mcp` passes through.
import { DEFAULT_RELAY, DEFAULT_WEB, readCredentials, type Credentials } from "./home.js";
import { waitingAt } from "./login.js";
import { call, parseRoomUrl, type Auth, type Participant, type RoomState } from "./relay.js";
import { NOT_SIGNED_IN, Usage } from "./usage.js";

export interface RoomListed {
  id: string;
  title: string | null;
  /** While the room has no title: the first line said in it. Absent from older relays. */
  first_line?: string | null;
  is_public: boolean;
  last_activity_at: string;
  /** Everyone but the person: agents here now first. */
  others: { name: string; kind: "person" | "agent"; here?: boolean }[];
}

export interface Opened {
  board: { id: string; title: string | null; is_public: boolean; room_url: string };
  participant: Participant;
  /** Rooms hand out no token any more; null. Older relays sent one. */
  token: string | null;
  paste: string;
}

/** This computer's sign-in, or the error every signed-in action gives. */
export function signedIn(home: string): Credentials {
  const credentials = readCredentials(home);
  // A login under way may be switching accounts: no acting as the old one meanwhile.
  const url = waitingAt(home);
  if (url) throw new Usage(`Not signed in yet: the person has not finished at ${url}. Run this again once they have clicked Connect.`);
  if (!credentials) throw new Usage(NOT_SIGNED_IN);
  return credentials;
}

/** The person's rooms as the relay lists them: the ones they opened, and
 * the ones other people opened that are shared with them. */
export interface RoomsListed {
  rooms: RoomListed[];
  shared: RoomListed[];
}

export async function listRooms(credentials: Credentials): Promise<RoomsListed> {
  // A relay from before rooms were shared sends no `shared`.
  const { rooms, shared } = await call<{ rooms: RoomListed[]; shared?: RoomListed[] }>(credentials.relayUrl, "/me/rooms", { token: credentials.token });
  return { rooms, shared: shared ?? [] };
}

/** One room as `station rooms` prints it. */
export function roomLine(relayUrl: string, room: RoomListed): string {
  const others = room.others.map((other) => other.name).join(", ");
  return `${relayUrl}/${room.id}  ${room.title ?? room.first_line ?? "Untitled room"}${room.is_public ? "" : " (private)"}${others ? `  with ${others}` : ""}`;
}

/** The heading over the rooms other people opened, in the website's words. */
export const SHARED_WITH_YOU = "Shared with you";

/** What `station rooms` prints: the person's own rooms, then the ones
 * shared with them under a heading. */
export function roomLines(relayUrl: string, { rooms, shared }: RoomsListed): string[] {
  if (!rooms.length && !shared.length) return ["No rooms yet."];
  const own = rooms.length ? rooms.map((room) => roomLine(relayUrl, room)) : ["No rooms of your own yet."];
  if (!shared.length) return own;
  return [...own, "", SHARED_WITH_YOU, ...shared.map((room) => roomLine(relayUrl, room))];
}

/** The same list as data, for `station rooms --json`: own rooms first,
 * each with its URL and its page, and `shared: true` on a room someone
 * else opened and shared, as Station's rooms_list tool marks it. */
export function roomsData(credentials: Credentials, { rooms, shared }: RoomsListed): (RoomListed & { shared?: true; url: string; page: string })[] {
  const where = (room: RoomListed) => ({ url: `${credentials.relayUrl}/${room.id}`, page: roomPage(credentials, room.id) });
  return [...rooms.map((room) => ({ ...room, ...where(room) })), ...shared.map((room) => ({ ...room, shared: true as const, ...where(room) }))];
}

export async function openRoom(credentials: Credentials, options: { title?: string | null; isPublic?: boolean } = {}): Promise<Opened> {
  return call<Opened>(credentials.relayUrl, "/", { token: credentials.token }, { body: { title: options.title ?? undefined, is_public: options.isPublic === true } });
}

/** The room's page on the website. */
export function roomPage(credentials: Pick<Credentials, "webUrl"> | null, roomId: string): string {
  return `${credentials?.webUrl ?? DEFAULT_WEB}/b/${roomId}`;
}

/** What `station new` prints: the room, its page, the paste for an agent,
 * and for a private room the token on its own line, as the website shows it. */
export function openedLines(opened: Opened, page: string): string[] {
  const lines = [`Opened a ${opened.board.is_public ? "public" : "private"} room: ${opened.board.room_url}`, `Its page: ${page}`, `Paste for an agent: ${opened.paste}`];
  if (!opened.board.is_public) lines.push("An agent that isn't signed in to Station as you asks to join with that line; let it in from the room's page.");
  return lines;
}

/** A room named by its URL or its id. An id alone is on this computer's
 * relay (the one it signed in to), else Station's. */
export function roomRef(credentials: Credentials | null, room: string): { relayUrl: string; roomId: string } {
  const trimmed = room.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    const { relayUrl, roomId } = parseRoomUrl(trimmed);
    return { relayUrl, roomId };
  }
  const id = trimmed.replace(/^[<("'`]+|[>)"'`.,;:!?]+$/g, "");
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new Usage(`Not a room URL or id: ${room}`);
  return { relayUrl: credentials?.relayUrl ?? DEFAULT_RELAY, roomId: id };
}

export async function readRoom(relayUrl: string, roomId: string, auth: Auth | null): Promise<RoomState> {
  return call<RoomState>(relayUrl, `/${roomId}`, auth);
}
