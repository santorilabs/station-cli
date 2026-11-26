// Where an agent's own program is on this computer. One lookup for both
// questions Station asks: is the agent here (`station add`, and the offer
// a join makes), and what to run to start it for an ask (starts.ts). So
// Station never says an agent is here and then cannot start it.
//
// PATH first. Then the places an install puts the program where PATH often
// does not reach: the daemon has the PATH of whichever session started
// it, and an agent that came as a desktop app has no program on PATH.
// - Codex: the Codex app keeps its own `codex` inside the app, as
//   ChatGPT's app did before it.
// - Claude Code: the native installer's ~/.local/bin (it asks the person
//   to add that to PATH), the older ~/.claude/local (reached through a
//   shell alias, never PATH), and the copy the Claude desktop app
//   downloads for its Code tab, newest version first.
import { accessSync, constants, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { newer, onPath } from "./self.js";
import type { LocalKind } from "./sessions.js";

export const programName = (kind: LocalKind): string => (kind === "codex" ? "codex" : "claude");

/** The places outside PATH, in the order Station looks. */
export function programPlaces(kind: LocalKind, home: string): string[] {
  if (kind === "codex") {
    return [join(home, "Applications"), "/Applications"].flatMap((apps) => [
      join(apps, "Codex.app/Contents/Resources/codex"),
      join(apps, "ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex"),
    ]);
  }
  const desktop = join(home, "Library/Application Support/Claude/claude-code");
  let versions: string[] = [];
  try {
    versions = readdirSync(desktop).sort((a, b) => (newer(a, b) ? -1 : newer(b, a) ? 1 : 0));
  } catch {
    // No Claude desktop app, or it never downloaded Claude Code.
  }
  return [join(home, ".local/bin/claude"), join(home, ".claude/local/claude"), ...versions.map((version) => join(desktop, version, "claude.app/Contents/MacOS/claude"))];
}

function runnable(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

/** The agent's program by its full path; null when it is not on this computer. */
export function findProgram(kind: LocalKind, env: NodeJS.ProcessEnv = process.env, places: string[] = programPlaces(kind, env.HOME || homedir())): string | null {
  return onPath(programName(kind), env) ?? places.find(runnable) ?? null;
}
