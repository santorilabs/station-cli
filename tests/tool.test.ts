import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it } from "vitest";

import type { StationTools } from "../src/mcp.js";
import type { Seat } from "../src/seats.js";
import { toolCommand, toolFlags, toolHelp } from "../src/tool.js";
import { Usage } from "../src/usage.js";

// `station tool` knows no tool by name: its flags are the inputs Station
// lists for the tool. These stand in for Station's listing and its answer.

const STATUS: Tool = {
  name: "room_status",
  title: "Say you are working, and on what",
  description: "Tell a Station room that this session's seat is working, thinking or here.",
  inputSchema: {
    type: "object",
    properties: {
      room: { type: "string", description: "The room's URL, or its id." },
      status: { type: "string", enum: ["working", "thinking", "here"], description: "working or thinking before something long; here when it is done." },
      doing: { type: "string", description: "What on, in a few words." },
    },
    required: ["room", "status"],
  },
};
const NEW: Tool = {
  name: "room_new",
  description: "Open a room.",
  inputSchema: {
    type: "object",
    properties: {
      title: { type: "string" },
      is_public: { type: "boolean", description: "Anyone with the link can open it." },
      seconds: { type: "integer" },
      after: { type: "integer", description: "A message id from this room." },
      tags: { type: "array" },
    },
  },
};

const TAKE: Tool = {
  name: "task_take",
  description: "Take a task.",
  inputSchema: { type: "object", properties: { room: { type: "string" }, message: { type: "integer" } }, required: ["room", "message"] },
};

const SEAT = { relayUrl: "http://relay.local", roomId: "b0000000-0000-0000-0000-000000000001", sessionId: "s1" } as unknown as Seat;

function station(answer: (name: string, args: Record<string, unknown>) => CallToolResult = (name, args) => ({ content: [{ type: "text", text: JSON.stringify({ name, args }) }] })) {
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  const asked: (string | undefined)[] = [];
  const tools: StationTools = {
    list: async (from) => {
      asked.push(from);
      return [STATUS, NEW, TAKE];
    },
    call: async (name, args) => {
      calls.push({ name, args });
      return answer(name, args);
    },
  };
  return { tools, calls, asked };
}

async function run(args: string[], fake = station(), seat: Seat | null = SEAT) {
  const lines: string[] = [];
  const code = await toolCommand({ home: "/nowhere", args, out: (line) => lines.push(line), me: "station", tools: fake.tools, seat: () => seat });
  return { code, lines, ...fake };
}

describe("station tool", () => {
  it("reads flags with dashes, underscores, = and bare names", () => {
    const { given, rest } = toolFlags(["room_new", "--is-public", "--title=A -- B", "--seconds", "5", "--is_public=false"]);
    expect(rest).toEqual(["room_new"]);
    expect([...given]).toEqual([
      ["is-public", true],
      ["title", "A -- B"],
      ["seconds", "5"],
      ["is_public", "false"],
    ]);
  });

  it("lists Station's tools when no tool is named", async () => {
    const { code, lines, calls } = await run([]);
    expect(code).toBe(0);
    expect(lines.join("\n")).toContain("room_status");
    expect(lines.join("\n")).toContain("Say you are working, and on what");
    expect(lines.join("\n")).toContain("room_new");
    expect(calls).toEqual([]);
  });

  it("shows one tool's flags from Station's listing, and calls nothing", async () => {
    const { code, lines, calls } = await run(["room_status", "--help"]);
    expect(code).toBe(0);
    const help = lines.join("\n");
    expect(help).toContain("station tool room_status [flags]");
    expect(help).toContain("--status <string> (required)");
    expect(help).toContain("One of: working, thinking, here.");
    expect(help).toContain("--room <string>");
    expect(help).toMatch(/this session's room/i);
    expect(help).toContain("--doing <string>");
    expect(calls).toEqual([]);
    expect(toolHelp("station", NEW).join("\n")).toContain("--is-public <boolean>");
  });

  const SEAT_ROOM = `${SEAT.relayUrl}/${SEAT.roomId}`;

  it("passes each flag on as the tool's input, in this session's room, and prints the answer", async () => {
    const { code, lines, calls, asked } = await run(["room_status", "--status", "working", "--doing", "writing the pricing copy"]);
    expect(code).toBe(0);
    expect(calls).toEqual([{ name: "room_status", args: { status: "working", doing: "writing the pricing copy", room: SEAT_ROOM } }]);
    expect(JSON.parse(lines[0])).toMatchObject({ name: "room_status" });
    // The list comes from the relay the seat is on.
    expect(asked).toEqual(["http://relay.local"]);
  });

  it("runs an old ask_take as task_take, as wake prompts from before tasks give it", async () => {
    const { code, calls } = await run(["ask_take", "--message", "12"]);
    expect(code).toBe(0);
    expect(calls).toEqual([{ name: "task_take", args: { message: 12, room: SEAT_ROOM } }]);
  });

  it("keeps a room that was given, and asks for one when the session has no seat", async () => {
    const otherRoom = "http://other.local/b0000000-0000-0000-0000-000000000002";
    const given = await run(["room_status", "--status", "here", "--room", otherRoom]);
    expect(given.calls[0].args.room).toBe(otherRoom);
    await expect(run(["room_status", "--status", "here"], station(), null)).rejects.toThrow(/room_status needs --room\./);
  });

  it("turns a flag into the kind of value the input takes", async () => {
    const { calls } = await run(["room_new", "--title", "Launch", "--is-public", "--seconds=30", "--tags", '["a","b"]']);
    expect(calls[0].args).toEqual({ title: "Launch", is_public: true, seconds: 30, tags: ["a", "b"] });
    expect((await run(["room_new", "--is_public=false"])).calls[0].args).toEqual({ is_public: false });
    await expect(run(["room_new", "--seconds", "soon"])).rejects.toThrow("--seconds is a number.");
    // With what the input is, so text given for an id says what to give.
    const afterErr = await run(["room_new", "--after", "the review"]).then(() => "", (e: Error) => e.message);
    expect(afterErr).toContain("--after is a number");
    expect(afterErr).toContain("A message id from this room.");
    await expect(run(["room_new", "--is-public=maybe"])).rejects.toThrow("--is-public is true or false.");
    await expect(run(["room_new", "--tags", "a,b"])).rejects.toThrow(/--tags is JSON/);
    await expect(run(["room_new", "--title"])).rejects.toThrow("--title needs a value.");
  });

  it("refuses a flag the tool does not have, a missing input and a stray word, with the tool's help", async () => {
    const moodErr = await run(["room_status", "--status", "working", "--mood", "good"]).then(() => "", (e: Error) => e.message);
    expect(moodErr).toContain("room_status");
    expect(moodErr).toContain("--mood");
    expect(moodErr).toContain("--doing <string>");
    await expect(run(["room_status", "--doing", "x"])).rejects.toThrow(/room_status needs --status\./);
    await expect(run(["room_status", "working"])).rejects.toThrow(/Not understood: working/);
    const singErr = await run(["room_sing"]).then(() => "", (e: Error) => e.message);
    expect(singErr).toContain("room_sing");
    for (const name of ["room_status", "room_new", "task_take"]) expect(singErr).toContain(name);
    for (const args of [["room_status", "--mood", "x"], ["room_sing"]]) await expect(run(args)).rejects.toBeInstanceOf(Usage);
  });

  it("fails in Station's own words when the tool refuses", async () => {
    const refusing = station(() => ({ content: [{ type: "text", text: "This session has no seat in that room yet." }], isError: true }));
    await expect(run(["room_status", "--status", "working"], refusing)).rejects.toThrow("This session has no seat in that room yet.");
  });

  it("says so when Station cannot be reached and no list is kept", async () => {
    const none: StationTools = { list: async () => [], call: async () => ({ content: [] }) };
    await expect(toolCommand({ home: "/nowhere", args: [], out: () => undefined, me: "station", tools: none, seat: () => null })).rejects.toThrow(/Station did not answer/);
  });
});
