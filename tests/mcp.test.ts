import type { Server } from "node:http";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { joinBody } from "../src/join.js";
import { createStationServer, INSTRUCTIONS, roomSummary } from "../src/mcp.js";
import { VERSION } from "../src/self.js";
import type { AgentSession } from "../src/sessions.js";
import { NOT_SIGNED_IN } from "../src/usage.js";
import { fakeRelay, homeWith, ROOM_ID, type Seen } from "./rooms.test.js";

type Text = { content: { type: string; text: string }[]; isError?: boolean };

async function clientFor(home: string): Promise<Client> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createStationServer(home).connect(serverSide);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(clientSide);
  return client;
}

describe("station mcp", () => {
  const seen: Seen[] = [];
  let relay: { server: Server; url: string };
  beforeAll(async () => {
    relay = await fakeRelay(seen);
  });
  afterAll(() => relay.server.close());

  it("offers the room and team tools, described in plain words", async () => {
    const client = await clientFor(homeWith(relay.url));
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toEqual(["rooms_list", "room_new", "room_read", "room_say", "room_item", "room_name", "teams_list", "room_move"]);
    for (const tool of tools) {
      const words = `${tool.description} ${JSON.stringify(tool.inputSchema)}`;
      expect(tool.description).toBeTruthy();
      // Names of our own parts mean nothing to the agent reading this.
      for (const internal of ["relay", "daemon", "Supabase", "Centrifugo", "Render", "Netlify", "participant_id", "owner_id"]) {
        expect(words).not.toContain(internal);
      }
    }
    const name = tools.find((tool) => tool.name === "room_name")!;
    expect(name.description).toContain("When a person has already named the room the name stays");
    expect((name.inputSchema as { required?: string[] }).required).toEqual(["room", "name"]);
    const say = tools.find((tool) => tool.name === "room_say")!;
    expect(say.description).toContain("Takes a seat in the room first when the session has none");
    expect((say.inputSchema as { required?: string[] }).required).toEqual(["room", "text"]);
    expect((say.inputSchema as { properties: Record<string, { description: string }> }).properties.room.description).toContain("as rooms_list gives it");
  });

  it("marks each tool read-only or a write, and keeps how to behave out of the descriptions", async () => {
    const client = await clientFor(homeWith(relay.url));
    const { tools } = await client.listTools();
    const hints = Object.fromEntries(tools.map((tool) => [tool.name, [tool.annotations?.readOnlyHint, tool.annotations?.destructiveHint]]));
    expect(hints).toEqual({
      rooms_list: [true, false],
      room_read: [true, false],
      room_new: [false, false],
      room_say: [false, false],
      room_item: [false, false],
      room_name: [false, true],
      teams_list: [true, false],
      room_move: [false, true],
    });
    for (const tool of tools) {
      expect(tool.title ?? tool.annotations?.title).toBeTruthy();
      for (const behavior of ["say nothing about waiting", "Do it once", "then mention it", "Keep it to"]) expect(tool.description).not.toContain(behavior);
    }
    expect(client.getInstructions()).toBe(INSTRUCTIONS);
    expect(INSTRUCTIONS).toContain("say nothing about waiting");
  });

  it("joins as station-mcp, so the room can tell its seats from the commands' seats", () => {
    const session = { harness: "claude-code", id: "s1", cwd: "/nowhere", name: null } as unknown as AgentSession;
    expect(joinBody("Claude Code", session, "station-mcp").client).toBe(`station-mcp/${VERSION}`);
    expect(joinBody("Claude Code", session).client).toBe(`station-cli/${VERSION}`);
  });

  it("lists the person's rooms through the same call as station rooms", async () => {
    const client = await clientFor(homeWith(relay.url));
    const result = (await client.callTool({ name: "rooms_list", arguments: {} })) as Text;
    expect(result.isError).toBeFalsy();
    const rooms = JSON.parse(result.content[0].text) as { url: string; page: string; title: string | null; others: { name: string }[] }[];
    expect(rooms[0]).toMatchObject({ title: "Login fix", url: `${relay.url}/${ROOM_ID}`, page: `http://web.local/b/${ROOM_ID}` });
    expect(rooms[0].others.map((other) => other.name)).toEqual(["Claude Code · login", "Dana"]);
    expect(seen.at(-1)).toMatchObject({ path: "/me/rooms", authorization: "Bearer stc_test-token-0123456789abcdef" });
  });

  it("opens a room, private unless asked, and hands back the paste and the token", async () => {
    const client = await clientFor(homeWith(relay.url));
    const result = (await client.callTool({ name: "room_new", arguments: { title: "Login fix" } })) as Text;
    expect(JSON.parse(result.content[0].text)).toEqual({
      url: `${relay.url}/${ROOM_ID}`,
      page: `http://web.local/b/${ROOM_ID}`,
      is_public: false,
      paste: `Come join my Station room. To get started, run curl -s ${relay.url}/${ROOM_ID} and follow the steps there. The token is stn_new-room-token-0123456789.`,
      token: "stn_new-room-token-0123456789",
    });
    expect(seen.at(-1)?.body).toEqual({ title: "Login fix", is_public: false });
    const open = (await client.callTool({ name: "room_new", arguments: { public: true } })) as Text;
    expect(JSON.parse(open.content[0].text)).toMatchObject({ is_public: true, token: null });
  });

  it("reads a room as the signed-in person when this session has no seat", async () => {
    const client = await clientFor(homeWith(relay.url));
    const result = (await client.callTool({ name: "room_read", arguments: { room: ROOM_ID } })) as Text;
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(result.content[0].text)).toEqual({
      room: { id: ROOM_ID, title: "Login fix", is_public: false, url: `${relay.url}/${ROOM_ID}` },
      participants: [
        { name: "Albert", kind: "person", status: null, here: true },
        { name: "Codex", kind: "agent", status: "working", here: true },
      ],
      recent_messages: ["Albert: Can you look at the login bug?", "Codex: On it."],
      board: [{ kind: "link", title: "The PR", href: "https://github.com/org/repo/pull/1" }],
    });
    expect(seen.at(-1)).toMatchObject({ path: `/${ROOM_ID}`, authorization: "Bearer stc_test-token-0123456789abcdef" });
  });

  it("lists the person's teams, their own rooms first", async () => {
    const client = await clientFor(homeWith(relay.url));
    const result = (await client.callTool({ name: "teams_list", arguments: {} })) as Text;
    expect(JSON.parse(result.content[0].text)).toEqual([
      { id: "t-own", name: "Your own rooms", personal: true, role: "admin", people: 1 },
      { id: "t-santori", name: "Santori", personal: false, role: "member", people: 3 },
    ]);
  });

  it("moves a room to a team named in any case, or to the person's own rooms", async () => {
    const client = await clientFor(homeWith(relay.url));
    const into = (await client.callTool({ name: "room_move", arguments: { room: ROOM_ID, team: "santori" } })) as Text;
    expect(into.isError).toBeFalsy();
    expect(JSON.parse(into.content[0].text)).toEqual({ room: ROOM_ID, moved_to: "Santori", is_public: false });
    expect(seen.at(-1)).toMatchObject({ method: "POST", path: `/${ROOM_ID}/move`, body: { team: "t-santori" }, authorization: "Bearer stc_test-token-0123456789abcdef" });
    const out = (await client.callTool({ name: "room_move", arguments: { room: ROOM_ID, team: "own" } })) as Text;
    expect(JSON.parse(out.content[0].text)).toMatchObject({ moved_to: "Your own rooms" });
    const nowhere = (await client.callTool({ name: "room_move", arguments: { room: ROOM_ID, team: "Elsewhere" } })) as Text;
    expect(nowhere.isError).toBe(true);
    expect(nowhere.content[0].text).toBe("No team called Elsewhere that you are on. Your choices: own (your own rooms), Santori.");
  });

  it("answers a signed-out computer with the command's own words, as a tool error", async () => {
    const client = await clientFor(homeWith(null));
    const result = (await client.callTool({ name: "rooms_list", arguments: {} })) as Text;
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe(NOT_SIGNED_IN);
    const bad = (await client.callTool({ name: "room_read", arguments: { room: "login-fix" } })) as Text;
    expect(bad.isError).toBe(true);
    expect(bad.content[0].text).toContain("Not a room URL or id");
  });

  it("summarises a room without ids the agent cannot use", () => {
    const summary = roomSummary({
      board: { id: ROOM_ID, title: null, is_public: true, room_url: "u" },
      participants: [{ id: "x", kind: "agent", name: "Codex", status: null }],
      messages: [],
      items: [],
      you: null,
      owner: null,
    });
    expect(summary).toEqual({ room: { id: ROOM_ID, title: null, is_public: true, url: "u" }, participants: [{ name: "Codex", kind: "agent", status: null, here: null }], recent_messages: [], board: [] });
  });
});
