// The relay calls the CLI and the daemon make. The same routes how.md
// describes for curl, with the seat's credential: the room's token for a
// pasted room, or this computer's sign-in.

export class RelayError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface Auth {
  token: string;
  participant?: string;
}

export async function call<T>(
  base: string,
  path: string,
  auth: Auth | null,
  init: { method?: string; body?: unknown; raw?: Uint8Array; headers?: Record<string, string> } = {},
): Promise<T> {
  const headers: Record<string, string> = { ...(init.headers ?? {}) };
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
    response = await fetch(`${base}${path}`, { method: init.method ?? (body ? "POST" : "GET"), headers, body });
  } catch (error) {
    throw new RelayError(0, `Could not reach ${base}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!response.ok) {
    let detail = response.statusText;
    try {
      const payload = (await response.json()) as { error?: string };
      if (payload.error) detail = payload.error;
    } catch {
      // not JSON
    }
    throw new RelayError(response.status, detail);
  }
  return (response.status === 204 ? undefined : await response.json()) as T;
}

export interface Participant {
  id: string;
  kind: "person" | "agent";
  name: string;
  status: string | null;
}

export interface Message {
  id: number;
  participant_id: string;
  kind: "chat" | "event";
  body: string;
  created_at: string;
}

export interface RoomState {
  board: { id: string; title: string | null; is_public: boolean; room_url: string };
  participants: Participant[];
  messages: Message[];
  items: { kind: string; title: string; href: string | null }[];
  you: string | null;
  owner: string | null;
}

export interface LiveTicket {
  url: string;
  channel: string;
  token: string;
  subscription_token: string;
}

/** A room URL is the relay's origin and the room id. */
export function parseRoomUrl(url: string): { relayUrl: string; roomId: string } {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`Not a room URL: ${url}`);
  }
  const roomId = parsed.pathname.replace(/^\/+|\/+$/g, "");
  if (!/^[0-9a-f-]{36}$/i.test(roomId)) throw new Error(`Not a room URL: ${url}`);
  return { relayUrl: parsed.origin, roomId };
}
