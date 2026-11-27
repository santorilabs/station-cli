import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it } from "vitest";

import { answerText, asideText, cliOf, commandFrom, commandHelp, commandLines, commandNamed, groupOf, inputsFrom, type Reads, roomFor, unknownCommand, usageLine } from "../src/commands.js";

// The CLI knows no command Station defines by name: a tool's listing says
// it is a command, and its schema says what the flags are. These tools
// stand in for Station's; none of their names is in the CLI.

const tool = (name: string, cli: Record<string, unknown> | null, properties: Record<string, unknown>, required: string[] = []): Tool => ({
  name,
  title: `Station's ${name}`,
  description: `What ${name} does.`,
  inputSchema: { type: "object", properties: { room: { type: "string", description: "The room." }, ...properties }, required: ["room", ...required] },
  ...(cli ? { _meta: { "station/cli": cli } } : {}),
});

const LIST = tool("shelf_list", { command: "shelf", args: ["path"], usage: "what is on the shelf" }, {
  path: { type: "string", description: "The folder." },
  deep: { type: "boolean", description: "Everything under it." },
  where: { type: "array", items: { type: "string" }, description: "Only these." },
  at_most: { type: "integer" },
});
const PUT = tool("shelf_put", { command: "put", args: ["path"], stdin: "text", usage: "put text on the shelf" }, { path: { type: "string" }, text: { type: "string" }, if_rev: { type: "integer" } }, ["path", "text"]);
const MARK = tool(
  "shelf_mark",
  { command: "mark", args: ["path"] },
  {
    path: { type: "string" },
    set: { type: "object", additionalProperties: { anyOf: [{ type: "string" }, { type: "number" }, { type: "boolean" }, { type: "array", items: { type: "string" } }, { type: "null" }] } },
    add: { type: "object", additionalProperties: { anyOf: [{ type: "string" }, { type: "array", items: { type: "string" } }] } },
  },
);
const PLAIN = tool("room_say", null, { text: { type: "string" } });
const TOOLS = [PLAIN, LIST, PUT, MARK];
const PLAIN_NO_ROOM: Tool = { name: "agents_list", inputSchema: { type: "object", properties: {} } };

const io = (stdin: string | null = null, files: Record<string, string> = {}): Reads => ({
  stdin: async () => stdin,
  file: (path) => {
    if (!(path in files)) throw new Error("no such file");
    return files[path];
  },
});
const inputs = (which: Tool, argv: string[], reads = io()) => inputsFrom("station", which, argv, reads);

describe("commands Station defines", () => {
  it("finds a command by the word its tool's listing gives, and only tools that give one", () => {
    expect(commandNamed(TOOLS, "shelf")).toBe(LIST);
    expect(commandNamed(TOOLS, "room_say")).toBeNull();
    expect(commandNamed(TOOLS, "say")).toBeNull();
    expect(cliOf(tool("x", { command: "Not A Word", args: [] }, {}))).toBeNull();
    expect(cliOf(tool("x", { command: "one two three", args: [] }, {}))).toBeNull();
  });

  it("takes a command of two words, the first its group", async () => {
    const SEE = tool("shelf_see", { command: "shelf see", args: ["path"], usage: "look at one thing" }, { path: { type: "string" } }, ["path"]);
    const all = [...TOOLS, SEE];
    expect(commandFrom(all, ["shelf", "see", "a.md"])).toEqual({ tool: SEE, rest: ["a.md"] });
    // One word still wins when the second is not a command of the group.
    expect(commandFrom(all, ["shelf", "notes"])).toEqual({ tool: LIST, rest: ["notes"] });
    expect(commandFrom(all, ["nothing"])).toBeNull();
    expect(groupOf(all, "shelf")).toEqual([SEE]);
    expect(groupOf(all, "put")).toEqual([]);
    expect(usageLine("station", SEE)).toBe("station shelf see <path> [--room <room>]");
    await expect(inputs(SEE, [])).rejects.toThrow(/shelf see needs <path>/);
  });

  it("reads inputs in order, and flags by the schema's types", async () => {
    expect(await inputs(LIST, [])).toEqual({});
    expect(await inputs(LIST, ["notes", "--deep", "--where", "status=under review", "--where=tags", "--at-most", "5"])).toEqual({ path: "notes", deep: true, where: ["status=under review", "tags"], at_most: 5 });
    // A yes-or-no flag does not take the next word; text that looks like a number stays text.
    expect(await inputs(LIST, ["--deep", "2026"])).toEqual({ deep: true, path: "2026" });
    expect(await inputs(LIST, ["--deep", "true"])).toEqual({ deep: true, path: "true" });
    // With nothing left to give without a flag, true or false after it is its value: a recipe's "with on false" is typed `--on false`.
    expect(await inputs(LIST, ["notes", "--deep", "false"])).toEqual({ path: "notes", deep: false });
    expect(await inputs(LIST, ["--deep=false"])).toEqual({ deep: false });
    expect(await inputs(LIST, ["--room", "b0000000-0000-0000-0000-000000000001"])).toEqual({ room: "b0000000-0000-0000-0000-000000000001" });
  });

  it("builds an object from name=value, with the value's type where the schema allows it", async () => {
    expect(await inputs(MARK, ["a.md", "--set", "status=under review", "--set", "priority=2", "--set", "done=false", "--set", "owner=null", "--add", "tags=old", "--add", "tags=draft"])).toEqual({
      path: "a.md",
      set: { status: "under review", priority: 2, done: false, owner: null },
      add: { tags: ["old", "draft"] },
    });
    // Where only text is allowed, 2 is text.
    expect(await inputs(MARK, ["a.md", "--add", "tags=2"])).toEqual({ path: "a.md", add: { tags: "2" } });
    await expect(inputs(MARK, ["a.md", "--set", "status"])).rejects.toThrow(/--set takes <name>=<value>/);
  });

  it("takes each item of a list of objects as JSON", async () => {
    const FIX = tool("shelf_fix", { command: "fix", args: ["path"] }, { path: { type: "string" }, edits: { type: "array", items: { type: "object", properties: { old: { type: "string" }, new: { type: "string" } } } } });
    expect(await inputs(FIX, ["a.md", "--edits", '{"old": "x", "new": "y"}', "--edits", '{"old": "2", "new": "3"}'])).toEqual({ path: "a.md", edits: [{ old: "x", new: "y" }, { old: "2", new: "3" }] });
    await expect(inputs(FIX, ["a.md", "--edits", "x"])).rejects.toThrow('--edits takes JSON, such as {"old": "...", "new": "..."}.');
    expect(commandHelp("station", FIX)).toContain('Give it once for each, as JSON: {"old": "...", "new": "..."}.');
  });

  it("fills in the session's room when the command has a room and none is given, and leaves out one the tool does not need", () => {
    const seat = { relayUrl: "https://rooms.station.site", roomId: "b0000000-0000-0000-0000-000000000001" };
    const asked = "https://rooms.station.site/b0000000-0000-0000-0000-000000000002";
    expect(roomFor("station", PUT, { room: asked }, seat)).toBe(asked);
    expect(roomFor("station", PUT, {}, seat)).toBe("https://rooms.station.site/b0000000-0000-0000-0000-000000000001");
    expect(() => roomFor("station", PUT, {}, null)).toThrow("This session has no seat in a room. Run station join <room-url> first, or name the room with --room.");
    // A room the tool can do without (a report to Station's team): with no seat, there is none.
    const REPORT = { ...tool("report", { command: "report", args: [] }, { title: { type: "string" } }, ["title"]), inputSchema: { type: "object" as const, properties: { room: { type: "string" }, title: { type: "string" } }, required: ["title"] } };
    expect(roomFor("station", REPORT, {}, null)).toBeUndefined();
    expect(roomFor("station", REPORT, {}, seat)).toBe("https://rooms.station.site/b0000000-0000-0000-0000-000000000001");
    expect(roomFor("station", PLAIN_NO_ROOM, {}, null)).toBeUndefined();
  });

  it("takes the text from a flag, a file or stdin", async () => {
    expect(await inputs(PUT, ["a.md", "--text", "hello"])).toEqual({ path: "a.md", text: "hello" });
    expect(await inputs(PUT, ["a.md", "--text", "@plan.md"], io(null, { "plan.md": "# Plan" }))).toEqual({ path: "a.md", text: "# Plan" });
    expect(await inputs(PUT, ["a.md", "--if-rev", "2"], io("from a pipe\n"))).toEqual({ path: "a.md", if_rev: 2, text: "from a pipe\n" });
    await expect(inputs(PUT, ["a.md", "--text", "@gone.md"])).rejects.toThrow(/Could not read gone.md/);
  });

  it("says what is wrong in the command's own terms", async () => {
    await expect(inputs(PUT, ["a.md"])).rejects.toThrow(/put needs --text\.\n\nstation put <path> \[--room <room>\] \[--text <text>\] \[--if-rev <if_rev>\]/);
    await expect(inputs(PUT, [])).rejects.toThrow(/put needs <path> and --text/);
    await expect(inputs(LIST, ["a", "b"])).rejects.toThrow(/"b" is one too many/);
    await expect(inputs(LIST, ["--sideways"])).rejects.toThrow(/shelf has no --sideways/);
    await expect(inputs(LIST, ["--where"])).rejects.toThrow(/--where needs a value/);
    await expect(inputs(LIST, ["a", "--path", "b"])).rejects.toThrow(/path was given twice/);
  });

  it("writes the help from the listing", () => {
    expect(usageLine("station", LIST)).toBe("station shelf [path] [--room <room>] [--deep] [--where <where>] [--at-most <at_most>]");
    expect(usageLine("station", MARK)).toBe("station mark [path] [--room <room>] [--set <name>=<value>] [--add <name>=<value>]");
    expect(commandLines("station", TOOLS)).toEqual([
      "",
      "From Station itself (station <command> --help for each one's flags):",
      "  station shelf [path]  what is on the shelf",
      "  station put <path>    put text on the shelf",
      // No usage line of its own: named under its first word, on 1 line.
      "For your person's rooms, teams and agents, when they ask (station <first word> lists what each does):",
      "  station mark",
    ]);
    // A word's own listing has every command on its line.
    expect(commandLines("station", TOOLS, true)).toContain("  station mark [path]   Station's shelf_mark");
    expect(commandLines("station", [PLAIN])).toEqual([]);
    const help = commandHelp("station", PUT);
    expect(help).toContain("What shelf_put does.");
    expect(help).toMatch(/--room\s+The room\. Leave it out for the room this session has a seat in\./);
    expect(help).toMatch(/--text\s+Or @<path> for a file's text/);
    expect(commandHelp("station", LIST)).toMatch(/--where\s+Only these\. Give it once for each\./);
  });

  it("prints a tool's answer as it came", () => {
    expect(answerText({ content: [{ type: "text", text: "a.md  3 B" }, { type: "text", text: "b.md  5 B" }] })).toBe("a.md  3 B\nb.md  5 B");
  });

  it("keeps a line meant only for the agent, such as a file's rev, out of what a file read prints", () => {
    const read = { content: [{ type: "text" as const, text: "a.md at rev 3.", annotations: { audience: ["assistant" as const] } }, { type: "text" as const, text: "# A\n" }] };
    expect(answerText(read)).toBe("# A\n");
    expect(asideText(read)).toBe("a.md at rev 3.");
  });

  // The task tools and the recipes as Station lists them (apps/relay/src/mcp.ts),
  // and what real agents typed with only a shell: Grok Build ran
  // `station task done 1684 --report "..."` and `station handoff`, Codex `station take`.
  const number = { type: "integer", description: "The task's message id in this room." };
  const TAKE = tool("task_take", { command: "task take", args: ["message"], aliases: { take: "task take" }, usage: "take a message as your task" }, { message: number }, ["message"]);
  const DONE = tool("task_done", { command: "task done", args: ["message"], usage: "mark your task done" }, { message: number, result: { type: "integer", description: "A different reply of yours." } }, ["message"]);
  const RELEASE = tool("task_release", { command: "task release", args: ["message"], usage: "give up a task you took" }, { message: number }, ["message"]);
  const RECIPE: Tool = { ...tool("recipe", { command: "recipe", args: ["name"], aliases: { handoff: "recipe handoff" }, usage: "print a recipe's steps" }, { name: { type: "string" } }), inputSchema: { type: "object", properties: { name: { type: "string" } } } };
  const STATION = [...TOOLS, TAKE, DONE, RELEASE, RECIPE];
  const OWN = ["join", "say", "wait", "read", "status", "leave"];
  const typed = async (argv: string[]) => {
    const found = commandFrom(STATION, argv);
    return found ? { tool: found.tool.name, inputs: await inputs(found.tool, found.rest) } : null;
  };

  it("station task take, done and release each run their tool on the message named", async () => {
    expect(await typed(["task", "take", "12"])).toEqual({ tool: "task_take", inputs: { message: 12 } });
    expect(await typed(["task", "done", "12"])).toEqual({ tool: "task_done", inputs: { message: 12 } });
    expect(await typed(["task", "done", "12", "--result", "15"])).toEqual({ tool: "task_done", inputs: { message: 12, result: 15 } });
    expect(await typed(["task", "release", "12", "--room", "r1"])).toEqual({ tool: "task_release", inputs: { message: 12, room: "r1" } });
    await expect(typed(["task", "take"])).rejects.toThrow("task take needs <message>.");
    expect(groupOf(STATION, "task").map((one) => cliOf(one)!.command)).toEqual(["task take", "task done", "task release"]);
  });

  it("refuses a flag a task command does not have, and shows the ones it has", async () => {
    await expect(typed(["task", "done", "1684", "--report", "Joined and listening."])).rejects.toThrow("task done has no --report.\n\nstation task done <message> [--room <room>] [--result <result>]\nstation task done --help says what each one is.");
  });

  it("reads another word for a command as the words it stands for: station take 12, station handoff", async () => {
    expect(await typed(["take", "12"])).toEqual({ tool: "task_take", inputs: { message: 12 } });
    expect(await typed(["handoff"])).toEqual({ tool: "recipe", inputs: { name: "handoff" } });
    // Only the first word, and only once: a word that stands for itself finds nothing.
    expect(commandFrom(STATION, ["task", "handoff"])).toBeNull();
    expect(commandFrom([tool("loop", { command: "loop go", args: [], aliases: { again: "again" } }, {})], ["again"])).toBeNull();
    // A listing from before aliases has none.
    expect(cliOf(LIST)!.aliases).toEqual({});
  });

  it("answers an unknown command with the closest real one, then the names", () => {
    const names = "The commands: join, say, wait, read, status, leave, shelf, put, mark, task, recipe. station help says what each does.";
    expect(unknownCommand("station", "tasks", OWN, STATION)).toBe(`Unknown command: tasks. Did you mean station task? ${names}`);
    expect(unknownCommand("station", "done", OWN, STATION)).toBe(`Unknown command: done. Did you mean station task done? ${names}`);
    expect(unknownCommand("station", "recipes", OWN, STATION)).toBe(`Unknown command: recipes. Did you mean station recipe? ${names}`);
    expect(unknownCommand("station", "statu", OWN, STATION)).toBe(`Unknown command: statu. Did you mean station status? ${names}`);
    expect(unknownCommand("station", "task_s", OWN, STATION)).toBe(`Unknown command: task_s. Did you mean station task? ${names}`);
    // A short word names no command it merely starts or resembles: following a wrong guess runs it.
    for (const word of ["s", "st", "lea", "sya", "r", "me"]) expect(unknownCommand("station", word, OWN, STATION), word).toBe(`Unknown command: ${word}. ${names}`);
    // What Station's MCP tools call saying something.
    expect(unknownCommand("station", "send", OWN, STATION)).toBe(`Unknown command: send. Did you mean station say? ${names}`);
    expect(unknownCommand("station", "hand-off", OWN, STATION)).toBe(`Unknown command: hand-off. Did you mean station handoff? ${names}`);
    expect(unknownCommand("station", "xyzzy", OWN, STATION)).toBe(`Unknown command: xyzzy. ${names}`);
    // Station out of reach and no list kept: the CLI's own commands still answer.
    expect(unknownCommand("station", "reed", OWN, [])).toBe("Unknown command: reed. Did you mean station read? The commands: join, say, wait, read, status, leave. station help says what each does.");
  });
});
