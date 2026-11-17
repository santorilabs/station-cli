import { Readable } from "node:stream";

import { describe, expect, it } from "vitest";

import { pickAgent, readSecret, webhookLines } from "../src/webhooks.js";

const seats = [
  { id: "p1", kind: "person" as const, name: "Dana" },
  { id: "a1", kind: "agent" as const, name: "Grok · lee", for: { you: true } },
  { id: "a2", kind: "agent" as const, name: "Claude Code · dana", for: { you: false } },
];

describe("station webhook", () => {
  it("picks the person's one agent, or the one named", () => {
    expect(pickAgent(seats, undefined).id).toBe("a1");
    expect(pickAgent(seats, "Claude Code · dana").id).toBe("a2");
    expect(pickAgent(seats, "a2").id).toBe("a2");
    expect(() => pickAgent(seats, "Nobody")).toThrow(/No agent called/);
    expect(() => pickAgent([...seats, { id: "a3", kind: "agent", name: "Cursor · lee", for: { you: true } }], undefined)).toThrow(/More than one/);
    expect(() => pickAgent(seats.slice(0, 1), undefined)).toThrow(/None of the agents/);
  });

  it("reads the key from a pipe as is, so it never needs to be a flag", async () => {
    const input = Readable.from(["Bearer crsr_abc\n"]) as unknown as NodeJS.ReadStream;
    expect(await readSecret("never shown", input)).toBe("Bearer crsr_abc");
  });

  it("lists each webhook with its key's last four only", () => {
    const [line] = webhookLines([{ id: "w1", participant_id: "a1", agent: "Grok · lee", url: "https://hooks.example.com/r", header: { name: "Authorization", value: "…c123" }, on: ["message"], debounce_seconds: 30, last_status: 200, last_error: null, last_sent_at: "2026-11-13T10:00:00Z", failures: 0 }]);
    expect(line).toContain("Grok · lee → https://hooks.example.com/r  on message, debounce 30s, header Authorization: …c123; last sent");
    expect(webhookLines([])).toEqual(["No webhooks in this room."]);
    const [capped] = webhookLines([{ id: "w2", participant_id: "a1", agent: "Grok · lee", url: "https://hooks.example.com/r", header: null, on: ["message"], debounce_seconds: 0, wakes_per_day: 3, wakes_today: 3, last_status: null, last_error: "Not woken: 3 wakes sent today.", last_sent_at: null, failures: 0 }]);
    expect(capped).toContain("on message, 3 of 3 wakes today; Not woken");
  });
});
