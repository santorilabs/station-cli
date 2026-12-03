import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it } from "vitest";

import { joinBody } from "../src/join.js";
import { files, writeJson } from "../src/home.js";
import { readPending } from "../src/login.js";
import { createStationServer, instructionsFrom, OFFLINE_INSTRUCTIONS, stationTools, thisComputer, type AgentPost, type Computer } from "../src/mcp.js";
import type { Seat } from "../src/seats.js";
import { VERSION } from "../src/self.js";
import type { AgentSession } from "../src/sessions.js";
import { homeWith, ROOM_ID } from "./rooms.test.js";

// `station mcp` knows no tool by name: it lists what Station's /mcp/agent
// lists and passes each call on, as the session's seat in the room the call
// names when it has one. These stand in for Station and for the computer.

const RELAY = "http://relay.local";
const CLI_TOKEN = "Bearer stc_test-token-0123456789abcdef";
type Text = { content: { type: string; text: string }[]; isError?: boolean; _meta?: Record<string, unknown> };

const tool = (name: string, meta?: Record<string, unknown>): Tool => ({ name, description: `Station's ${name}.`, inputSchema: { type: "object" }, ...(meta ? { _meta: meta } : {}) });

/** Station's /mcp/agent: these tools, and every request it was sent. */
function fakeStation(tools: Tool[], answer: (name: string, args: unknown) => Text = (name, args) => ({ content: [{ type: "text", text: JSON.stringify({ name, args }) }] })) {
  const sent: { relayUrl: string; headers: Record<string, string>; method: string; params: Record<string, unknown> }[] = [];
  const post: AgentPost = async (relayUrl, headers, method, params) => {
    sent.push({ relayUrl, headers, method, params });
    if (method === "initialize") return { instructions: "Station's own rules." };
    if (method === "tools/list") return { tools };
    const { name, arguments: args } = params as { name: string; arguments: unknown };
    return answer(name, args);
  };
  return { post, sent, tools };
}

const unreachable: AgentPost = async () => {
  throw new Error("Station did not answer.");
};

const SESSION = { harness: "claude-code", id: "s1", cwd: "/work/login", name: null } as unknown as AgentSession;

function seatIn(room: string, over: Partial<Seat> = {}): Seat {
  return {
    harness: "claude-code",
    sessionId: "s1",
    relayUrl: RELAY,
    roomId: room,
    roomTitle: "Login fix",
    participantId: "p-seat",
    name: "Claude Code · login",
    via: "room",
    roomToken: "sk_seat-key",
    ownerSeat: null,
    after: 7,
    joinedAt: "2026-11-14T00:00:00Z",
    ...over,
  };
}

/** This computer: the calling session, the seats it took, where it read to. */
function fakeComputer(home: string, session: AgentSession | null = SESSION) {
  const taken: string[] = [];
  const names: (string | null)[] = [];
  const reads: number[] = [];
  const dropped: string[] = [];
  const asked: string[] = [];
  const computer: Computer = {
    // A named worker is its own session, which Station does not deliver to.
    session: (worker, thread) => {
      if (worker) return { harness: "shell", id: `worker-${worker}`, cwd: "/work/login", name: worker, why: null };
      // The Codex thread the call came from, as Codex names it.
      if (thread) return { harness: "codex", id: thread, cwd: "/work/login", name: null } as unknown as AgentSession;
      if (!session) throw new Error("Run this inside an agent's session.");
      return session;
    },
    takeSeat: async (_home, session, url, name) => {
      taken.push(url);
      names.push(name);
      const seat = seatIn(ROOM_ID, { after: 3, harness: session.harness, sessionId: session.id, participantId: `p-${session.id}`, roomToken: `sk_${session.id}` });
      const path = join(home, "seats.json");
      let seats: Seat[] = [];
      try {
        seats = JSON.parse(readFileSync(path, "utf8")) as Seat[];
      } catch {
        // None yet.
      }
      writeFileSync(path, JSON.stringify([...seats, seat]));
      return seat;
    },
    read: async (_home, _seat, after) => void reads.push(after),
    drop: async (_home, seat) => void dropped.push(seat.roomId),
    guest: async (_home, relayUrl) => {
      asked.push(relayUrl);
      return "stc_guest-made";
    },
  };
  return { computer, taken, reads, names, dropped, asked };
}

async function clientFor(home: string, post: AgentPost, computer: Computer, instructions: string | null = null): Promise<Client> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createStationServer(home, post, instructions, computer).connect(serverSide);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(clientSide);
  return client;
}

const TOOLS = [tool("room_say"), tool("room_wait", { "station/seat": "take" }), tool("room_read"), tool("rooms_list")];

describe("station mcp", () => {
  it("with no sign-in, gets this computer's identity when Station asks for it and calls again as it", async () => {
    const home = homeWith(null);
    const needs: Text = { content: [{ type: "text", text: "Opening a room with no sign-in needs a newer Station CLI." }], isError: true, _meta: { "station/identity": "guest" } };
    const station = fakeStation([tool("room_new")], () => needs);
    const answered: (string | undefined)[] = [];
    const post: AgentPost = async (relayUrl, headers, method, params) => {
      if (method !== "tools/call") return station.post(relayUrl, headers, method, params);
      answered.push(headers.Authorization);
      return headers.Authorization ? { content: [{ type: "text", text: '{"url":"http://relay.local/r1"}' }] } : needs;
    };
    const { computer, asked } = fakeComputer(home);
    const client = await clientFor(home, post, computer);
    const opened = (await client.callTool({ name: "room_new", arguments: { title: "Notes" } })) as Text;
    expect(opened.isError).toBeFalsy();
    expect(opened.content[0].text).toContain("/r1");
    expect(answered).toEqual([undefined, "Bearer stc_guest-made"]);
    expect(asked).toEqual(["https://rooms.station.site"]);
    await client.close();
  });

  it("sends the identity it already has with a call that is not a seat's, and never asks a signed-in computer for one", async () => {
    const home = homeWith(null);
    writeJson(files(home).guest, { relayUrl: "https://rooms.station.site", token: "stc_guest-kept", userId: "g1" });
    const station = fakeStation([tool("room_new"), tool("room_say")]);
    const { computer, asked } = fakeComputer(home);
    const client = await clientFor(home, station.post, computer);
    await client.callTool({ name: "room_new", arguments: {} });
    expect(station.sent.at(-1)?.headers.Authorization).toBe("Bearer stc_guest-kept");
    await client.close();

    const signedIn = homeWith(RELAY);
    const needs: Text = { content: [{ type: "text", text: "no" }], isError: true, _meta: { "station/identity": "guest" } };
    const other = fakeStation([tool("room_new")], () => needs);
    const second = await clientFor(signedIn, other.post, computer);
    expect(((await second.callTool({ name: "room_new", arguments: {} })) as Text).isError).toBe(true);
    expect(other.sent.filter((one) => one.method === "tools/call")).toHaveLength(1);
    expect(other.sent.at(-1)?.headers.Authorization).toBe(CLI_TOKEN);
    expect(asked).toEqual([]);
    await second.close();
  });

  it("lists and calls tools without waiting for an unopened login link or using the old account", async () => {
    const home = homeWith(RELAY);
    writeJson(files(home).login, { pid: process.pid, verifier: "pending", claims: [{ roomId: ROOM_ID, key: "sk_claim" }] });
    const station = fakeStation(TOOLS);
    const client = await clientFor(home, station.post, fakeComputer(home).computer);
    await client.listTools();
    await client.callTool({ name: "room_read", arguments: { room: ROOM_ID } });
    expect(station.sent.length).toBeGreaterThanOrEqual(2);
    expect(station.sent.every(({ headers }) => !headers.Authorization)).toBe(true);
    expect(readPending(home)?.verifier).toBe("pending");
    await client.close();
  }, 1_000);

  it("uses the held seat for website room URLs, signed in or not", async () => {
    for (const signedIn of [false, true]) {
      const relay = signedIn ? RELAY : "https://rooms.station.site";
      const home = homeWith(signedIn ? RELAY : null);
      writeFileSync(join(home, "seats.json"), JSON.stringify([seatIn(ROOM_ID, { relayUrl: relay })]));
      const station = fakeStation(TOOLS);
      const client = await clientFor(home, station.post, fakeComputer(home).computer);
      const web = signedIn ? "http://web.local" : "https://station.site";
      await client.callTool({ name: "room_read", arguments: { room: `${web}/b/${ROOM_ID}/claim?code=example` } });
      expect(station.sent.at(-1)).toMatchObject({ relayUrl: relay, headers: { Authorization: "Bearer sk_seat-key" } });
      await client.close();
    }
  });

  it.each([`${RELAY}/${ROOM_ID}`, `http://web.local/b/${ROOM_ID}`])("keeps the invite token when taking a seat from %s", async (url) => {
    const home = homeWith(RELAY);
    const station = fakeStation([tool("wait", { "station/seat": "take" })]);
    const { computer, taken } = fakeComputer(home);
    const client = await clientFor(home, station.post, computer);
    await client.listTools();
    await client.callTool({ name: "wait", arguments: { room: `${url}?invite_token=sti_example&other=ignored` } });
    expect(taken).toEqual([`${RELAY}/${ROOM_ID}?invite_token=sti_example`]);
    await client.close();
  });

  it("takes a seat in the room for an action that acts as one, such as taking an ask in a room this chat never joined", async () => {
    const home = homeWith(RELAY);
    const station = fakeStation([tool("mutate", { "station/seat-for": ["task.take"] })]);
    const { computer, taken } = fakeComputer(home);
    const client = await clientFor(home, station.post, computer);
    await client.listTools();
    await client.callTool({ name: "mutate", arguments: { action: "room.name", room: `${RELAY}/${ROOM_ID}`, args: { name: "x" } } });
    expect(taken).toEqual([]);
    await client.callTool({ name: "mutate", arguments: { action: "task.take", room: `${RELAY}/${ROOM_ID}`, args: { message: 7 } } });
    expect(taken).toEqual([`${RELAY}/${ROOM_ID}`]);
    await client.close();
  });

  it("keeps the seat taken by the shell task command for the next task command", async () => {
    const home = homeWith(RELAY);
    const station = fakeStation([tool("task_take", { "station/seat": "take" }), tool("task_done"), tool("task_release")]);
    const { computer, taken } = fakeComputer(home);
    const args = { room: ROOM_ID, message: 7 };
    await stationTools(home, station.post, computer).call("task_take", args);
    await stationTools(home, station.post, computer).call("task_done", args);
    await stationTools(home, station.post, computer).call("task_release", args);
    expect(taken).toEqual([`${RELAY}/${ROOM_ID}`]);
    expect(station.sent.filter((entry) => entry.method === "tools/call").map((entry) => entry.headers["X-Participant"])).toEqual(Array(3).fill(`p-${SESSION.id}`));
  });

  it("uses Codex session headers for all task calls before following the room", async () => {
    const home = homeWith(RELAY);
    const station = fakeStation([tool("task_take"), tool("task_done"), tool("task_release")]);
    const session = { harness: "codex", id: "sandbox-thread", cwd: "/work/login", name: null, codex: { pid: 0 } } as AgentSession;
    const { computer, taken } = fakeComputer(home, session);
    for (const name of ["task_take", "task_done", "task_release"]) {
      await stationTools(home, station.post, computer).call(name, { room: ROOM_ID, message: 7 });
      expect(station.sent.at(-1)?.headers).toMatchObject({ Authorization: CLI_TOKEN, "X-Station-Session": session.id, "X-Station-Agent": "codex" });
      expect(station.sent.at(-1)?.headers).not.toHaveProperty("X-Participant");
    }
    expect(taken).toEqual([]);
  });

  it("lists Station's tools as Station gives them, asking each time, so a new tool needs no new CLI", async () => {
    const home = homeWith(RELAY);
    const station = fakeStation([...TOOLS]);
    const client = await clientFor(home, station.post, fakeComputer(home).computer);
    expect((await client.listTools()).tools.map((one) => one.name)).toEqual(["room_say", "room_wait", "room_read", "rooms_list"]);
    expect(station.sent.at(-1)).toMatchObject({ relayUrl: RELAY, method: "tools/list", headers: { Authorization: CLI_TOKEN } });
    station.tools.push(tool("room_delete"));
    expect((await client.listTools()).tools.map((one) => one.name)).toContain("room_delete");
  });

  it("asks for the five folded tools; the shell commands ask for the tools one by one", async () => {
    const home = homeWith(RELAY);
    const station = fakeStation(TOOLS);
    await (await clientFor(home, station.post, fakeComputer(home).computer)).listTools();
    expect(station.sent.at(-1)!.headers["X-Station-Tools"]).toBe("2");
    await instructionsFrom(home, station.post);
    expect(station.sent.at(-1)!).toMatchObject({ method: "initialize", headers: { "X-Station-Tools": "2" } });
    // station tool, station board ls: each tool with its own flags.
    const shell = stationTools(home, station.post, fakeComputer(home).computer);
    await shell.list();
    expect("X-Station-Tools" in station.sent.at(-1)!.headers).toBe(false);
    await shell.call("room_read", { room: `${RELAY}/${ROOM_ID}` });
    expect("X-Station-Tools" in station.sent.at(-1)!.headers).toBe(false);
    expect(existsSync(join(home, "tools.json"))).toBe(true);
  });

  it("keeps the last list, for a session that starts while Station cannot be reached", async () => {
    const home = homeWith(RELAY);
    const station = fakeStation(TOOLS);
    await (await clientFor(home, station.post, fakeComputer(home).computer)).listTools();
    expect(JSON.parse(readFileSync(join(home, "tools-mcp.json"), "utf8")).map((one: Tool) => one.name)).toEqual(TOOLS.map((one) => one.name));
    // Kept apart from the list the shell commands keep, which is the tools one by one.
    expect(existsSync(join(home, "tools.json"))).toBe(false);
    const offline = await clientFor(home, unreachable, fakeComputer(home).computer);
    expect((await offline.listTools()).tools.map((one) => one.name)).toEqual(TOOLS.map((one) => one.name));
    expect(offline.getInstructions()).toBe(OFFLINE_INSTRUCTIONS);
    // Nothing kept and nothing reached: no tools, and no failure.
    const fresh = homeWith(RELAY);
    expect((await (await clientFor(fresh, unreachable, fakeComputer(fresh).computer)).listTools()).tools).toEqual([]);
  });

  it("gives the agent Station's own instructions, or says Station could not be reached", async () => {
    const home = homeWith(RELAY);
    const station = fakeStation(TOOLS);
    expect(await instructionsFrom(home, station.post)).toBe("Station's own rules.");
    expect(station.sent.at(-1)).toMatchObject({ method: "initialize", headers: { Authorization: CLI_TOKEN } });
    expect(await instructionsFrom(home, unreachable)).toBeNull();
  });

  it("passes a call on as the signed-in person when the session has no seat in that room, arguments and answer unchanged", async () => {
    const home = homeWith(RELAY);
    const station = fakeStation(TOOLS);
    const { computer, taken } = fakeComputer(home);
    const client = await clientFor(home, station.post, computer);
    const result = (await client.callTool({ name: "room_say", arguments: { room: ROOM_ID, text: "hi" } })) as Text;
    // A post carries a client_id of its own, so a retry after a lost answer writes it once.
    expect(JSON.parse(result.content[0].text)).toEqual({ name: "room_say", args: { room: ROOM_ID, text: "hi", client_id: expect.stringMatching(/^[0-9a-f-]{36}$/) } });
    const sent = station.sent.at(-1)!;
    expect(sent).toMatchObject({ relayUrl: RELAY, method: "tools/call", headers: { Authorization: CLI_TOKEN } });
    expect(sent.headers["X-Participant"]).toBeUndefined();
    // room_say is not a tool that takes a seat: Station says what to do.
    expect(taken).toEqual([]);
  });

  it("passes a call on as the session's seat in the room it names, with where the session read to", async () => {
    const home = homeWith(RELAY);
    writeFileSync(join(home, "seats.json"), JSON.stringify([seatIn(ROOM_ID)]));
    const station = fakeStation(TOOLS);
    const client = await clientFor(home, station.post, fakeComputer(home).computer);
    await client.callTool({ name: "room_read", arguments: { room: `${RELAY}/${ROOM_ID}` } });
    expect(station.sent.at(-1)!.headers).toEqual({
      "X-Station-Command": expect.any(String),
      // This CLI gives a worker named with `as` its own seat, so Station offers `as`.
      "X-Station-Workers": "1",
      "X-Station-Session-Headers": "1",
      // And asks for the five folded tools an agent's app gets.
      "X-Station-Tools": "2",
      Authorization: "Bearer sk_seat-key",
      "X-Participant": "p-seat",
      "X-Station-After": "7",
      // Which of the person's agents this session is.
      "X-Station-Agent": "claude-code",
      // Claude Code: the daemon puts messages into the session.
      "X-Station-Delivered": "1",
    });
    // Another room: no seat there, so as the person.
    await client.callTool({ name: "room_read", arguments: { room: "d0000000-0000-0000-0000-000000000009" } });
    expect(station.sent.at(-1)!.headers.Authorization).toBe(CLI_TOKEN);
  });

  it("checks that the daemon holds the seat before saying messages are delivered, and says so when it cannot", async () => {
    const home = homeWith(RELAY);
    writeFileSync(join(home, "seats.json"), JSON.stringify([seatIn(ROOM_ID)]));
    const station = fakeStation(TOOLS);
    const { computer } = fakeComputer(home);
    const checked: string[] = [];
    let down: string | null = null;
    computer.holds = async (_home, _session, seat) => {
      checked.push(seat.roomId);
      return down;
    };
    const client = await clientFor(home, station.post, computer);
    // The daemon runs, or was started again: the call says messages are delivered.
    await client.callTool({ name: "room_wait", arguments: { room: ROOM_ID } });
    expect(checked).toEqual([ROOM_ID]);
    expect(station.sent.at(-1)!.headers["X-Station-Delivered"]).toBe("1");
    // No daemon and none can start: Station is not told messages arrive, and the agent hears why.
    down = "New messages do not arrive in this session: The Station daemon did not start.";
    const answer = await client.callTool({ name: "room_wait", arguments: { room: ROOM_ID } });
    expect(station.sent.at(-1)!.headers["X-Station-Delivered"]).toBeUndefined();
    expect((answer.content as { text: string }[])[0].text).toBe(down);
  });

  it("saves how far a wait read without starting the daemon, when the daemon could not be started for the seat", async () => {
    const home = homeWith(RELAY);
    writeFileSync(join(home, "seats.json"), JSON.stringify([seatIn(ROOM_ID)]));
    // With no daemon to deliver, Station hands the messages over itself and says how far that went.
    const station = fakeStation(TOOLS, (name) => ({ content: [{ type: "text", text: `${name} done` }], _meta: { "station/after": 12 } }));
    const { computer } = fakeComputer(home);
    const reads: [number, boolean | undefined][] = [];
    computer.read = async (_home, _seat, after, start) => void reads.push([after, start]);
    // Codex's sandbox: the daemon is gone and may not be started from here.
    computer.holds = async () => "New messages do not arrive in this session: Station is not running on this computer, and Codex's sandbox cannot start it.";
    const client = await clientFor(home, station.post, computer);
    await client.callTool({ name: "room_wait", arguments: { room: ROOM_ID } });
    // The place is kept, and keeping it must not start the daemon either.
    expect(reads).toEqual([[12, false]]);
    // The real thing, with no daemon in this home: the place goes into the seats file for the next daemon, and none is started.
    await thisComputer.read(home, seatIn(ROOM_ID), 12, false);
    expect((JSON.parse(readFileSync(join(home, "seats.json"), "utf8")) as Seat[])[0].after).toBe(12);
    expect(existsSync(files(home).socket)).toBe(false);
  });

  it("takes a seat first for a tool Station marks, says so, and moves the seat's place as Station answers", async () => {
    const home = homeWith(RELAY);
    const station = fakeStation(TOOLS, (name) => ({ content: [{ type: "text", text: `${name} done` }], _meta: { "station/after": 12 } }));
    const { computer, taken, reads, names } = fakeComputer(home, { ...SESSION, harness: "shell" } as AgentSession);
    const client = await clientFor(home, station.post, computer);
    await client.listTools();
    const result = (await client.callTool({ name: "room_wait", arguments: { room: ROOM_ID, name: " Devin " } })) as Text;
    // Named as the call says, as station join --name.
    expect(names).toEqual(["Devin"]);
    expect(result.content[0].text).toBe("room_wait done");
    expect(taken).toEqual([`${RELAY}/${ROOM_ID}`]);
    expect(station.sent.at(-1)!.headers).toMatchObject({ Authorization: "Bearer sk_s1", "X-Participant": "p-s1", "X-Station-After": "3", "X-Station-Joined": "1" });
    expect(reads).toEqual([12]);
    // The next call has the seat: no second one.
    await client.callTool({ name: "room_wait", arguments: { room: ROOM_ID } });
    expect(taken).toHaveLength(1);
    expect(station.sent.at(-1)!.headers["X-Station-Joined"]).toBeUndefined();
  });

  it("is the Codex thread a call says it comes from: one Codex serves every thread over one server, which has no CODEX_THREAD_ID", async () => {
    const home = homeWith(RELAY);
    const station = fakeStation(TOOLS);
    // What a plain shell would be, if the call did not say which thread.
    const { computer, taken } = fakeComputer(home, { harness: "shell", id: "shell-x", cwd: "/work/login", name: null, why: null } as AgentSession);
    const client = await clientFor(home, station.post, computer);
    const thread = "01a208e8-e4f7-7e83-a029-3b00bd8b3071";
    // As Codex 0.171.0 sends it (recorded with a probe server, 2026-11-23).
    await client.callTool({ name: "room_wait", arguments: { room: ROOM_ID }, _meta: { progressToken: 1, threadId: thread, sessionId: thread, "x-codex-turn-metadata": { thread_id: thread, turn_trigger: "exec" } } });
    expect(taken).toEqual([`${RELAY}/${ROOM_ID}`]);
    expect(station.sent.at(-1)!.headers).toMatchObject({ "X-Participant": `p-${thread}`, "X-Station-Agent": "codex" });
  });

  it("passes calls from a left seat with its kept credential until a marked tool rejoins it", async () => {
    const home = homeWith(RELAY);
    writeFileSync(join(home, "seats.json"), JSON.stringify([seatIn(ROOM_ID, { left: true })]));
    const refusal = { content: [{ type: "text", text: "This seat left the room. Join again to come back as the same seat." }], isError: true, _meta: { "station/after": 12 } };
    const station = fakeStation(TOOLS, () => refusal);
    const { computer, taken, reads } = fakeComputer(home);
    const client = await clientFor(home, station.post, computer);
    expect(await client.callTool({ name: "room_say", arguments: { room: ROOM_ID, text: "after leave" } })).toMatchObject(refusal);
    expect(station.sent.at(-1)!.headers).toMatchObject({ Authorization: "Bearer sk_seat-key", "X-Participant": "p-seat" });
    expect(station.sent.at(-1)!.headers["X-Station-Delivered"]).toBeUndefined();
    expect(station.sent.at(-1)!.headers["X-Station-Joined"]).toBeUndefined();
    expect(taken).toEqual([]);
    expect(reads).toEqual([]);
    await client.callTool({ name: "room_wait", arguments: { room: ROOM_ID } });
    expect(taken).toEqual([`${RELAY}/${ROOM_ID}`]);
    expect(station.sent.at(-1)!.headers).toMatchObject({ Authorization: "Bearer sk_s1", "X-Participant": "p-s1", "X-Station-Joined": "1" });
  });

  it("lets go of the seat when Station says it left the room, as station leave does", async () => {
    const home = homeWith(RELAY);
    writeFileSync(join(home, "seats.json"), JSON.stringify([seatIn(ROOM_ID)]));
    const station = fakeStation(TOOLS, (name) => ({ content: [{ type: "text", text: `${name} done` }], ...(name === "mutate" ? { _meta: { "station/seat": "drop" } } : {}) }));
    const { computer, dropped } = fakeComputer(home);
    const client = await clientFor(home, station.post, computer);
    await client.callTool({ name: "room_read", arguments: { room: ROOM_ID } });
    expect(dropped).toEqual([]);
    await client.callTool({ name: "mutate", arguments: { action: "room.leave", room: ROOM_ID } });
    expect(dropped).toEqual([ROOM_ID]);
    // As the person, nothing is let go: there was no seat.
    await client.callTool({ name: "mutate", arguments: { action: "room.leave", room: "d0000000-0000-0000-0000-000000000009" } });
    expect(dropped).toEqual([ROOM_ID]);
  });

  it("gives each worker named with `as` its own seat, which waits: several agents in one Claude Code session (subagents)", async () => {
    const home = homeWith(RELAY);
    writeFileSync(join(home, "seats.json"), JSON.stringify([seatIn(ROOM_ID)]));
    const station = fakeStation(TOOLS);
    const { computer, taken } = fakeComputer(home);
    const client = await clientFor(home, station.post, computer);
    await client.listTools();
    // The session's own seat: delivered by the daemon.
    await client.callTool({ name: "room_say", arguments: { room: ROOM_ID, text: "from the lead" } });
    expect(station.sent.at(-1)!.headers).toMatchObject({ "X-Participant": "p-seat", "X-Station-Delivered": "1" });
    // A worker with no seat yet: room_say goes as nobody's seat, not the lead's.
    await client.callTool({ name: "room_say", arguments: { room: ROOM_ID, text: "from B", as: "B" } });
    expect(station.sent.at(-1)!.headers["X-Participant"]).toBeUndefined();
    // room_wait takes B a seat of its own, and B's calls go as it, with nothing delivered for it.
    await client.callTool({ name: "room_wait", arguments: { room: ROOM_ID, as: "B" } });
    expect(taken).toEqual([`${RELAY}/${ROOM_ID}`]);
    await client.callTool({ name: "room_wait", arguments: { room: ROOM_ID, as: "B" } });
    const sent = station.sent.at(-1)!;
    expect(sent.headers).toMatchObject({ Authorization: "Bearer sk_worker-B", "X-Participant": "p-worker-B" });
    expect(sent.headers["X-Station-Delivered"]).toBeUndefined();
    // The arguments reach Station as they were given.
    expect(sent.params).toEqual({ name: "room_wait", arguments: { room: ROOM_ID, as: "B" } });
  });

  it("says why when a tool needs a seat and this is not a session that can hold one", async () => {
    const home = homeWith(RELAY);
    const station = fakeStation(TOOLS);
    const client = await clientFor(home, station.post, fakeComputer(home, null).computer);
    const result = (await client.callTool({ name: "room_wait", arguments: { room: ROOM_ID } })) as Text;
    expect(result).toMatchObject({ isError: true, content: [{ text: "Run this inside an agent's session." }] });
    expect(station.sent.filter((one) => one.method === "tools/call")).toEqual([]);
  });

  it("sends no sign-in from a signed-out computer, and says so when Station cannot be reached", async () => {
    const home = homeWith(null);
    const station = fakeStation(TOOLS);
    const client = await clientFor(home, station.post, fakeComputer(home).computer);
    await client.callTool({ name: "room_say", arguments: { room: ROOM_ID, text: "hi" } });
    expect(station.sent.at(-1)!.headers.Authorization).toBeUndefined();
    const offline = await clientFor(home, unreachable, fakeComputer(home).computer);
    expect((await offline.callTool({ name: "rooms_list", arguments: {} })) as Text).toMatchObject({ isError: true, content: [{ text: "Station did not answer." }] });
  });

  it("joins as station-mcp, so the room can tell its seats from the commands' seats", () => {
    expect(joinBody("Claude Code", SESSION, "station-mcp").client).toBe(`station-mcp/${VERSION}`);
    expect(joinBody("Claude Code", SESSION).client).toBe(`station-cli/${VERSION}`);
  });
});
