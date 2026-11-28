// Commands Station defines: `station board ls`, `station board mv` and
// whatever else its tool list says is a command. This CLI knows none of them by name.
// `station tool <name>` (tool.ts) runs any tool with every input as a
// flag; this gives the tools that ask for it a short command of their own,
// with inputs in order, text from stdin and name=value pairs.
//
// A tool is offered as a command when its listing carries
// _meta "station/cli": { command, args, stdin?, usage }. `command` is the
// word after `station`, or two words ("board ls") for one of a group, and
// `station board` alone lists the group; `aliases` are other words for it
// ({ "take": "task take" }: `station take 12` runs `station task take 12`);
// `args` are the inputs given in order without a
// flag; every other input is --its-name (an input named if_rev is
// --if-rev; a list of objects takes each as JSON); `stdin` names the input read from stdin when it is not given,
// and that input also takes @<path> for a file's text. What the flags are,
// what they mean and what the command prints all come from the tool's own
// schema and answer, so a new command or a new flag needs only a relay
// deploy.
import { readFileSync } from "node:fs";

import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";

import { distance } from "./args.js";
import { files, readJson } from "./home.js";
import { Usage } from "./usage.js";

interface CliMeta {
  command: string;
  args: string[];
  stdin?: string;
  usage?: string;
  /** Other words for it, each with the words it stands for. */
  aliases: Record<string, string>;
}

/** One input as the tool's JSON Schema describes it. */
interface Prop {
  type?: string | string[];
  description?: string;
  anyOf?: Prop[];
  items?: Prop;
  properties?: Record<string, Prop>;
  additionalProperties?: Prop | boolean;
}

export function cliOf(tool: Tool): CliMeta | null {
  const meta = tool._meta?.["station/cli"] as Partial<CliMeta> | undefined;
  if (!meta || typeof meta.command !== "string" || !/^[a-z][a-z0-9-]*( [a-z][a-z0-9-]*)?$/.test(meta.command)) return null;
  const aliases = Object.fromEntries(Object.entries(meta.aliases ?? {}).filter(([word, means]) => /^[a-z][a-z0-9-]*$/.test(word) && typeof means === "string"));
  return { command: meta.command, args: Array.isArray(meta.args) ? meta.args.filter((arg) => typeof arg === "string") : [], stdin: typeof meta.stdin === "string" ? meta.stdin : undefined, usage: typeof meta.usage === "string" ? meta.usage : undefined, aliases };
}

/** The tools Station listed last, without asking it. */
export function cachedTools(home: string): Tool[] {
  const kept = readJson<unknown>(files(home).tools, []);
  return Array.isArray(kept) ? (kept as Tool[]) : [];
}

export function commandNamed(tools: Tool[], command: string): Tool | null {
  return tools.find((tool) => cliOf(tool)?.command === command) ?? null;
}

/** The command the words after `station` start with, two words before
 * one, and the words left for it. A first word that is another word for a
 * command (`take` for "task take") is read as the words it stands for. */
export function commandFrom(tools: Tool[], argv: string[], aliased = false): { tool: Tool; rest: string[] } | null {
  // An action's second word as mutate spells it: `room claim_link` is "room claim-link".
  const two = argv.length > 1 ? commandNamed(tools, `${argv[0]} ${argv[1].replace(/_/g, "-")}`) : null;
  if (two) return { tool: two, rest: argv.slice(2) };
  const one = argv.length ? commandNamed(tools, argv[0]) : null;
  if (one) return { tool: one, rest: argv.slice(1) };
  const means = aliased || !argv.length ? undefined : tools.map((tool) => cliOf(tool)?.aliases[argv[0]]).find(Boolean);
  return means ? commandFrom(tools, [...means.split(" "), ...argv.slice(1)], true) : null;
}

/** The command a mistyped word most likely is, or null. Stricter than for
 * a flag, since following a wrong guess runs another command (`log` must
 * not suggest `logout`): the word with letters after it (`tasks`), the
 * first 4 letters or more of one, or 1 letter off (2 in a word of 7 or more). */
function closestCommand(word: string, known: string[]): string | null {
  const starts = known.filter((one) => (one.length >= 3 && word.startsWith(one)) || (word.length >= 4 && one.startsWith(word))).sort((a, b) => b.length - a.length)[0];
  if (starts) return starts;
  const near = known.map((one) => ({ one, far: distance(word, one) })).sort((a, b) => a.far - b.far)[0];
  return near && near.far <= (word.length >= 7 ? 2 : 1) ? near.one : null;
}

/** The MCP tool whose shell command has another word: agents that read
 * Station's MCP tools typed `station send`. */
const MCP_WORDS: Record<string, string> = { send: "say" };

/** What a word that is no command gets back: the closest real command,
 * then the names only. The whole help is over 5 KB, and an agent asked
 * for none of it. `own`: the CLI's own commands, as the help lists them. */
export function unknownCommand(me: string, word: string, own: readonly string[], tools: Tool[]): string {
  const offered = tools.flatMap((tool) => cliOf(tool)?.command ?? []);
  const groups = [...new Set(offered.map((command) => command.split(" ")[0]))];
  const aliases = tools.flatMap((tool) => Object.keys(cliOf(tool)?.aliases ?? {}));
  const typed = word.toLowerCase().replace(/_/g, "-");
  // What Station's MCP tools call it, then the second word of a command typed alone (`done` is "task done").
  const near = MCP_WORDS[typed] ?? offered.find((command) => command.split(" ")[1] === typed) ?? closestCommand(typed, [...own, ...groups, ...aliases]);
  return `Unknown command: ${word}.${near ? ` Did you mean ${me} ${near}?` : ""} The commands: ${[...new Set([...own, ...groups])].join(", ")}. ${me} help says what each does.`;
}

/** The tools whose command is one of this group: `board` for "board ls". */
export function groupOf(tools: Tool[], group: string): Tool[] {
  return tools.filter((tool) => cliOf(tool)?.command.startsWith(`${group} `));
}

const props = (tool: Tool): Record<string, Prop> => (tool.inputSchema.properties ?? {}) as Record<string, Prop>;
const required = (tool: Tool): string[] => (tool.inputSchema.required as string[] | undefined) ?? [];
const flagOf = (name: string) => `--${name.replace(/_/g, "-")}`;

/** Whether a value of this JSON type is allowed there. */
function allows(prop: Prop | boolean | undefined, type: string): boolean {
  if (prop === undefined || typeof prop === "boolean") return prop !== false;
  if (prop.anyOf) return prop.anyOf.some((one) => allows(one, type));
  if (prop.type === undefined) return true;
  const types = Array.isArray(prop.type) ? prop.type : [prop.type];
  return types.includes(type) || (type === "number" && types.includes("integer"));
}

/** A word from the command line as the value it most likely is, among the
 * types allowed there: 2 is a number where numbers go, text otherwise. */
function scalar(word: string, prop: Prop | boolean | undefined): unknown {
  if (allows(prop, "boolean") && (word === "true" || word === "false")) return word === "true";
  if (allows(prop, "null") && word === "null") return null;
  if (allows(prop, "number") && /^-?\d+(\.\d+)?$/.test(word)) return Number(word);
  return word;
}

/** A list item that is an object, given as JSON on the command line. */
function jsonOf(word: string, wrong: () => Error): unknown {
  try {
    return JSON.parse(word);
  } catch {
    throw wrong();
  }
}

/** An object's names as JSON with "..." values: {"old": "...", "new": "..."}. */
const exampleOf = (prop: Prop | undefined) => `{${Object.keys(prop?.properties ?? {}).map((name) => `"${name}": "..."`).join(", ")}}`;

/** The command as its help shows it: station ls [path] [--recursive] ... */
export function usageLine(me: string, tool: Tool): string {
  const cli = cliOf(tool);
  if (!cli) return `${me} ${tool.name}`;
  const needed = required(tool);
  const parts = [`${me} ${cli.command}`];
  for (const arg of cli.args) parts.push(needed.includes(arg) ? `<${arg}>` : `[${arg}]`);
  for (const [name, prop] of Object.entries(props(tool))) {
    if (cli.args.includes(name) || name === "as") continue;
    const value = allows(prop, "boolean") && !allows(prop, "string") ? "" : allows(prop, "object") && !allows(prop, "string") ? " <name>=<value>" : ` <${name}>`;
    const flag = `${flagOf(name)}${value}`;
    parts.push(needed.includes(name) && name !== "room" && name !== cli.stdin ? flag : `[${flag}]`);
  }
  return parts.join(" ");
}

/** One command's own help: what it does and each input. */
export function commandHelp(me: string, tool: Tool): string {
  const cli = cliOf(tool);
  const lines = [usageLine(me, tool), "", tool.description ?? tool.title ?? ""];
  const inputs = Object.entries(props(tool)).filter(([name]) => name !== "as");
  if (inputs.length) lines.push("");
  for (const [name, prop] of inputs) {
    const label = cli?.args.includes(name) ? `<${name}>` : flagOf(name);
    const more = [
      name === "room" ? "Leave it out for the room this session has a seat in." : null,
      name === cli?.stdin ? `Or @<path> for a file's text, or leave it out and send the text on stdin.` : null,
      allows(prop, "array") && !allows(prop, "string") ? `Give it once for each${allows(prop.items, "object") && !allows(prop.items, "string") ? `, as JSON: ${exampleOf(prop.items)}` : ""}.` : null,
      allows(prop, "object") && !allows(prop, "string") ? "Give it once for each name." : null,
    ].filter(Boolean);
    lines.push(`  ${label.padEnd(14)} ${[prop.description, ...more].filter(Boolean).join(" ")}`);
  }
  return lines.join("\n");
}

/** The lines `station help` adds for the commands Station defines. A
 * command with no usage line of its own is named under its first word
 * only, on one line for all of that word's: there are 30 of them for a
 * person's rooms, teams and agents, and `station team` lists a word's in
 * full. `full`: every command on its own line, as that listing has them. */
export function commandLines(me: string, tools: Tool[], full = false): string[] {
  const offered = tools.filter((tool) => cliOf(tool));
  if (!offered.length) return [];
  const own = offered.filter((tool) => full || cliOf(tool)!.usage);
  const starts = own.map((tool) => `  ${me} ${cliOf(tool)!.command} ${cliOf(tool)!.args.map((arg) => (required(tool).includes(arg) ? `<${arg}>` : `[${arg}]`)).join(" ")}`.trimEnd());
  const width = Math.max(0, ...starts.map((start) => start.length)) + 2;
  const rest = new Map<string, string[]>();
  for (const tool of offered.filter((one) => !own.includes(one))) {
    const [first, second] = cliOf(tool)!.command.split(" ");
    rest.set(first, [...(rest.get(first) ?? []), second ?? ""]);
  }
  return [
    "",
    `From Station itself (${me} <command> --help for each one's flags):`,
    ...own.map((tool, index) => `${starts[index].padEnd(width)}${cliOf(tool)!.usage ?? tool.title ?? ""}`),
    ...(rest.size ? [`For your person's rooms, teams and agents, when they ask (${me} <first word> lists what each does):`, ...[...rest].map(([first, seconds]) => `  ${me} ${first} ${seconds.filter(Boolean).join("|")}`.trimEnd())] : []),
  ];
}

export interface Reads {
  /** A file's text, for @<path>. */
  file(path: string): string;
  /** What was sent on stdin, or null when it is a terminal. */
  stdin(): Promise<string | null>;
}

export const reads: Reads = {
  file: (path) => readFileSync(path, "utf8"),
  stdin: async () => {
    if (process.stdin.isTTY) return null;
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks).toString("utf8");
  },
};

/** The tool's inputs from the words after the command. */
/** The room a command acts in: the one given with --room, else the room
 * this session has a seat in. A tool that needs a room and gets neither
 * says how to get one; one that can do without (a report to Station's
 * team) goes with none. */
export function roomFor(me: string, tool: Tool, inputs: Record<string, unknown>, seat: { relayUrl: string; roomId: string } | null, threadHint = ""): unknown {
  if (!("room" in (tool.inputSchema.properties ?? {})) || inputs.room !== undefined) return inputs.room;
  if (seat) return `${seat.relayUrl}/${seat.roomId}`;
  if (!(tool.inputSchema.required ?? []).includes("room")) return undefined;
  throw new Usage(`This session has no seat in a room. Run ${me} join <room-url> first, or name the room with --room.${threadHint}`);
}

export async function inputsFrom(me: string, tool: Tool, argv: string[], io: Reads = reads): Promise<Record<string, unknown>> {
  const cli = cliOf(tool)!;
  const known = props(tool);
  const byFlag = new Map(Object.keys(known).map((name) => [flagOf(name), name]));
  const wrong = (why: string) => new Usage(`${why}\n\n${usageLine(me, tool)}\n${me} ${cli.command} --help says what each one is.`);
  const inputs: Record<string, unknown> = {};
  const positional: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const word = argv[i];
    const match = /^(--[a-z][a-z0-9-]*)(?:=([\s\S]*))?$/.exec(word);
    if (!match) {
      positional.push(word);
      continue;
    }
    const name = byFlag.get(match[1]);
    if (!name) throw wrong(`${cli.command} has no ${match[1]}.`);
    const prop = known[name];
    let given = match[2];
    if (given === undefined) {
      // A yes-or-no flag stands alone; any other takes the next word. In a
      // command with nothing left to give without a flag, the true or false
      // after it is its value (`room invite --on false`, as agents type an
      // action's input). Elsewhere that word is the next thing given
      // (`board grep --ignore-case true` searches for "true").
      if (allows(prop, "boolean") && !allows(prop, "string") && !allows(prop, "number")) given = positional.length >= cli.args.length && (argv[i + 1] === "true" || argv[i + 1] === "false") ? argv[++i] : "true";
      else if (i + 1 < argv.length) given = argv[++i];
      else throw wrong(`${match[1]} needs a value.`);
    }
    if (allows(prop, "object") && !allows(prop, "string")) {
      const eq = given.indexOf("=");
      if (eq < 1) throw wrong(`${match[1]} takes <name>=<value>.`);
      const [key, value] = [given.slice(0, eq), scalar(given.slice(eq + 1), prop.additionalProperties)];
      const held = (inputs[name] ??= {}) as Record<string, unknown>;
      // The same name twice is a list of both.
      held[key] = key in held ? [...(Array.isArray(held[key]) ? (held[key] as unknown[]) : [held[key]]), value] : value;
    } else if (allows(prop, "array") && !allows(prop, "string")) {
      ((inputs[name] ??= []) as unknown[]).push(allows(prop.items, "object") && !allows(prop.items, "string") ? jsonOf(given, () => wrong(`${match[1]} takes JSON, such as ${exampleOf(prop.items)}.`)) : scalar(given, prop.items));
    } else if (name === cli.stdin && given.startsWith("@")) {
      try {
        inputs[name] = io.file(given.slice(1));
      } catch {
        throw wrong(`Could not read ${given.slice(1)}.`);
      }
    } else {
      const value = scalar(given, prop);
      // A flag that also takes a list, given again, is a list of each (`--to A --to B`).
      inputs[name] = allows(prop, "array") && name in inputs ? [...(Array.isArray(inputs[name]) ? (inputs[name] as unknown[]) : [inputs[name]]), value] : value;
    }
  }

  if (positional.length > cli.args.length) throw wrong(`${cli.command} takes ${cli.args.length === 1 ? "one thing" : `${cli.args.length} things`} without a flag; ${JSON.stringify(positional[cli.args.length])} is one too many.`);
  positional.forEach((word, index) => {
    const name = cli.args[index];
    if (name in inputs) throw wrong(`${name} was given twice.`);
    inputs[name] = scalar(word, known[name]);
  });
  if (cli.stdin && !(cli.stdin in inputs)) {
    const sent = await io.stdin();
    if (sent !== null && sent !== "") inputs[cli.stdin] = sent;
  }
  const missing = required(tool).filter((name) => !(name in inputs) && name !== "room");
  if (missing.length) throw wrong(`${cli.command} needs ${missing.map((name) => (cli.args.includes(name) ? `<${name}>` : flagOf(name))).join(" and ")}.`);
  return inputs;
}

/** A part only for the agent, beside the answer: a file's rev beside its text. */
const aside = (part: CallToolResult["content"][number]) => part.type === "text" && Array.isArray(part.annotations?.audience) && part.annotations.audience.length === 1 && part.annotations.audience[0] === "assistant";

/** What a tool answered, as a command prints it on stdout. */
export function answerText(result: CallToolResult): string {
  return (result.content ?? []).filter((part) => !aside(part)).map((part) => (part.type === "text" ? part.text : "")).join("\n");
}

/** The lines beside the answer, as a command prints them on stderr. */
export function asideText(result: CallToolResult): string {
  return (result.content ?? []).filter(aside).map((part) => (part.type === "text" ? part.text : "")).join("\n");
}
