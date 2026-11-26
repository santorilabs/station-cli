// Names for the commands this CLI runs itself.
//
// The taught name of a command is the short one it shipped with: `station
// status`, `station leave`. Over MCP the same action is one of mutate's
// (`room.status`), so an agent that knows that name may type its 2 words in
// a shell (`station room status`). ACTION_COMMANDS is that table: the
// action's 2 words, and the short command whose code runs them. The 2 words
// run so a guess works. No help and no page shows them.

/** The action's 2 words, and the words of the CLI's own command it runs. */
export const ACTION_COMMANDS: Record<string, string[]> = {
  "room new": ["new"],
  "room status": ["status"],
  "room name": ["name"],
  "room leave": ["leave"],
  "room admit": ["admit"],
  "room claim-link": ["claim"],
  "approval ask": ["ask"],
  "approval answer": ["ask", "--answered"],
};

/** The command line with an action's 2 words read as the CLI's own command:
 * `room status working` is `status working`. */
export function ownCommand(argv: string[]): string[] {
  // The second word as mutate spells it runs too: `room claim_link`.
  const own = argv.length > 1 ? ACTION_COMMANDS[`${argv[0]} ${argv[1].replace(/_/g, "-")}`] : undefined;
  return own ? [...own, ...argv.slice(2)] : argv;
}

/** The commands this CLI has of its own. Any other word is looked up in
 * the commands Station defines (commands.ts). */
export const OWN = ["login", "login-helper", "signup", "logout", "whoami", "rooms", "webhook", "webhooks", "new", "add", "watch", "join", "wait", "read", "say", "name", "cp", "file", "ask", "admit", "claim", "status", "trace", "leave", "seats", "tool", "daemon", "mcp", "doctor", "poke", "help", "--help", "--version", "-v", "version"];

/** The commands the help lists, for an unknown one. */
export const VISIBLE = ["login", "signup", "logout", "whoami", "rooms", "new", "add", "watch", "join", "say", "wait", "read", "name", "status", "tool", "ask", "admit", "claim", "trace", "leave", "seats", "doctor", "mcp", "webhook"];

/** The words that still run and that nothing teaches, each with the name
 * that is taught. An action's 2 words are in ACTION_COMMANDS; `handoff` and
 * `take` are Station's own (its tool list says what each stands for); `cp`
 * and `file` put a file on the board before `board cp` did. */
export const UNTAUGHT: Record<string, string> = {
  ...Object.fromEntries(Object.entries(ACTION_COMMANDS).map(([words, own]) => [words, own.join(" ")])),
  handoff: "recipe handoff",
  take: "task take",
  cp: "board cp",
  file: "board cp",
};
