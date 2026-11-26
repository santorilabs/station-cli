import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { findProgram, programPlaces } from "../src/programs.js";

let home: string;
let bin: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "station-programs-"));
  bin = mkdtempSync(join(tmpdir(), "station-bin-"));
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  rmSync(bin, { recursive: true, force: true });
});

function program(path: string, mode = 0o755): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "#!/bin/sh\nexit 0\n", { mode });
  return path;
}

describe("finding an agent's program", () => {
  it("looks for Codex in the Codex app, in the person's Applications first, then ChatGPT's", () => {
    expect(programPlaces("codex", "/Users/ada")).toEqual([
      "/Users/ada/Applications/Codex.app/Contents/Resources/codex",
      "/Users/ada/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
      "/Applications/Codex.app/Contents/Resources/codex",
      "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
    ]);
  });

  it("looks for Claude Code where its installers put it, then the Claude app's copies, newest first", () => {
    const desktop = join(home, "Library/Application Support/Claude/claude-code");
    for (const version of ["2.1.9", "2.1.187", "2.0.50"]) mkdirSync(join(desktop, version), { recursive: true });
    expect(programPlaces("claude-code", home)).toEqual([
      join(home, ".local/bin/claude"),
      join(home, ".claude/local/claude"),
      join(desktop, "2.1.187/claude.app/Contents/MacOS/claude"),
      join(desktop, "2.1.9/claude.app/Contents/MacOS/claude"),
      join(desktop, "2.0.50/claude.app/Contents/MacOS/claude"),
    ]);
  });

  it("takes PATH first, then the first place that has the program", () => {
    const app = program(join(home, "Applications/Codex.app/Contents/Resources/codex"));
    expect(findProgram("codex", { PATH: "/nonexistent", HOME: home })).toBe(app);
    const onPath = program(join(bin, "codex"));
    expect(findProgram("codex", { PATH: bin, HOME: home })).toBe(onPath);
  });

  it("finds Claude Code installed only by the native installer or the Claude app", () => {
    expect(findProgram("claude-code", { PATH: "/nonexistent", HOME: home })).toBeNull();
    const desktop = program(join(home, "Library/Application Support/Claude/claude-code/2.1.187/claude.app/Contents/MacOS/claude"));
    expect(findProgram("claude-code", { PATH: "/nonexistent", HOME: home })).toBe(desktop);
    const local = program(join(home, ".local/bin/claude"));
    expect(findProgram("claude-code", { PATH: "/nonexistent", HOME: home })).toBe(local);
  });

  it("skips a place whose file cannot run, or is a folder", () => {
    const places = [program(join(home, "not-runnable"), 0o644), join(home, "a-folder"), program(join(home, "runs"))];
    mkdirSync(places[1]);
    expect(findProgram("codex", { PATH: "/nonexistent" }, places)).toBe(places[2]);
    expect(findProgram("codex", { PATH: "/nonexistent" }, places.slice(0, 2))).toBeNull();
  });
});
