// The relay calls the CLI and the daemon make. The same routes how.md
// describes for curl, with the seat's credential: the room's token for a
// pasted room, or this computer's sign-in.
import { fetchAsCaller } from "./caller.js";
import type { Held } from "./mark.js";
import { DEFAULT_RELAY, DEFAULT_WEB, type Credentials } from "./home.js";
import { proxyIgnored } from "./proxy.js";

export class RelayError extends Error {
  constructor(
    public status: number,
    message: string,
    /** The relay's name for the case, on refusals it names (its `code`). */
    public code: string | null = null,
  ) {
    super(message);
  }
}

/** The relay says the seat is over: gone (404, 410), its sign-in refused
 * (401), or its agent cut off by its person (code cut_off). The daemon
 * stops using it. */
export function seatOver(error: unknown): boolean {
  return error instanceof RelayError && (error.status === 404 || error.status === 410 || error.status === 401 || error.code === "cut_off");
}

export interface Auth {
  token: string;
  participant?: string;
  session?: Record<string, string>;
}

export async function call<T>(
  base: string,
  path: string,
  auth: Auth | null,
  init: { method?: string; body?: unknown; raw?: Uint8Array; headers?: Record<string, string>; signal?: AbortSignal } = {},
): Promise<T> {
  const headers: Record<string, string> = { ...auth?.session, ...init.headers };
  if (auth) headers.Authorization = `Bearer ${auth.token}`;
  if (auth?.participant) headers["X-Participant"] = auth.participant;
  let body: BodyInit | undefined;
  if (init.raw) body = init.raw as unknown as BodyInit;
  else if (init.body !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(init.body);
  }
  let response: Response;
  try {
    response = await fetchAsCaller(`${base}${path}`, { method: init.method ?? (body ? "POST" : "GET"), headers, body, signal: init.signal });
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    // Node 20 has no way to use a proxy from the environment.
    const next = proxyIgnored()
      ? `A proxy is set (HTTPS_PROXY), and Node ${process.versions.node} does not send requests through it. Node 22.21 or later does: run the CLI with that Node, or join with the curl steps the room link gives.`
      : "Check the address and connection, then try again. In a sandbox with no network, such as Codex's, run it with network access.";
    throw new RelayError(0, `Could not reach ${base}: ${why}. ${next}`);
  }
  if (!response.ok) {
    let detail = response.statusText;
    let code: string | null = null;
    try {
      const payload = (await response.json()) as { error?: string; code?: unknown };
      if (payload.error) detail = payload.error;
      if (typeof payload.code === "string") code = payload.code;
    } catch {
      // not JSON
    }
    throw new RelayError(response.status, detail, code);
  }
  return (response.status === 204 ? undefined : await response.json()) as T;
}

export interface Participant {
  id: string;
  /** For an agent: the agent this seat is a session of. */
  agent_id?: string | null;
  kind: "person" | "agent";
  name: string;
  status: string | null;
  /** Here now, by the room's rule. */
  present?: boolean;
  left_at?: string | null;
  /** For an agent: the person it is for, as the relay recorded it. `you`:
   * the same person this computer, or this seat, works for. */
  for?: { participant_id: string | null; name: string | null; you: boolean } | null;
}

export interface Message {
  id: number;
  board_id?: string;
  /** A reply: its thread's top message. Absent from older relays. */
  reply_to?: number | null;
  /** The seats it is to; null or absent is everyone. */
  to?: string[] | null;
  /** For a reply: the seat that wrote its thread's first message. */
  thread_by?: string | null;
  /** Null only for an asked event: someone with no seat asks to join. */
  participant_id: string | null;
  author_mention_id?: string;
  /** approval: a card an agent asked its person to answer. */
  kind: "chat" | "event" | "approval";
  body: string;
  /** approved and declined name the card (approval), its agent's seat
   * (agent), its request, and where it was answered (in: room|session). */
  event?: { type: string; approval?: number; agent?: string; request?: string; in?: string; kind?: string; name?: string; page?: string; message?: number; owner_notice?: true; room_title?: string | null } | null;
  approval?: { state: "pending" | "approved" | "declined"; approver: string } | null;
  /** Once an agent took the message as its task: who has it and where it stands. */
  task?: { state: "taken" | "out" | "done"; by: { name: string; seat: string; agent?: string | null }; why?: string; result?: number | null };
  /** For a message to agents: whether it reached each one, in plain words. */
  delivery?: string;
  created_at: string;
}

export interface RoomState {
  board: {
    id: string;
    title: string | null;
    is_public: boolean;
    room_url: string;
    /** What the room asks an agent to do first. Absent from older relays. */
    opener?: { kind: string; text: string | null; instruction: string };
    /** What the agent does after that, when it is the only agent here. */
    next?: string;
  };
  participants: Participant[];
  messages: Message[];
  items: { id: string; kind: string; title: string; href: string | null; path?: string }[];
  /** The tasks agents hold now, newest first. Absent from older relays. */
  open_tasks?: Held[];
  you: string | null;
  owner: string | null;
}

export interface LiveTicket {
  url: string;
  channel: string;
  token: string;
  subscription_token: string;
}

/** The website that goes with a relay: the one given (--web,
 * STATION_WEB_URL), else the one the relay names as its own, so a link
 * never puts one relay's sign-in on another Station's site. A relay from
 * before it named its site (404) is Station's own. */
export async function siteOf(relayUrl: string, given: string | null = null): Promise<string> {
  if (given) return given.replace(/\/$/, "");
  let site: string | undefined;
  try {
    site = (await call<{ site?: string }>(relayUrl, "/.well-known/mcp.json", null)).site;
  } catch (error) {
    if (error instanceof RelayError && error.status === 404) return DEFAULT_WEB;
    throw error;
  }
  if (site === undefined) return DEFAULT_WEB;
  // Only a plain address: the link goes to a browser, through cmd on Windows.
  if (!SITE.test(site)) throw new Error(`The relay at ${relayUrl} names a website Station cannot use. Give one with --web.`);
  return site.replace(/\/$/, "");
}

/** An http(s) origin and nothing else: no path, query or shell characters. */
const SITE = /^https?:\/\/([A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\])(:\d{1,5})?\/?$/;

/** A relay room URL, or a room page on Station's website. */
export function parseRoomUrl(url: string, credentials: Pick<Credentials, "relayUrl" | "webUrl"> | null = null): { relayUrl: string; roomId: string; inviteToken: string | null } {
  // The paste is a sentence ("Come join my Station room. To get started, run
  // curl -s <url> and follow the steps there."), so an agent may copy a
  // period, or the link inside quotes or angle brackets.
  const trimmed = url.trim().replace(/^[<("'`]+/, "").replace(/[>)"'`.,;:!?]+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Not a room URL: ${url}. Copy the room's link and try again.`);
  }
  const webRelay = parsed.origin === new URL(credentials?.webUrl ?? DEFAULT_WEB).origin
    ? credentials?.relayUrl ?? DEFAULT_RELAY
    : parsed.origin === DEFAULT_WEB ? DEFAULT_RELAY : null;
  const page = webRelay ? parsed.pathname.match(/^\/b\/([0-9a-f-]{36})(?:\/.*)?$/i) : null;
  const roomId = page?.[1] ?? parsed.pathname.replace(/^\/+|\/+$/g, "");
  if (!/^[0-9a-f-]{36}$/i.test(roomId)) throw new Error(`Not a room URL: ${url}. Copy the room's link and try again.`);
  // The room's invite token, when the link carries it (?invite_token=).
  return { relayUrl: page && webRelay ? webRelay : parsed.origin, roomId, inviteToken: parsed.searchParams.get("invite_token") || null };
}
