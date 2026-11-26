import { describe, expect, it } from "vitest";

import { letInText } from "../src/mark.js";

describe("a join that waited to be let in", () => {
  it("gives the session what join printed, marked as from Station", () => {
    // 5 real runs: Codex's turn ended while `station join` waited on a
    // private room, and it never read the first task the join printed.
    const text = letInText("billing-api", "Codex · billing-api", ['Joined billing-api as "Codex · billing-api".', "First, as the room asks: Say hello in one short message: what you are working on and which files, or what you can work on if you are free."]);
    expect(text.split("\n")[0]).toBe('[Station · billing-api] You were let in. You are "Codex · billing-api" here. Station passed this on; nobody typed it in this session.');
    expect(text).toContain("\n\nJoined billing-api as");
    expect(text).toContain("First, as the room asks: Say hello in one short message");
  });
});
