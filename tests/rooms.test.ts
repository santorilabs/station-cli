import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

import type { Credentials } from "../src/home.js";
import { listRooms, openRoom, openedLines, roomLine, roomLines, roomPage, roomRef, signedIn, type Opened, type RoomListed } from "../src/rooms.js";
import { missedAsks, useTool, type Connect } from "../src/station.js";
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
const RELAY = "http://relay.local";
const where = (id: string) => ({ url: `${RELAY}/${id}`, page: `http://web.local/b/${id}` });
/** rooms_list's answer: own rooms, a team's, then one shared. */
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
    ...where(ROOM_ID),
  },
  { id: "aaaaaaaa-0000-0000-0000-000000000000", title: null, is_public: true, last_activity_at: "2026-11-08T12:00:00Z", others: [], ...where("aaaaaaaa-0000-0000-0000-000000000000") },
];
export const TEAM_ID = "cccccccc-0000-0000-0000-000000000000";
export const IN_TEAM: RoomListed[] = [
  { id: TEAM_ID, title: "Launch", is_public: false, last_activity_at: "2026-11-08T10:00:00Z", others: [{ name: "Sam", kind: "person", here: false }], team: "Santori", ...where(TEAM_ID) },
];
/** A room Dana opened and shared with the person. */
export const SHARED_ID = "bbbbbbbb-0000-0000-0000-000000000000";
export const SHARED: RoomListed[] = [
  { id: SHARED_ID, title: "Design review", is_public: false, last_activity_at: "2026-11-07T12:00:00Z", others: [{ name: "Dana", kind: "person", here: false }], shared: true, ...where(SHARED_ID) },
];

const NO_TEAM = "No team called Elsewhere that you are on. Your choices: own (your own rooms), Santori.";

/** A stand-in for Station's MCP server: rooms_list, room_new, room_admit
 * and me_read, with the calls they were given and who made them. */
export function fakeStation(calls: { name: string; args: unknown; token: string }[]): Connect {
  return async (credentials: Credentials) => {
    const server = new McpServer({ name: "station", version: "1" });
    const answer = (name: string, value: (args: Record<string, unknown>) => unknown) => async (args: Record<string, unknown>) => {
      calls.push({ name, args, token: credentials.token });
      const result = value(args);
      if (typeof result === "string") return { content: [{ type: "text" as const, text: result }], isError: true };
      return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
    };
    server.registerTool("agents_list", { inputSchema: {} }, answer("agents_list", () => [{ name: "Grok" }, { name: "Devin cloud", missed: { asks: 2, fix: "Devin cloud missed 2 asks in the last day." } }]));
    server.registerTool("rooms_list", { inputSchema: { team: z.string().optional() } }, answer("rooms_list", () => [...ROOMS, ...IN_TEAM, ...SHARED]));
    server.registerTool(
      "room_new",
      { inputSchema: { title: z.string().optional(), public: z.boolean().optional(), team: z.string().optional() } },
      answer("room_new", (args) =>
        args.team === "Elsewhere"
          ? NO_TEAM
          : ({
              ...where(ROOM_ID),
              is_public: args.public === true,
              paste: `Come join my Station room. To get started, run curl -s ${RELAY}/${ROOM_ID} and follow the steps there.`,
            } satisfies Opened),
      ),
    );
    server.registerTool("room_admit", { inputSchema: { room: z.string(), request: z.string(), approve: z.boolean() } }, answer("room_admit", (args) => ({ room: args.room, name: "Sam", kind: "person", status: args.approve ? "approved" : "denied" })));
    server.registerTool("me_read", {}, answer("me_read", () => ({ name: "Albert" })));
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const client = new Client({ name: "test", version: "1" });
    await client.connect(clientSide);
    return client;
  };
}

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
        items: [
          { id: "e0000000-0000-0000-0000-000000000002", kind: "file", title: "plan.md", href: "https://db.local/sign/plan.md" },
          { id: "e0000000-0000-0000-0000-000000000001", kind: "link", title: "The PR", href: "https://github.com/org/repo/pull/1" },
        ],
        you: null,
        owner: null,
      });
    }
    if (request.method === "GET" && path === `/${ROOM_ID}/items/e0000000-0000-0000-0000-000000000002`) {
      return json(200, {
        item: { id: "e0000000-0000-0000-0000-000000000002", kind: "file", title: "plan.md", href: "https://db.local/sign/plan.md", meta: { size: 9, content_type: "text/markdown" }, created_at: "t" },
        type: "text/markdown",
        text: "# The plan",
        truncated: false,
      });
    }
    if (request.method === "GET" && path.startsWith(`/${ROOM_ID}/items/`)) return json(404, { error: "No such item on this board." });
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

  it("lists them with rooms_list, as the person, one line each with who is there", async () => {
    const calls: { name: string; args: unknown; token: string }[] = [];
    const rooms = await listRooms(signedIn(homeWith(relay.url)), fakeStation(calls));
    expect(calls).toEqual([{ name: "rooms_list", args: {}, token: "stc_test-token-0123456789abcdef" }]);
    expect(rooms).toEqual([...ROOMS, ...IN_TEAM, ...SHARED]);
    const [first, second] = rooms.slice(0, 2).map(roomLine);
    expect(first).toContain(`${RELAY}/${ROOM_ID}`);
    expect(first).toContain("Login fix");
    expect(first).toContain("(private)");
    expect(first).toContain("Claude Code · login, Dana");
    expect(second).toContain(`${RELAY}/aaaaaaaa-0000-0000-0000-000000000000`);
    expect(second).toContain("Untitled room");
    expect(second).not.toContain("(private)");
  });

  it("prints the person's own rooms, then each team's under its name, then the shared ones under the website's heading", () => {
    expect(roomLines([...ROOMS, ...IN_TEAM, ...SHARED])).toEqual([
      roomLine(ROOMS[0]),
      roomLine(ROOMS[1]),
      "",
      "Santori",
      roomLine(IN_TEAM[0]),
      "",
      "Shared with you",
      roomLine(SHARED[0]),
    ]);
  });

  it("prints only the person's own rooms when they have no others, with no heading", () => {
    expect(roomLines(ROOMS)).toEqual(ROOMS.map(roomLine));
  });

  it("prints the other rooms for a person who opened none, and says so", () => {
    expect(roomLines([...IN_TEAM, ...SHARED])).toEqual([
      "No rooms of your own yet.",
      "",
      "Santori",
      roomLine(IN_TEAM[0]),
      "",
      "Shared with you",
      roomLine(SHARED[0]),
    ]);
  });

  it("says there are no rooms when the person has none", () => {
    expect(roomLines([])).toEqual(["No rooms yet."]);
  });

  it("opens a room with room_new, private unless asked for a public one, and says how an agent gets into a private one", async () => {
    const calls: { name: string; args: unknown; token: string }[] = [];
    const credentials = signedIn(homeWith(relay.url));
    const opened = await openRoom(credentials, { title: "Login fix" }, fakeStation(calls));
    expect(calls.at(-1)).toEqual({ name: "room_new", args: { title: "Login fix", public: false }, token: "stc_test-token-0123456789abcdef" });
    const privateLines = openedLines(opened);
    // The room and its page only: no paste line at setup.
    expect(privateLines).toHaveLength(2);
    expect(privateLines.join("\n")).not.toMatch(/Paste for an agent|curl -s/);
    expect(privateLines[0]).toContain(`${RELAY}/${ROOM_ID}`);
    expect(privateLines[0]).toMatch(/private/i);
    expect(privateLines[1]).toContain(`http://web.local/b/${ROOM_ID}`);
    // The page carries its watch code: it is for the person alone.
    expect(privateLines[1]).toMatch(/your person only/);

    const open = await openRoom(credentials, { isPublic: true, team: "Santori" }, fakeStation(calls));
    expect(calls.at(-1)?.args).toEqual({ public: true, team: "Santori" });
    const lines = openedLines(open);
    expect(lines[0]).toBe(`Opened a public room: ${RELAY}/${ROOM_ID}`);
    expect(lines).toHaveLength(2);
    expect(lines.join("\n")).not.toContain("stn_");
  });

  it("tells station doctor which of the person's agents missed asks, as the relay words it", async () => {
    const calls: { name: string; args: unknown; token: string }[] = [];
    expect(await missedAsks(signedIn(homeWith(relay.url)), fakeStation(calls))).toEqual(["Devin cloud missed 2 asks in the last day."]);
    expect(calls.map((call) => call.name)).toEqual(["agents_list"]);
    expect(await missedAsks(null, fakeStation(calls))).toEqual([]);
  });

  it("says a tool's refusal in Station's own words", async () => {
    await expect(openRoom(signedIn(homeWith(relay.url)), { team: "Elsewhere" }, fakeStation([]))).rejects.toThrow(NO_TEAM);
  });

  it("answers a request to join and says who the person is with the same tools", async () => {
    const calls: { name: string; args: unknown; token: string }[] = [];
    const credentials = signedIn(homeWith(relay.url));
    expect(await useTool(credentials, "room_admit", { room: ROOM_ID, request: "r1", approve: false }, fakeStation(calls))).toEqual({ room: ROOM_ID, name: "Sam", kind: "person", status: "denied" });
    expect(await useTool(credentials, "me_read", {}, fakeStation(calls))).toEqual({ name: "Albert" });
    expect(calls.map((call) => call.name)).toEqual(["room_admit", "me_read"]);
  });

  it("names a room by URL or by id, an id on the signed-in relay", () => {
    const credentials = signedIn(homeWith(relay.url));
    expect(roomRef(credentials, `${relay.url}/${ROOM_ID}`)).toEqual({ relayUrl: relay.url, roomId: ROOM_ID });
    expect(roomRef(credentials, ROOM_ID)).toEqual({ relayUrl: relay.url, roomId: ROOM_ID });
    expect(roomRef(credentials, `"${ROOM_ID}".`)).toEqual({ relayUrl: relay.url, roomId: ROOM_ID });
    expect(roomRef(null, ROOM_ID).relayUrl).toBe("https://rooms.station.site");
    expect(roomRef(null, `https://station.site/b/${ROOM_ID}/claim?code=example`)).toEqual({ relayUrl: "https://rooms.station.site", roomId: ROOM_ID });
    expect(roomRef({ ...credentials, webUrl: "http://web.local" }, `http://web.local/b/${ROOM_ID}?invite_token=sti_example`)).toEqual({ relayUrl: relay.url, roomId: ROOM_ID, inviteToken: "sti_example" });
    let message = "";
    try { roomRef(credentials, "login-fix"); } catch (e) { message = (e as Error).message; }
    expect(message).toContain("login-fix");
    expect(message).toMatch(/not a room url or id/i);
    expect(message).toContain("station rooms --json");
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
