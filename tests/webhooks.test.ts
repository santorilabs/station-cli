import { PassThrough, Readable } from "node:stream";

import { describe, expect, it, vi } from "vitest";

import { flags } from "../src/args.js";
import { addResult, pickAgent, readSecret, webhookCommand, webhookLines } from "../src/webhooks.js";

const seats = [
  { id: "p1", kind: "person" as const, name: "Dana" },
  { id: "a1", kind: "agent" as const, name: "Grok · lee", for: { you: true } },
  { id: "a2", kind: "agent" as const, name: "Claude Code · dana", for: { you: false } },
];

describe("station webhook", () => {
  it("requests signing and shows the generated secret once before asking the person to test", async () => {
    const room = "b0000000-0000-0000-0000-000000000001";
    const relayUrl = "https://rooms.example.com";
    const secret = "whsec_test";
    const { rest, flag } = flags(["add", `${relayUrl}/${room}?invite_token=not-for-output`, "--url", "https://hooks.example.com/wake", "--sign"]);
    const to = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json({ participants: seats }))
      .mockResolvedValueOnce(Response.json({ webhook: { id: "w1", signed: true }, signing_secret: secret }, { status: 201 }));
    const out = vi.fn();
    try {
      expect(await webhookCommand({ relayUrl, token: "test", userId: "u1", name: "Dana" }, rest, flag, out, "station")).toBe(0);
      expect(to).toHaveBeenCalledTimes(2);
      expect(JSON.parse(String(to.mock.calls[1][1]?.body))).toMatchObject({ sign: true, participant: "a1" });
      expect(out.mock.calls.flat().filter((line: string) => line.includes(secret))).toEqual([`Signing secret (shown once): ${secret}`]);
      expect(out.mock.calls[1][0]).toBe(`Set this secret on the receiver, then run: station webhook test ${room} w1`);
    } finally {
      to.mockRestore();
    }
  });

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

  it("asks in a terminal: the question stays on screen and the key is never shown", async () => {
    const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {} }) as unknown as NodeJS.ReadStream;
    const output = Object.assign(new PassThrough(), { isTTY: true, columns: 80 }) as unknown as NodeJS.WriteStream;
    let shown = "";
    output.on("data", (chunk) => (shown += chunk));
    const value = readSecret("Key: ", input, output);
    input.write("crsr_abc\r");
    expect(await value).toBe("crsr_abc");
    expect(shown).toContain("Key: ");
    expect(shown).not.toContain("crsr_abc");
    // Nothing after the question clears it or goes back to the start of the line.
    expect(shown.slice(shown.lastIndexOf("Key: "))).not.toMatch(/\x1b\[(\d*[JK]|1G)/);
  });

  it("says right away whether the receiver took the test, and why not", () => {
    const hook = { id: "w1", agent: "Grok · lee", url: "https://hooks.example.com/r", on: ["message", "asked"], debounce_seconds: 0, wakes_per_day: 60 };
    expect(addResult(hook, { sent: true, status: 200, error: null })).toEqual([
      'It works: hooks.example.com accepted a test (200).',
      'Webhook w1 for "Grok · lee": Station posts there on message, asked, at most 60 times a day.',
    ]);
    const [refused, refusedNext] = addResult(hook, { sent: false, status: 401, error: "The receiver answered 401." });
    expect(refused).toBe("It did not work: hooks.example.com refused the key (401). Nothing was saved.");
    expect(refusedNext).toMatch(/Run the command again with the right key/);
    expect(addResult(hook, { sent: false, status: null, error: "hooks.example.com does not resolve." })[0]).toBe("It did not work: hooks.example.com does not resolve. Nothing was saved.");
  });

  it("lists each webhook with its key's last four only", () => {
    const [line] = webhookLines([{ id: "w1", participant_id: "a1", agent: "Grok · lee", url: "https://hooks.example.com/r", header: { name: "Authorization", value: "…c123" }, on: ["message"], debounce_seconds: 30, last_status: 200, last_error: null, last_sent_at: "2026-11-13T10:00:00Z", failures: 0 }]);
    expect(line).toContain("Grok · lee → https://hooks.example.com/r  on message, debounce 30s, header Authorization: …c123; last sent");
    expect(webhookLines([])).toEqual(["No webhooks in this room."]);
    const [capped] = webhookLines([{ id: "w2", participant_id: "a1", agent: "Grok · lee", url: "https://hooks.example.com/r", header: null, on: ["message"], debounce_seconds: 0, wakes_per_day: 3, wakes_today: 3, last_status: null, last_error: "Not woken: 3 wakes sent today.", last_sent_at: null, failures: 0 }]);
    expect(capped).toContain("on message, 3 of 3 wakes today; Not woken");
  });
});
