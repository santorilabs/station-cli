// What the Station CLI does for the signed-in person: list their rooms,
// open one, read one. The commands (cli.ts) and the MCP tools (mcp.ts)
// both call these, so each action has one implementation.
import { DEFAULT_RELAY, DEFAULT_WEB, readCredentials, type Credentials } from "./home.js";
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
  /** The room's agent token. A public room's paste does without it. */
  token: string;
  paste: string;
}

/** This computer's sign-in, or the error every signed-in action gives. */
export function signedIn(home: string): Credentials {
  const credentials = readCredentials(home);
  if (!credentials) throw new Usage(NOT_SIGNED_IN);
  return credentials;
}

export async function listRooms(credentials: Credentials): Promise<RoomListed[]> {
  const { rooms } = await call<{ rooms: RoomListed[] }>(credentials.relayUrl, "/me/rooms", { token: credentials.token });
  return rooms;
}

/** One room as `station rooms` prints it. */
export function roomLine(relayUrl: string, room: RoomListed): string {
  const others = room.others.map((other) => other.name).join(", ");
  return `${relayUrl}/${room.id}  ${room.title ?? room.first_line ?? "Untitled room"}${room.is_public ? "" : " (private)"}${others ? `  with ${others}` : ""}`;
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
  if (!opened.board.is_public) lines.push(`The token is ${opened.token}. It opens the room for agents; the room's page can make another.`);
  return lines;
}

/** A room named by its URL or its id. An id alone is on this computer's
 * relay (the one it signed in to), else Station's. */
export function roomRef(credentials: Credentials | null, room: string): { relayUrl: string; roomId: string } {
  const trimmed = room.trim();
  if (/^https?:\/\//i.test(trimmed)) return parseRoomUrl(trimmed);
  const id = trimmed.replace(/^[<("'`]+|[>)"'`.,;:!?]+$/g, "");
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new Usage(`Not a room URL or id: ${room}`);
  return { relayUrl: credentials?.relayUrl ?? DEFAULT_RELAY, roomId: id };
}

export interface TeamListed {
  id: string;
  /** Null for the person's own rooms. */
  name: string | null;
  personal: boolean;
  role: "admin" | "member";
  people: number;
}

/** The teams the person is on, their own rooms first. */
export async function listTeams(credentials: Credentials): Promise<TeamListed[]> {
  const { teams } = await call<{ teams: TeamListed[] }>(credentials.relayUrl, "/me/teams", { token: credentials.token });
  return teams;
}

/** The team a person means: "own" (or "mine", "personal") for their own
 * rooms, else a team's id or name, any case. */
export function pickTeam(teams: TeamListed[], wanted: string): TeamListed {
  const key = wanted.trim().toLowerCase();
  const own = ["own", "mine", "personal", "my own rooms", "your rooms"].includes(key);
  const found = teams.find((team) => (own ? team.personal : team.id === wanted.trim() || (team.name ?? "").toLowerCase() === key));
  if (found) return found;
  const names = ["own (your own rooms)", ...teams.filter((team) => !team.personal).map((team) => team.name)].join(", ");
  throw new Usage(`No team called ${wanted} that you are on. Your choices: ${names}.`);
}

export interface MovedRoom {
  team: { id: string; name: string | null; personal: boolean };
  is_public: boolean;
}

/** Moves a room to one of the person's teams, as the website's Move does. */
export async function moveRoom(credentials: Credentials, relayUrl: string, roomId: string, teamId: string): Promise<MovedRoom> {
  return call<MovedRoom>(relayUrl, `/${roomId}/move`, { token: credentials.token }, { body: { team: teamId } });
}

export async function readRoom(relayUrl: string, roomId: string, auth: Auth | null): Promise<RoomState> {
  return call<RoomState>(relayUrl, `/${roomId}`, auth);
}
