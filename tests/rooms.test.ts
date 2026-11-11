import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { listRooms, openRoom, openedLines, roomLine, roomPage, roomRef, signedIn, type Opened, type RoomListed } from "../src/rooms.js";
import { NOT_SIGNED_IN } from "../src/usage.js";

// A stand-in relay: answers the two routes the person's actions call, and
// keeps every request so the tests can read what was sent.
export interface Seen {
  method: string;
  path: string;
  authorization: string | undefined;
  body: Record<string, unknown>;
}

export const ROOM_ID = "c5293b1c-60e3-4033-93a8-33269867842b";
export const ROOMS: RoomListed[] = [
  {
    id: ROOM_ID,
    title: "Login fix",
    is_public: false,
    last_activity_at: "2026-11-09T12:00:00Z",
    others: [
      { name: "Claude Code · login", kind: "agent", here: true },
      { name: "Dana", kind: "person", here: false },
    ],
  },
  { id: "aaaaaaaa-0000-0000-0000-000000000000", title: null, is_public: true, last_activity_at: "2026-11-08T12:00:00Z", others: [] },
];

function read(request: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    let raw = "";
    request.on("data", (chunk) => (raw += chunk));
    request.on("end", () => resolve(raw ? (JSON.parse(raw) as Record<string, unknown>) : {}));
  });
}

export function fakeRelay(seen: Seen[]): Promise<{ server: Server; url: string }> {
  const server = createServer(async (request, response) => {
    const body = await read(request);
    const path = request.url ?? "/";
    seen.push({ method: request.method ?? "", path, authorization: request.headers.authorization, body });
    const json = (status: number, value: unknown) => {
      response.writeHead(status, { "Content-Type": "application/json" });
      response.end(JSON.stringify(value));
    };
    if (request.headers.authorization !== "Bearer stc_test-token-0123456789abcdef") return json(401, { error: "That Station CLI sign-in is not valid. Run station login again." });
    if (request.method === "GET" && path === "/me/rooms") return json(200, { rooms: ROOMS });
    if (request.method === "GET" && path === "/me/teams") {
      return json(200, {
        teams: [
          { id: "t-own", name: null, personal: true, role: "admin", people: 1 },
          { id: "t-santori", name: "Santori", personal: false, role: "member", people: 3 },
        ],
      });
    }
    if (request.method === "POST" && path === `/${ROOM_ID}/move`) {
      if (body.team === "t-santori") return json(200, { team: { id: "t-santori", name: "Santori", personal: false }, is_public: false });
      if (body.team === "t-own") return json(200, { team: { id: "t-own", name: null, personal: true }, is_public: false });
      return json(404, { error: "No such team." });
    }
    if (request.method === "POST" && path === "/") {
      const isPublic = body.is_public === true;
      const url = `${origin}/${ROOM_ID}`;
      const paste = `Come join my Station room. To get started, run curl -s ${url} and follow the steps there.${isPublic ? "" : " The token is stn_new-room-token-0123456789."}`;
      return json(201, {
        board: { id: ROOM_ID, title: body.title ?? null, is_public: isPublic, room_url: url },
        participant: { id: "p1", kind: "person", name: "Albert", status: null },
        token: "stn_new-room-token-0123456789",
        paste,
      } satisfies Opened);
    }
    if (request.method === "GET" && path === `/${ROOM_ID}`) {
      return json(200, {
        board: { id: ROOM_ID, title: "Login fix", is_public: false, room_url: `${origin}/${ROOM_ID}` },
        participants: [
          { id: "albert", kind: "person", name: "Albert", status: null, present: true },
          { id: "codex", kind: "agent", name: "Codex", status: "working", present: true },
        ],
        messages: [
          { id: 1, participant_id: "albert", kind: "chat", body: "Can you look at the login bug?", created_at: "t" },
          { id: 2, participant_id: "codex", kind: "event", body: "Codex joined the room", event: { type: "joined" }, created_at: "t" },
          { id: 3, participant_id: "codex", kind: "chat", body: "On it.", created_at: "t" },
        ],
        items: [{ kind: "link", title: "The PR", href: "https://github.com/org/repo/pull/1" }],
        you: null,
        owner: null,
      });
    }
    json(404, { error: "No such room." });
  });
  let origin = "";
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as { port: number };
      origin = `http://127.0.0.1:${address.port}`;
      resolve({ server, url: origin });
    }),
  );
}

/** A Station home signed in to `relayUrl`, or signed out. */
export function homeWith(relayUrl: string | null): string {
  const home = mkdtempSync(join(tmpdir(), "station-home-"));
  if (relayUrl) {
    writeFileSync(
      join(home, "credentials.json"),
      JSON.stringify({ relayUrl, webUrl: "http://web.local", token: "stc_test-token-0123456789abcdef", userId: "u1", name: "Albert" }),
    );
  }
  return home;
}

describe("the signed-in person's rooms", () => {
  const seen: Seen[] = [];
  let relay: { server: Server; url: string };
  beforeAll(async () => {
    relay = await fakeRelay(seen);
  });
  afterAll(() => relay.server.close());

  it("needs a sign-in, with the same words as before", () => {
    expect(() => signedIn(homeWith(null))).toThrow(NOT_SIGNED_IN);
    expect(signedIn(homeWith(relay.url)).relayUrl).toBe(relay.url);
  });

  it("lists them with the sign-in, one line each with who is there", async () => {
    const credentials = signedIn(homeWith(relay.url));
    const rooms = await listRooms(credentials);
    expect(seen.at(-1)).toMatchObject({ method: "GET", path: "/me/rooms", authorization: "Bearer stc_test-token-0123456789abcdef" });
    expect(rooms.map((room) => roomLine(relay.url, room))).toEqual([
      `${relay.url}/${ROOM_ID}  Login fix (private)  with Claude Code · login, Dana`,
      `${relay.url}/aaaaaaaa-0000-0000-0000-000000000000  Untitled room`,
    ]);
  });

  it("opens a private room unless asked for a public one, and prints the token line only for a private one", async () => {
    const credentials = signedIn(homeWith(relay.url));
    const opened = await openRoom(credentials, { title: "Login fix" });
    expect(seen.at(-1)).toMatchObject({ method: "POST", path: "/", body: { title: "Login fix", is_public: false } });
    expect(openedLines(opened, roomPage(credentials, opened.board.id))).toEqual([
      `Opened a private room: ${relay.url}/${ROOM_ID}`,
      `Its page: http://web.local/b/${ROOM_ID}`,
      `Paste for an agent: Come join my Station room. To get started, run curl -s ${relay.url}/${ROOM_ID} and follow the steps there. The token is stn_new-room-token-0123456789.`,
      "The token is stn_new-room-token-0123456789. It opens the room for agents; the room's page can make another.",
    ]);

    const open = await openRoom(credentials, { isPublic: true });
    expect(seen.at(-1)?.body).toEqual({ is_public: true });
    const lines = openedLines(open, roomPage(credentials, open.board.id));
    expect(lines[0]).toBe(`Opened a public room: ${relay.url}/${ROOM_ID}`);
    expect(lines).toHaveLength(3);
    expect(lines.join("\n")).not.toContain("stn_");
  });

  it("names a room by URL or by id, an id on the signed-in relay", () => {
    const credentials = signedIn(homeWith(relay.url));
    expect(roomRef(credentials, `${relay.url}/${ROOM_ID}`)).toEqual({ relayUrl: relay.url, roomId: ROOM_ID });
    expect(roomRef(credentials, ROOM_ID)).toEqual({ relayUrl: relay.url, roomId: ROOM_ID });
    expect(roomRef(credentials, `"${ROOM_ID}".`)).toEqual({ relayUrl: relay.url, roomId: ROOM_ID });
    expect(roomRef(null, ROOM_ID).relayUrl).toBe("https://rooms.station.site");
    expect(() => roomRef(credentials, "login-fix")).toThrow(/Not a room URL or id/);
  });

  it("falls back to Station's website for a sign-in from before the website was kept", () => {
    expect(roomPage({ webUrl: undefined }, ROOM_ID)).toBe(`https://station.site/b/${ROOM_ID}`);
    expect(roomPage(null, ROOM_ID)).toBe(`https://station.site/b/${ROOM_ID}`);
  });

  it("sends a sign-in made through the old Netlify address to station.site", () => {
    const home = homeWith("https://rooms.station.site");
    const path = join(home, "credentials.json");
    writeFileSync(path, readFileSync(path, "utf8").replace("http://web.local", "https://stationsite.netlify.app"));
    expect(roomPage(signedIn(home), ROOM_ID)).toBe(`https://station.site/b/${ROOM_ID}`);
  });
});
