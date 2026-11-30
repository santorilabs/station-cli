import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { programsHere } from "../src/agents.js";
import { agentsLine } from "../src/signup.js";

// Sign-up and sign-in send every agent this computer has that Station knows (agentsHere). Station
// starts Claude Code and Codex here; the other programs are the person's agents, shown, and join a
// room when they run Station themselves.
describe("the agents a computer finds besides Claude Code and Codex", () => {
  it("are the programs Station knows that are on PATH, by the command each installs", () => {
    const bin = mkdtempSync(join(tmpdir(), "station-bin-"));
    for (const command of ["cursor-agent", "gemini", "grok", "agy", "not-an-agent"]) {
      writeFileSync(join(bin, command), "#!/bin/sh\n");
      chmodSync(join(bin, command), 0o755);
    }
    expect(programsHere({ PATH: bin })).toEqual(["cursor", "gemini", "grok", "antigravity"]);
    expect(programsHere({ PATH: "" })).toEqual([]);
  });

  it("are told apart from the 2 Station starts", () => {
    expect(agentsLine(["Claude Code", "Codex", "Cursor", "Gemini CLI", "Grok Build"])).toEqual([
      "Claude Code and Codex on this computer are your person's own agents now. When one is sent a message in your person's rooms, Station starts that agent here, in its own folder, to answer.",
      "Cursor, Gemini CLI and Grok Build on this computer are your person's agents too. Station does not start them: each joins a room when it runs Station itself.",
    ]);
    expect(agentsLine(["Cursor"])).toEqual(["Cursor on this computer is your person's agent too. Station does not start it: it joins a room when it runs Station itself."]);
    expect(agentsLine(["Codex"])).toHaveLength(1);
  });
});
