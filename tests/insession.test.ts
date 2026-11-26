// The session a command runs in, for Claude Code with no inbox: Station's
// hooks are its only way in, so finding the session puts them in place.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, expect, it } from "vitest";

import { files } from "../src/home.js";
import { hookCommand, hooksFile, installHooks } from "../src/hooks.js";
import { inSession } from "../src/join.js";

let dir: string;
const saved = process.env.STATION_HOME;
afterEach(() => {
  if (saved === undefined) delete process.env.STATION_HOME;
  else process.env.STATION_HOME = saved;
  rmSync(dir, { recursive: true, force: true });
});

it("rewrites Station's hooks that point at a Node that is gone, for a Claude Code session with no inbox", () => {
  dir = mkdtempSync(join(tmpdir(), "st-insession-"));
  const home = join(dir, "station");
  const claude = join(dir, "claude");
  mkdirSync(join(claude, "sessions"), { recursive: true });
  mkdirSync(home, { recursive: true });
  process.env.STATION_HOME = home;
  writeFileSync(files(home).credentials, JSON.stringify({ relayUrl: "http://relay.local", token: "stc_x", userId: "person", name: "Person", allowHooks: true }));
  // This process's parent is the Claude Code session, with no inbox.
  const procStart = execFileSync("ps", ["-o", "lstart=", "-p", String(process.ppid)], { encoding: "utf8", env: { ...process.env, TZ: "UTC" } }).trim();
  writeFileSync(join(claude, "sessions", `${process.ppid}.json`), JSON.stringify({ pid: process.ppid, sessionId: "claude-session", cwd: dir, procStart }));
  const env = { ...process.env, CLAUDE_CONFIG_DIR: claude };
  // Hooks written by a Node since upgraded away.
  installHooks(home, env, undefined, "/old/node");
  const session = inSession(null, env);
  expect(session).toMatchObject({ harness: "claude-code", id: "claude-session" });
  const settings = readFileSync(hooksFile(env), "utf8");
  expect(settings).toContain(JSON.stringify(hookCommand(home)).slice(1, -1));
  expect(settings).not.toContain("/old/node");
});

it("keys a Claude Code session with no inbox by its own session id, whether or not its person allowed hooks", () => {
  dir = mkdtempSync(join(tmpdir(), "st-insession-"));
  const home = join(dir, "station");
  const claude = join(dir, "claude");
  mkdirSync(join(claude, "sessions"), { recursive: true });
  mkdirSync(home, { recursive: true });
  process.env.STATION_HOME = home;
  const procStart = execFileSync("ps", ["-o", "lstart=", "-p", String(process.ppid)], { encoding: "utf8", env: { ...process.env, TZ: "UTC" } }).trim();
  writeFileSync(join(claude, "sessions", `${process.ppid}.json`), JSON.stringify({ pid: process.ppid, sessionId: "claude-session", cwd: dir, procStart }));
  const env = { ...process.env, CLAUDE_CONFIG_DIR: claude };
  // Before sign-in: no hooks, so it reads with wait, under its own session id.
  expect(inSession(null, env)).toMatchObject({ harness: "shell", id: "claude-session", host: "claude-code" });
  // Signed in with hooks allowed: the same id, so its seat is the same.
  writeFileSync(files(home).credentials, JSON.stringify({ relayUrl: "http://relay.local", token: "stc_x", userId: "person", name: "Person", allowHooks: true }));
  expect(inSession(null, env)).toMatchObject({ harness: "claude-code", id: "claude-session" });
});
