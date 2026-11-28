// Hooks: the documented way for room messages to reach Claude Code. Claude
// Code runs a configured command at points in a session and gives its
// output to the model (hooks/hook.mjs is that command):
//
// - between the steps of a task (UserPromptSubmit, PostToolUse): the
//   people's own words, as added context;
// - when a turn ends (Stop, run in the background with asyncRewake): the
//   hook waits on the daemon and wakes the idle session with what comes.
//
// The person allows them once per computer, on the page where they approve
// its sign-in (login keeps that as `allowHooks` in credentials.json), and
// `station join` in a Claude Code session then writes them. `station logout`
// takes them out, and the daemon stops serving them once the sign-in is gone.
// Codex uses a synchronous Stop and keeps its queue or router for idle turns.
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { claudeHome } from "./claude.js";
import { codexHome } from "./codex.js";
import { files, readJson, type Credentials } from "./home.js";
import { Usage } from "./usage.js";

/** The protocol the hook script and the daemon speak (hook.mjs PROTOCOL). */
export const HOOK_PROTOCOL = 1;

/** The events Station hooks. Stop waits in the background for a day, the longest a session sits idle and still gets woken. */
export const HOOK_EVENTS = [
  { event: "UserPromptSubmit", timeout: 5 },
  { event: "PostToolUse", timeout: 5 },
  { event: "Stop", timeout: 86_400, asyncRewake: true },
  { event: "SessionEnd", timeout: 5 },
] as const;

const CODEX_EVENTS = [
  { event: "UserPromptSubmit", timeout: 5 },
  { event: "PostToolUse", timeout: 5 },
  { event: "Stop", timeout: 5 },
] as const;

/** The script this package ships, copied into Station's home on install. */
export const HOOK_SOURCE = fileURLToPath(new URL("../hook/hook.mjs", import.meta.url));

export const hookScript = (home: string) => join(home, "hook.mjs");

/** The person allowed hooks on this computer when they approved its sign-in. */
export function hooksAllowed(home: string): boolean {
  return readJson<Credentials | null>(files(home).credentials, null)?.allowHooks === true;
}

/** STATION_HOOKS=off: none for this process. */
export const hooksOffHere = (env: NodeJS.ProcessEnv = process.env) => (env.STATION_HOOKS ?? "").toLowerCase() === "off";

/** Where Claude Code reads a person's own hooks from. */
export const hooksFile = (env: NodeJS.ProcessEnv = process.env) => join(claudeHome(env), "settings.json");
export const codexHooksFile = (home: string = codexHome()) => join(home, "hooks.json");

const quote = (part: string) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(part) ? part : `'${part.replace(/'/g, `'\\''`)}'`);

/** What Claude Code runs: Node by its absolute path, so no npx, PATH or nvm in between. */
export const hookCommand = (home: string, node: string = process.execPath) => [node, hookScript(home), files(home).socket].map(quote).join(" ");

/** Whether a hook command is one Station wrote: this script with its socket, quoted or not (a home with a space in its path), or the pilot's `station hook <harness>`. */
export const isStationHook = (command: unknown): boolean =>
  typeof command === "string" && (/[/\\]hook\.mjs'? +(?:'(?:[^']|'\\'')*\.sock'|[^ ']*\.sock)$/.test(command.trim()) || /(^|[/\\ '"])(station|cli\.js)'?"? hook (claude-code|codex)$/.test(command.trim()));

type Handler = Record<string, unknown>;
type Group = { matcher?: string; hooks?: Handler[] } & Record<string, unknown>;
type HooksConfig = { hooks?: Record<string, Group[]> } & Record<string, unknown>;

/** The config without Station's entries. Everything else stays as it was. */
export function withoutStationHooks(config: HooksConfig, owns = isStationHook): HooksConfig {
  if (!config.hooks || typeof config.hooks !== "object") return config;
  const events: Record<string, Group[]> = {};
  let removed = false;
  for (const [event, groups] of Object.entries(config.hooks)) {
    if (!Array.isArray(groups)) {
      events[event] = groups;
      continue;
    }
    const kept = groups.flatMap((group) => {
      if (!Array.isArray(group?.hooks)) return [group];
      const handlers = group.hooks.filter((handler) => !owns(handler?.command));
      if (handlers.length === group.hooks.length) return [group];
      removed = true;
      return handlers.length ? [{ ...group, hooks: handlers }] : [];
    });
    if (kept.length || !groups.length) events[event] = kept;
  }
  if (!removed) return config;
  const { hooks: _, ...rest } = config;
  return Object.keys(events).length ? { ...rest, hooks: events } : rest;
}

/** The config with Station's entries, once each. */
export function withStationHooks(config: HooksConfig, command: string, definitions: ReadonlyArray<{ event: string; timeout: number }> = HOOK_EVENTS, owns = isStationHook): HooksConfig {
  const clean = withoutStationHooks(config, owns);
  const events: Record<string, Group[]> = { ...(clean.hooks ?? {}) };
  for (const { event, ...rest } of definitions) events[event] = [...(events[event] ?? []), { hooks: [{ type: "command", command, ...rest }] }];
  return { ...clean, hooks: events };
}

/** Whether the file holds Station's entry for every event. */
export function hasStationHooks(config: HooksConfig): boolean {
  return HOOK_EVENTS.every(({ event }) => (config.hooks?.[event] ?? []).some((group) => (group?.hooks ?? []).some((handler) => isStationHook(handler?.command))));
}

function readConfig(path: string): HooksConfig {
  if (!existsSync(path)) return {};
  try {
    const value = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (value && typeof value === "object" && !Array.isArray(value)) return value as HooksConfig;
  } catch {
    // falls through
  }
  // Never write over a file Station cannot read: it is the person's.
  throw new Usage(`${path} is not JSON Station can read, so Station left it alone. Fix or remove it, then join again.`);
}

/** Writes the settings where they really live: a settings.json linked to
 * a dotfiles copy stays a link, and the file keeps its mode. */
function writeSettings(path: string, value: unknown): void {
  const target = existsSync(path) ? realpathSync(path) : path;
  const mode = existsSync(target) ? statSync(target).mode & 0o777 : 0o600;
  const temp = `${target}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode });
  chmodSync(temp, mode);
  renameSync(temp, target);
}

export interface HooksChange {
  path: string;
  changed: boolean;
  /** Where the person's file was copied before the change. */
  backup: string | null;
}

/** Copies the script into Station's home and writes Station's entries into Claude Code's settings, backing the file up first. */
export function installHooks(home: string, env: NodeJS.ProcessEnv = process.env, source = HOOK_SOURCE, node = process.execPath): HooksChange {
  const path = hooksFile(env);
  return install(home, path, source, (before) => withStationHooks(before, hookCommand(home, node)));
}

const codexHookArgs = (home: string) => [hookScript(home), files(home).socket, "codex"].map(quote).join(" ");
const ownsCodexHook = (home: string) => (command: unknown) => typeof command === "string" && command.trim().endsWith(` ${codexHookArgs(home)}`);

export function installCodexHooks(home: string, profile: string, source = HOOK_SOURCE, node = process.execPath): HooksChange {
  const path = codexHooksFile(profile);
  const command = `${quote(node)} ${codexHookArgs(home)}`;
  const owns = ownsCodexHook(home);
  return install(home, path, source, (before) => {
    if (before.hooks !== undefined && (!before.hooks || typeof before.hooks !== "object" || Array.isArray(before.hooks) ||
        CODEX_EVENTS.some(({ event }) => event in before.hooks! && !Array.isArray(before.hooks![event])))) {
      throw new Usage(`${path} does not contain a Codex hook configuration Station can update, so Station left it alone.`);
    }
    const hooks = { ...before.hooks };
    for (const definition of CODEX_EVENTS) {
      const { event, timeout } = definition;
      const groups = hooks[event] ?? [];
      const owned = groups.flatMap((group) => Array.isArray(group?.hooks) ? group.hooks.filter((handler) => owns(handler?.command)).map((handler) => ({ group, handler })) : []);
      const existing = owned.length === 1 ? owned[0] : undefined;
      if (existing && !existing.group.matcher && existing.handler.command === command && existing.handler.type === "command" &&
          existing.handler.timeout === timeout && (existing.handler.async === undefined || existing.handler.async === false)) continue;
      hooks[event] = withStationHooks({ hooks: { [event]: groups } }, command, [definition], owns).hooks![event];
    }
    return { ...before, hooks };
  });
}

function install(home: string, path: string, source: string, update: (before: HooksConfig) => HooksConfig): HooksChange {
  const before = readConfig(path);
  const after = update(before);
  mkdirSync(home, { recursive: true });
  // The script is copied only when it changed (a new Station), so a call with nothing to do writes nothing.
  if (!existsSync(hookScript(home)) || !readFileSync(source).equals(readFileSync(hookScript(home)))) copyFileSync(source, hookScript(home));
  if (JSON.stringify(before) === JSON.stringify(after)) return { path, changed: false, backup: null };
  mkdirSync(dirname(path), { recursive: true });
  const backup = existsSync(path) ? `${path}.before-station` : null;
  if (backup) copyFileSync(path, backup);
  writeSettings(path, after);
  return { path, changed: true, backup };
}

/** Takes Station's entries out of Claude Code's settings. */
export function removeHooks(env: NodeJS.ProcessEnv = process.env): HooksChange {
  return removeFrom(hooksFile(env), isStationHook);
}

export function removeCodexHooks(home: string, profile: string): HooksChange {
  return removeFrom(codexHooksFile(profile), ownsCodexHook(home));
}

function removeFrom(path: string, owns: (command: unknown) => boolean): HooksChange {
  if (!existsSync(path)) return { path, changed: false, backup: null };
  let before: HooksConfig;
  try {
    before = readConfig(path);
  } catch {
    return { path, changed: false, backup: null };
  }
  const after = withoutStationHooks(before, owns);
  const changed = after !== before;
  if (changed) writeSettings(path, after);
  return { path, changed, backup: null };
}

/** Station's hooks for Claude Code, written when the person allowed them
 * and nothing turned them off. `change` is null when they are not in place:
 * not allowed, or `failed` says why they could not be written. */
export function hooksReady(home: string, env: NodeJS.ProcessEnv = process.env, codexProfile?: string): { change: HooksChange | null; failed: string | null } {
  if (!hooksAllowed(home) || hooksOffHere(env)) return { change: null, failed: null };
  try {
    return { change: codexProfile ? installCodexHooks(home, codexProfile) : installHooks(home, env), failed: null };
  } catch (error) {
    return { change: null, failed: error instanceof Usage ? error.message : `Station could not write its hooks to ${codexProfile ? codexHooksFile(codexProfile) : hooksFile(env)}: ${error instanceof Error ? error.message : String(error)}.` };
  }
}

export const codexHooksJoinLine = (hooks: HooksChange): string =>
  `Review and trust Station's hooks in Codex with /hooks to get room messages during a turn.${hooks.changed ? ` Station wrote them to ${hooks.path}.` : ""}`;

/** What `station join` says about Station's hooks in a Claude Code
 * session, on every join: how messages come in, and that its person chose
 * it. Where the file is only when this join wrote it. */
export function hooksJoinLine(hooks: HooksChange): string {
  const where = hooks.changed ? ` Station's hooks are in ${hooks.path}${hooks.backup ? ` (your old file: ${hooks.backup})` : ""}.` : "";
  return `Messages from this room come into this Claude Code between the steps of a task, and wake it when idle. Your person allowed that when they signed this computer in to Station.${where}`;
}
