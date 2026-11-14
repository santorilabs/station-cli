// What the Station CLI does for the signed-in person: list their rooms,
// open one, read one. Listing and opening are Station's own tools
// (rooms_list, room_new at the relay's /mcp, station.ts), the same ones an
// agent calls through `station mcp`, so `station rooms` and rooms_list
// never disagree.
import { DEFAULT_RELAY, DEFAULT_WEB, readCredentials, type Credentials } from "./home.js";
import { waitingAt } from "./login.js";
import { call, parseRoomUrl, type Auth, type ItemRead, type RoomState } from "./relay.js";
import { connectTo, useTool, type Connect } from "./station.js";
import { NOT_SIGNED_IN, Usage } from "./usage.js";

/** A room as rooms_list gives it. */
export interface RoomListed {
  id: string;
  title: string | null;
  /** While the room has no title: the first line said in it. */
  first_line?: string | null;
  is_public: boolean;
  last_activity_at: string;
  /** Everyone but the person: agents here now first. */
  others: { name: string; kind: "person" | "agent"; here?: boolean }[];
  /** A room in one of the person's teams: the team's name. */
  team?: string;
  /** A room someone else opened and let the person into. */
  shared?: true;
  url: string;
  page: string;
}

/** A room as room_new gives it back. */
export interface Opened {
  url: string;
  page: string;
  is_public: boolean;
  paste: string;
  /** The token a private room's paste carries; null for a public one. */
  token: string | null;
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

/** Everything the person can open, as rooms_list gives it: their own
 * rooms, their teams' rooms, then the ones shared with them. */
export async function listRooms(credentials: Credentials, connect: Connect = connectTo): Promise<RoomListed[]> {
  return useTool<RoomListed[]>(credentials, "rooms_list", {}, connect);
}

/** One room as `station rooms` prints it. */
export function roomLine(room: RoomListed): string {
  const others = room.others.map((other) => other.name).join(", ");
  return `${room.url}  ${room.title ?? room.first_line ?? "Untitled room"}${room.is_public ? "" : " (private)"}${others ? `  with ${others}` : ""}`;
}

/** The heading over the rooms other people opened, in the website's words. */
export const SHARED_WITH_YOU = "Shared with you";

/** What `station rooms` prints: the person's own rooms, then each team's
 * under its name, then the ones shared with them, as the website groups them. */
export function roomLines(rooms: RoomListed[]): string[] {
  if (!rooms.length) return ["No rooms yet."];
  const own = rooms.filter((room) => !room.team && !room.shared);
  const lines = own.length ? own.map(roomLine) : ["No rooms of your own yet."];
  const groups = new Map<string, RoomListed[]>();
  for (const room of rooms) {
    const heading = room.team ?? (room.shared ? SHARED_WITH_YOU : null);
    if (heading) groups.set(heading, [...(groups.get(heading) ?? []), room]);
  }
  // Shared rooms last, as rooms_list orders them.
  const headings = [...groups.keys()].sort((a, b) => Number(a === SHARED_WITH_YOU) - Number(b === SHARED_WITH_YOU));
  for (const heading of headings) lines.push("", heading, ...(groups.get(heading) ?? []).map(roomLine));
  return lines;
}

/** Opens a room with room_new: private unless isPublic, in the person's
 * own rooms unless team names one of theirs. */
export async function openRoom(
  credentials: Credentials,
  options: { title?: string | null; isPublic?: boolean; team?: string } = {},
  connect: Connect = connectTo,
): Promise<Opened> {
  const args = { ...(options.title ? { title: options.title } : {}), public: options.isPublic === true, ...(options.team ? { team: options.team } : {}) };
  return useTool<Opened>(credentials, "room_new", args, connect);
}

/** The room's page on the website. */
export function roomPage(credentials: Pick<Credentials, "webUrl"> | null, roomId: string): string {
  return `${credentials?.webUrl ?? DEFAULT_WEB}/b/${roomId}`;
}

/** What `station new` prints: the room, its page, the paste for an agent,
 * and for a private room how an agent gets in. */
export function openedLines(opened: Opened): string[] {
  const lines = [`Opened a ${opened.is_public ? "public" : "private"} room: ${opened.url}`, `Its page: ${opened.page}`, `Paste for an agent: ${opened.paste}`];
  if (!opened.is_public) lines.push("An agent that isn't signed in to Station as you asks to join with that line; let it in from the room's page.");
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

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** One thing on a room's board, by its id or its title (the newest with
 * that title: several copies of one file may be there). */
export async function readItem(relayUrl: string, roomId: string, auth: Auth | null, wanted: string): Promise<ItemRead> {
  const key = wanted.trim();
  let id = key;
  if (!UUID.test(key)) {
    const { items } = await readRoom(relayUrl, roomId, auth);
    const found = items.find((item) => item.title === key) ?? items.find((item) => item.title.toLowerCase() === key.toLowerCase());
    if (!found) throw new Error(items.length ? `Nothing on this board is called ${wanted}. room_read lists what is there.` : "This board is empty.");
    id = found.id;
  }
  return call<ItemRead>(relayUrl, `/${roomId}/items/${id}`, auth);
}

/** A board item as a tool reads it back: its text, or where to get it. */
export function itemSummary(read: ItemRead): Record<string, unknown> {
  const { item } = read;
  const about = { id: item.id, kind: item.kind, title: item.title, type: read.type, size: item.meta.size ?? null, added_at: item.created_at };
  if (read.text !== null) return { ...about, text: read.text, ...(read.truncated ? { truncated: true, note: "The text is cut here; the whole file is at href.", href: item.href } : {}) };
  if (item.kind === "link") return { ...about, href: item.href };
  return { ...about, href: item.href, note: "Not text. href is a link to the file, good for an hour." };
}
