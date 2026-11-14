import { readFileSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

import { joinBody } from "../src/join.js";
import { createStationServer, INSTRUCTIONS, remoteFor, roomSummary, type Remote } from "../src/mcp.js";
import { VERSION } from "../src/self.js";
import type { AgentSession } from "../src/sessions.js";
import { NOT_SIGNED_IN } from "../src/usage.js";
import { fakeRelay, homeWith, ROOM_ID, type Seen } from "./rooms.test.js";

type Text = { content: { type: string; text: string }[]; isError?: boolean };

/** A stand-in for Station's own MCP server: a few of its tools, and the
 * calls they were given. `more` adds a tool, as a relay deploy would. */
function fakeStation(calls: { name: string; args: unknown }[]) {
  const make = (extra: string[]) => {
    const server = new McpServer({ name: "station", version: "1" }, { instructions: "Station's own rules." });
    const tool = (name: string, readOnly: boolean) =>
      server.registerTool(name, { title: name, description: `Station's ${name}.`, inputSchema: { room: z.string().optional(), team: z.string().optional(), item: z.string().optional() }, annotations: { readOnlyHint: readOnly } }, async (args) => {
        calls.push({ name, args });
        return { content: [{ type: "text" as const, text: JSON.stringify({ from: "station", name, args }) }] };
      });
    tool("rooms_list", true);
    tool("room_read", true);
    tool("room_move", false);
    for (const name of extra) tool(name, false);
    return server;
  };
  const extra: string[] = [];
  let current: Client | null = null;
  const remote: Remote & { more(name: string): void } = {
    async client() {
      if (current) return current;
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
      // A stateless server answers each request afresh, so a new tool shows at once.
      const station = make(extra);
      await station.connect(serverSide);
      const client = new Client({ name: "station-cli", version: VERSION });
      await client.connect(clientSide);
      current = client;
      return client;
    },
    more(name: string) {
      extra.push(name);
      current = null;
    },
  };
  return remote;
}

const offline: Remote = { client: async () => null };

async function clientFor(home: string, remote: Remote = offline, instructions: string | null = null): Promise<Client> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createStationServer(home, remote, instructions).connect(serverSide);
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

  it("offers its own room tools, described in plain words", async () => {
    const client = await clientFor(homeWith(relay.url));
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toEqual(["room_read", "room_say", "room_item", "room_wait", "room_claim_link", "room_name"]);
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
      room_read: [true, false],
      room_say: [false, false],
      room_item: [false, false],
      room_wait: [false, false],
      room_claim_link: [false, false],
      room_name: [false, true],
    });
    for (const tool of tools) {
      expect(tool.title ?? tool.annotations?.title).toBeTruthy();
      for (const behavior of ["say nothing about waiting", "Do it once", "then mention it", "Keep it to"]) expect(tool.description).not.toContain(behavior);
    }
    expect(client.getInstructions()).toBe(INSTRUCTIONS);
    expect(INSTRUCTIONS).toContain("say nothing about waiting");
  });

  it("lists Station's own tools after its own, asking Station each time, and its own room_read wins", async () => {
    const calls: { name: string; args: unknown }[] = [];
    const station = fakeStation(calls);
    const client = await clientFor(homeWith(relay.url), station, "Station's own rules.");
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(["room_read", "room_say", "room_item", "room_wait", "room_claim_link", "room_name", "rooms_list", "room_move"]);
    expect(client.getInstructions()).toBe(`${INSTRUCTIONS}\nStation's own rules.`);
    // Station grows a tool: the next list has it, with no new CLI.
    station.more("room_delete");
    const tools = (await client.listTools()).tools;
    expect(tools.map((tool) => tool.name)).toContain("room_delete");
    expect(tools.find((tool) => tool.name === "room_move")?.annotations?.readOnlyHint).toBe(false);
  });

  it("passes a call to Station's tool through, arguments and answer unchanged", async () => {
    const calls: { name: string; args: unknown }[] = [];
    const client = await clientFor(homeWith(relay.url), fakeStation(calls));
    const result = (await client.callTool({ name: "room_move", arguments: { room: ROOM_ID, team: "Santori" } })) as Text;
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(result.content[0].text)).toEqual({ from: "station", name: "room_move", args: { room: ROOM_ID, team: "Santori" } });
    expect(calls).toEqual([{ name: "room_move", args: { room: ROOM_ID, team: "Santori" } }]);
  });

  it("reads a room without a seat the way Station reads it for the person", async () => {
    const calls: { name: string; args: unknown }[] = [];
    const client = await clientFor(homeWith(relay.url), fakeStation(calls));
    const result = (await client.callTool({ name: "room_read", arguments: { room: `${relay.url}/${ROOM_ID}` } })) as Text;
    expect(JSON.parse(result.content[0].text)).toMatchObject({ from: "station", name: "room_read", args: { room: ROOM_ID } });
  });

  it("joins as station-mcp, so the room can tell its seats from the commands' seats", () => {
    const session = { harness: "claude-code", id: "s1", cwd: "/nowhere", name: null } as unknown as AgentSession;
    expect(joinBody("Claude Code", session, "station-mcp").client).toBe(`station-mcp/${VERSION}`);
    expect(joinBody("Claude Code", session).client).toBe(`station-cli/${VERSION}`);
  });

  it("reads a room as the signed-in person itself when Station's tools cannot be reached", async () => {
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
      board: [
        { id: "e0000000-0000-0000-0000-000000000002", kind: "file", title: "plan.md", href: "https://db.local/sign/plan.md" },
        { id: "e0000000-0000-0000-0000-000000000001", kind: "link", title: "The PR", href: "https://github.com/org/repo/pull/1" },
      ],
    });
    expect(seen.at(-1)).toMatchObject({ path: `/${ROOM_ID}`, authorization: "Bearer stc_test-token-0123456789abcdef" });
  });

  it("reads one thing on the board, by its title or its id: a .md file's text", async () => {
    const client = await clientFor(homeWith(relay.url));
    for (const item of ["plan.md", "PLAN.md", "e0000000-0000-0000-0000-000000000002"]) {
      const result = (await client.callTool({ name: "room_read", arguments: { room: ROOM_ID, item } })) as Text;
      expect(JSON.parse(result.content[0].text)).toEqual({ id: "e0000000-0000-0000-0000-000000000002", kind: "file", title: "plan.md", type: "text/markdown", size: 9, added_at: "t", text: "# The plan" });
    }
    expect(seen.at(-1)).toMatchObject({ path: `/${ROOM_ID}/items/e0000000-0000-0000-0000-000000000002` });
    const missing = (await client.callTool({ name: "room_read", arguments: { room: ROOM_ID, item: "nothing.md" } })) as Text;
    expect(missing.isError).toBe(true);
    expect(missing.content[0].text).toMatch(/Nothing on this board is called nothing\.md/);
  });

  it("passes an item on to Station's room_read when the session has no seat", async () => {
    const calls: { name: string; args: unknown }[] = [];
    const client = await clientFor(homeWith(relay.url), fakeStation(calls));
    await client.callTool({ name: "room_read", arguments: { room: ROOM_ID, item: "plan.md" } });
    expect(calls.at(-1)).toEqual({ name: "room_read", args: { room: ROOM_ID, item: "plan.md" } });
  });

  it("puts text on the board as a .md file, or a link, and asks for one of the two", async () => {
    const client = await clientFor(homeWith(relay.url));
    for (const args of [{ title: "x" }, { title: "x", text: "words", href: "https://example.com" }]) {
      const result = (await client.callTool({ name: "room_item", arguments: { room: ROOM_ID, ...args } })) as Text;
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toBe("Give text for a .md file, or href for a link: one of the two.");
    }
  });

  it("answers a signed-out computer with the command's own words, as a tool error", async () => {
    const client = await clientFor(homeWith(null));
    const result = (await client.callTool({ name: "rooms_list", arguments: {} })) as Text;
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe(NOT_SIGNED_IN);
    const bad = (await client.callTool({ name: "room_read", arguments: { room: "login-fix" } })) as Text;
    expect(bad.isError).toBe(true);
    expect(bad.content[0].text).toContain("Not a room URL or id");
    const empty = (await client.callTool({ name: "room_say", arguments: { room: ROOM_ID } })) as Text;
    expect(empty.isError).toBe(true);
    expect(empty.content[0].text).toContain("Invalid arguments for room_say");
  });

  it("says so when Station cannot be reached for one of its tools", async () => {
    const client = await clientFor(homeWith(relay.url));
    const result = (await client.callTool({ name: "rooms_list", arguments: {} })) as Text;
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe("Station could not be reached for rooms_list. Try again in a moment.");
  });

  it("asks for Station's tools at the relay it signed in to, with its sign-in", async () => {
    // The stand-in relay has no /mcp: no Station tools, and no failure.
    expect(await remoteFor(homeWith(relay.url)).client()).toBeNull();
    expect(seen.at(-1)).toMatchObject({ method: "POST", path: "/mcp", authorization: "Bearer stc_test-token-0123456789abcdef" });
    expect(await remoteFor(homeWith(null)).client()).toBeNull();
  });

  it("asks with the sign-in as it is now, after station login or logout", async () => {
    const home = homeWith(relay.url);
    const made: { token: string; closed: boolean }[] = [];
    const remote = remoteFor(home, 1000, async (credentials) => {
      const one = { token: credentials.token, closed: false };
      made.push(one);
      return { close: async () => void (one.closed = true) } as unknown as Client;
    });
    const first = await remote.client();
    expect(await remote.client()).toBe(first);
    expect(made).toEqual([{ token: "stc_test-token-0123456789abcdef", closed: false }]);
    // station login as someone else: a new connection, and the old one closed.
    const path = join(home, "credentials.json");
    writeFileSync(path, readFileSync(path, "utf8").replace("stc_test-token-0123456789abcdef", "stc_another-person-0123456789abcdef"));
    expect(await remote.client()).not.toBe(first);
    expect(made.map((one) => [one.token, one.closed])).toEqual([
      ["stc_test-token-0123456789abcdef", true],
      ["stc_another-person-0123456789abcdef", false],
    ]);
    // station logout: nothing to call Station with.
    rmSync(path);
    expect(await remote.client()).toBeNull();
    await Promise.resolve();
    expect(made[1].closed).toBe(true);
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
