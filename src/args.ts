import { Usage } from "./usage.js";

/** `--name value`, `--name=value`, or a bare `--name` (followed by another
 * flag or nothing), which reads as "true". Everything else is positional.
 * `flag` is a name's last value, `all` every one (`--to A --to B`).
 * With `command`, one in COMMAND_FLAGS: a flag it does not have is refused
 * (Usage), and reading one it does not list throws. `shown`: the command's
 * name as the help has it, when that is not `command` (own.ts). */
export function flags(args: string[], command?: string, me = "station", shown = command): { rest: string[]; flag: (name: Flag) => string | undefined; all: (name: Flag) => string[] } {
  const known: readonly string[] | undefined = command === undefined ? undefined : (COMMAND_FLAGS as Record<string, readonly string[]>)[command];
  if (known) {
    const wrong = unknownFlag(me, command!, args, shown);
    if (wrong) throw new Usage(wrong);
  }
  const rest: string[] = [];
  const named = new Map<string, string[]>();
  const set = (name: string, value: string) => named.set(name, [...(named.get(name) ?? []), value]);
  for (let i = 0; i < args.length; i++) {
    const match = /^--([a-z-]+)(?:=(.*))?$/.exec(args[i]);
    if (!match) rest.push(args[i]);
    else if (match[2] !== undefined) set(match[1], match[2]);
    else if (i + 1 < args.length && !args[i + 1].startsWith("--")) set(match[1], args[++i]);
    else set(match[1], "true");
  }
  const values = (name: Flag) => {
    if (known && name !== "help" && !known.includes(name)) throw new Error(`${me} ${shown} reads --${name}, which COMMAND_FLAGS does not list for it.`);
    return named.get(name) ?? [];
  };
  return { rest, flag: (name) => values(name).at(-1), all: values };
}

/** The flags of each of the CLI's own commands, --help aside: the one
 * list. flags() refuses any other on the command line, and throws when the
 * command's code reads one not listed here. A command not here checks its
 * own: `tool` and the commands Station defines (tool.ts, commands.ts), and
 * the ones Station starts itself (daemon, mcp, login-helper). */
export const COMMAND_FLAGS = {
  login: ["relay", "web", "signup", "code", "remote", "agent", "no-browser", "wait"],
  signup: ["relay", "web", "email"],
  logout: [],
  whoami: [],
  rooms: ["json"],
  webhook: ["agent", "url", "header-name", "sign", "signature-header", "on", "debounce", "wakes-per-day", "room"],
  webhooks: ["agent", "url", "header-name", "sign", "signature-header", "on", "debounce", "wakes-per-day"],
  new: ["title", "public", "team", "relay"],
  add: ["no", "org", "key-env", "max-acu"],
  watch: ["agent", "seconds"],
  join: ["name", "invite", "guest"],
  wait: ["room", "seconds"],
  read: ["room", "after"],
  say: ["reply", "to", "room"],
  // Each of an action's inputs is also a flag by its name, as mutate has it and as a CLI before 0.9.11 takes it.
  name: ["room", "name"],
  "board cp": ["room", "if-rev"],
  // From before `station board cp`: installed CLIs and older instructions still say them. No help or page does.
  cp: ["room", "name", "if-rev"],
  file: ["room", "name", "if-rev"],
  ask: ["room", "for", "command", "answered", "request", "decision", "card"],
  admit: ["room", "no", "approve", "request"],
  claim: ["room"],
  status: ["room", "doing", "status"],
  trace: ["room"],
  leave: ["room"],
  seats: [],
  doctor: [],
  poke: [],
} as const satisfies Record<string, readonly string[]>;

/** A flag some command has: reading any other is a type error. */
export type Flag = (typeof COMMAND_FLAGS)[keyof typeof COMMAND_FLAGS][number] | "help";


/** How many letters to add, drop or change to get from one word to the other. */
export function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length];
}

function lettersInOrder(short: string, long: string): boolean {
  let at = 0;
  for (const letter of short) {
    at = long.indexOf(letter, at) + 1;
    if (at === 0) return false;
  }
  return true;
}

/** The closest of `known` to a mistyped flag: one that starts the other
 * (--reply for --reply-to), else one with its letters in order, else one
 * a few letters away. */
export function closestFlag(name: string, known: readonly string[]): string | null {
  const prefix = known.filter((one) => name.startsWith(one) || one.startsWith(name)).sort((a, b) => b.length - a.length)[0];
  if (prefix) return prefix;
  // Its letters in order: --secs for --seconds.
  const spelled = known.find((one) => lettersInOrder(name, one));
  if (spelled) return spelled;
  const near = known.map((one) => ({ one, far: distance(name, one) })).sort((a, b) => a.far - b.far)[0];
  return near && near.far <= Math.max(2, Math.floor(name.length / 3)) ? near.one : null;
}

/** The error for the first flag `command` does not have, or null. A word
 * like --reply_to counts too, though flags() reads it as text: said is
 * better than posted. */
/** Said to `station say --take`: the command for what the agent meant, by
 * whether it was replying to a message (take that one) or not (start its
 * own). An agent that had both `say --take` and `task take` in front of it
 * ran `say --reply 2515 --take`, and the reply became a task of its own. */
function sayTake(me: string, args: string[]): string {
  const at = args.findIndex((word) => word === "--reply" || word.startsWith("--reply="));
  const reply = at < 0 ? null : args[at].includes("=") ? args[at].slice(args[at].indexOf("=") + 1) : args[at + 1];
  const start = `To start work nobody asked for: ${me} task start "<what, and which files>".`;
  const take = /^\d+$/.test(reply ?? "") ? `To take the task in message ${reply}: ${me} task take ${reply}. ` : `To take the task in a message: ${me} task take <its number>. `;
  return `--take is not a flag of ${me} say. ${take}${start} Nothing was done.`;
}

/** The commands that put a file from this computer on the board. */
const PUTS_A_FILE = ["board cp", "cp", "file"];

/** Said to `station file notes.md --content "..."`: these commands copy a
 * file, and text that is in no file goes up with board write. Agents told
 * only `station file <path.md>` typed --content with the text 14 times. */
function textNotAFile(me: string, command: string, flag: string, args: string[]): string {
  const name = args.find((word) => !word.startsWith("--") && args[args.indexOf(word) - 1] !== flag);
  return `${flag} is not a flag of ${me} ${command}, which puts up a file from this computer. To put text on the board: ${me} board write ${name ?? "<path>"} --text "<the text>". Nothing was done.`;
}

export function unknownFlag(me: string, command: string, args: string[], shown = command): string | null {
  const known: readonly string[] | undefined = (COMMAND_FLAGS as Record<string, readonly string[]>)[command];
  if (!known) return null;
  for (const word of args) {
    const match = /^--([A-Za-z0-9][A-Za-z0-9_-]*)(?:=|$)/.exec(word);
    if (!match || match[1] === "help" || known.includes(match[1])) continue;
    const flag = `--${match[1]}`;
    // No flag turns saying something into a task action: the task commands are their own family.
    if (command === "say" && match[1] === "take") return sayTake(me, args);
    if (PUTS_A_FILE.includes(command) && ["content", "text"].includes(match[1])) return textNotAFile(me, command, flag, args);
    if (!known.length) return `${flag} is not a flag of ${me} ${shown}, which takes none. Run it again without ${flag}.`;
    const near = closestFlag(match[1].toLowerCase().replace(/_/g, "-"), known);
    if (near) return `${flag} is not a flag of ${me} ${shown}. Did you mean --${near}? Nothing was done.`;
    return `${flag} is not a flag of ${me} ${shown}. Its flags: ${known.map((one) => `--${one}`).join(", ")}. Nothing was done.`;
  }
  return null;
}
