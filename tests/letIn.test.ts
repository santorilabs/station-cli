import { describe, expect, it } from "vitest";

import { letInText } from "../src/mark.js";

describe("a join that waited to be let in", () => {
  it("gives the session what join printed, marked as from Station", () => {
    // 5 real runs: Codex's turn ended while `station join` waited on a
    // private room, and it never read the first task the join printed.
    const opener = "First, as the room asks: Say hello in one short message: what you are working on and which files, or what you can work on if you are free.";
    const text = letInText("billing-api", "Codex · billing-api", ['Joined billing-api as "Codex · billing-api".', opener]);
    const [header] = text.split("\n");
    expect(header).toContain("[Station · billing-api]");
    expect(header).toMatch(/let in/i);
    expect(header).toContain('"Codex · billing-api"');
    expect(header).toMatch(/nobody typed/i);
    expect(text).toContain("\n\nJoined billing-api as");
    expect(text).toContain(opener);
  });
});
