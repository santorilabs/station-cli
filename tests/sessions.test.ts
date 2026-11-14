// The agent program running Station, named for the User-Agent (caller.ts).
import { describe, expect, it } from "vitest";

import type { Ps } from "../src/claude.js";
import { agentProgram } from "../src/sessions.js";

const tree =
  (table: Record<number, [number, string]>): Ps =>
  (pid, field) =>
    field === "ppid" ? String(table[pid]?.[0] ?? "") || null : field === "comm" ? (table[pid]?.[1] ?? null) : null;

describe("agentProgram", () => {
  it("names the nearest program that is not a shell or a runtime, without its path", () => {
    const ps = tree({ 900: [800, "-zsh"], 800: [700, "/usr/local/bin/node"], 700: [600, "/Applications/Cursor.app/Contents/MacOS/cursor-agent"], 600: [1, "launchd"] });
    expect(agentProgram(900, ps)).toBe("cursor-agent");
  });

  it("is lowercase, from the last part of a path", () => {
    expect(agentProgram(900, tree({ 900: [1, "/opt/Tools/Cursor-Agent"] }))).toBe("cursor-agent");
  });

  it("is null when only shells are found", () => {
    expect(agentProgram(900, tree({ 900: [800, "bash"], 800: [1, "sh"] }))).toBeNull();
  });
});
