// `station tool`: run one of Station's tools from a shell.
//
// The tools are Station's own, listed by the relay (mcp.ts). This command
// knows none of them: it reads a tool's inputs from Station's listing and
// takes each as a flag, so a new tool, or a new input on one, works here
// with a relay deploy and no new CLI.
//
//   station tool                         the tools Station offers
//   station tool room_status --help      one tool's flags
//   station tool room_status --status working --doing "writing the copy"
//
// The call goes out as `station mcp` sends it: as the session's seat in
// the room, else as the signed-in person. A tool that takes a room gets
// this session's room when --room is left out.
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";

import { files } from "./home.js";
import { inSession } from "./join.js";
import { stationTools, type StationTools } from "./mcp.js";
import { loadSeats, seatFor, type Seat } from "./seats.js";
import { Usage } from "./usage.js";

interface Input {
  type?: string | string[];
  description?: string;
  enum?: unknown[];
}

const inputsOf = (tool: Tool): Record<string, Input> => (tool.inputSchema.properties ?? {}) as Record<string, Input>;
const requiredOf = (tool: Tool): string[] => (tool.inputSchema.required ?? []) as string[];
/** An input as a flag: `is_public` is `--is-public`. */
const flagOf = (input: string): string => `--${input.replace(/_/g, "-")}`;
const typeOf = (input: Input): string => (Array.isArray(input.type) ? (input.type.find((one) => one !== "null") ?? "string") : (input.type ?? "string"));

/** `--name value`, `--name=value`, or a bare `--name` (true). Unlike the
 * commands' own flags, a name may hold digits and underscores, and a value
 * may start with a dash when it is given with `=`. */
export function toolFlags(args: string[]): { given: Map<string, string | true>; rest: string[] } {
  const given = new Map<string, string | true>();
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const match = /^--([A-Za-z0-9_-]+)(?:=([\s\S]*))?$/.exec(args[i]);
    if (!match) rest.push(args[i]);
    else if (match[2] !== undefined) given.set(match[1], match[2]);
    else if (i + 1 < args.length && !args[i + 1].startsWith("--")) given.set(match[1], args[++i]);
    else given.set(match[1], true);
  }
  return { given, rest };
}

/** A flag's text as the tool's input wants it. */
function valueFor(flag: string, input: Input, raw: string | true): unknown {
  const type = typeOf(input);
  if (type === "boolean") {
    if (raw === true || raw === "true") return true;
    if (raw === "false") return false;
    throw new Usage(`${flag} is true or false.`);
  }
  if (raw === true) throw new Usage(`${flag} needs a value.`);
  if (type === "number" || type === "integer") {
    const number = Number(raw);
    if (raw.trim() === "" || Number.isNaN(number)) throw new Usage(`${flag} is a number.${input.description ? ` ${oneLine(input.description)}` : ""}`);
    return number;
  }
  if (type === "array" || type === "object") {
    try {
      return JSON.parse(raw);
    } catch {
      throw new Usage(`${flag} is JSON, such as ${type === "array" ? '\'["a","b"]\'' : "'{\"key\":\"value\"}'"}.`);
    }
  }
  return raw;
}

function oneLine(text: string | undefined, max = 200): string {
  const line = (text ?? "").replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** One tool's flags, as its help. */
export function toolHelp(me: string, tool: Tool): string[] {
  const required = requiredOf(tool);
  const lines = [`${me} tool ${tool.name}${Object.keys(inputsOf(tool)).length ? " [flags]" : ""}`, "", (tool.description ?? "").trim(), ""];
  for (const [name, input] of Object.entries(inputsOf(tool))) {
    const choices = input.enum?.length ? ` One of: ${input.enum.join(", ")}.` : "";
    const need = name === "room" ? " (this session's room when left out)" : required.includes(name) ? " (required)" : "";
    lines.push(`  ${flagOf(name)} <${typeOf(input)}>${need}`, `      ${oneLine(input.description)}${choices}`);
  }
  return lines;
}

export interface ToolRun {
  home: string;
  /** Everything after `station tool`, as typed. */
  args: string[];
  out: (line: string) => void;
  me: string;
  tools?: StationTools;
  /** This session's seat, when it has one; tests give their own. */
  seat?: () => Seat | null;
  /** Whether this computer is signed in to Station. Not signed in, a tool that is not listed may be one that comes with sign-in. */
  signedIn?: boolean;
}

function sessionSeat(home: string): Seat | null {
  try {
    return seatFor(loadSeats(files(home).seats), inSession().id) ?? null;
  } catch {
    // Not an agent's session: the call goes as the person.
    return null;
  }
}

function textOf(result: CallToolResult): string {
  return (result.content ?? []).map((part) => (part.type === "text" ? part.text : "")).join("\n");
}

/** The 5 tools `station mcp` gives an agent's app. A shell has commands instead. */
const MCP_TOOLS = ["wait", "send", "get", "list", "mutate"];

/** Old tool names, still run as the new ones (the relay's OLD_TOOLS in mcp.ts). */
const OLD_TOOLS: Record<string, string> = { ask_take: "task_take", ask_release: "task_release", ask_done: "task_done" };

/** Runs `station tool ...`: 0 when the tool answered, 1 when it refused. */
export async function toolCommand({ home, args, out, me, tools = stationTools(home), seat = () => sessionSeat(home), signedIn = true }: ToolRun): Promise<number> {
  const { given, rest } = toolFlags(args);
  const [name, ...extra] = rest;
  const mine = seat();
  const listed = await tools.list(mine?.relayUrl);
  if (!listed.length) throw new Error("Station did not answer, and this computer has no list of its tools yet. Try again in a moment.");

  if (!name) {
    out(`Station's tools. For one tool's flags: ${me} tool <name> --help`);
    out("");
    for (const tool of listed) out(`  ${tool.name.padEnd(18)} ${oneLine(tool.title ?? tool.description, 90)}`);
    return 0;
  }
  // Names from before a taken message was called a task, as older wake prompts give them.
  const tool = listed.find((one) => one.name === (OLD_TOOLS[name] ?? name));
  if (!tool) {
    const why = MCP_TOOLS.includes(name)
      ? ` ${name} is one of the 5 tools an agent's app gets over MCP. In a shell: ${me} say, ${me} read, ${me} rooms, and each of mutate's actions is a command by its 2 words, such as ${me} task take.`
      : signedIn ? "" : ` This computer is not signed in to Station, and the tools for your person's rooms, invites and teams come with sign-in: ${me} signup --email <their email>.`;
    throw new Usage(`Station has no tool called ${name}.${why} It has: ${listed.map((one) => one.name).join(", ")}.`);
  }
  if (given.has("help")) {
    for (const line of toolHelp(me, tool)) out(line);
    return 0;
  }
  if (extra.length) throw new Usage(`${me} tool takes each input as a flag, such as --text "hello". Not understood: ${extra.join(" ")}\n\n${toolHelp(me, tool).join("\n")}`);

  const inputs = inputsOf(tool);
  const byFlag = new Map(Object.keys(inputs).flatMap((input) => [[input, input] as const, [input.replace(/_/g, "-"), input] as const]));
  const call: Record<string, unknown> = {};
  for (const [flag, raw] of given) {
    const input = byFlag.get(flag);
    if (!input) throw new Usage(`${tool.name} has no --${flag}.\n\n${toolHelp(me, tool).join("\n")}`);
    call[input] = valueFor(`--${flag}`, inputs[input], raw);
  }
  // The room this session sits in, when the tool takes one and none was given.
  if ("room" in inputs && call.room === undefined && mine) call.room = `${mine.relayUrl}/${mine.roomId}`;
  const missing = requiredOf(tool).filter((input) => call[input] === undefined);
  if (missing.length) throw new Usage(`${tool.name} needs ${missing.map(flagOf).join(", ")}.\n\n${toolHelp(me, tool).join("\n")}`);

  const result = await tools.call(tool.name, call);
  const text = textOf(result);
  if (result.isError) throw new Error(text || `Station refused ${tool.name}.`);
  out(text);
  return 0;
}
