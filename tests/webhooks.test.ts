import { PassThrough, Readable } from "node:stream";

import { describe, expect, it, vi } from "vitest";

import { flags } from "../src/args.js";
import { addResult, offerWebhook, readSecret, webhookCommand, webhookLines } from "../src/webhooks.js";

describe("station webhook", () => {
  const relayUrl = "https://rooms.example.com";
  const credentials = { relayUrl, token: "test", userId: "u1", name: "Dana" };

  it("requests signing for the named agent and shows the generated secret once before asking the person to test", async () => {
    const secret = "whsec_test";
    const { rest, flag } = flags(["add", "--agent", "Grok Bot", "--url", "https://hooks.example.com/wake", "--sign"]);
    const to = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json({ webhook: { id: "w1", signed: true }, signing_secret: secret }, { status: 201 }));
    const out = vi.fn();
    try {
      expect(await webhookCommand(credentials, rest, flag, out, "station")).toBe(0);
      expect(to).toHaveBeenCalledTimes(1);
      expect(String(to.mock.calls[0][0])).toBe(`${relayUrl}/me/agents/Grok%20Bot/webhooks`);
      expect(JSON.parse(String(to.mock.calls[0][1]?.body))).toMatchObject({ sign: true, url: "https://hooks.example.com/wake" });
      expect(out.mock.calls.flat().filter((line: string) => line.includes(secret))).toEqual([`Signing secret (shown once): ${secret}`]);
      expect(out.mock.calls[1][0]).toContain('station webhook test --agent "Grok Bot" w1');
    } finally {
      to.mockRestore();
    }
  });

  it("asks for the receiver's own secret with --signature-header, sends it with the header name, then tests", async () => {
    const { rest, flag } = flags(["add", "--agent", "Lor", "--url", "https://hooks.example.com/lor", "--signature-header", "X-Signature-256"]);
    const stdin = Object.getOwnPropertyDescriptor(process, "stdin")!;
    Object.defineProperty(process, "stdin", { value: Readable.from(["lor_secret\n"]), configurable: true });
    const to = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ webhook: { id: "w2", signed: true, signature_header: "X-Signature-256", on: ["message"], url: "https://hooks.example.com/lor" } }, { status: 201 }))
      .mockResolvedValueOnce(Response.json({ sent: true, status: 200, error: null }));
    const out = vi.fn();
    try {
      expect(await webhookCommand(credentials, rest, flag, out, "station")).toBe(0);
      expect(JSON.parse(String(to.mock.calls[0][1]?.body))).toMatchObject({ signature_header: "X-Signature-256", signing_secret: "lor_secret", url: "https://hooks.example.com/lor" });
      expect(String(to.mock.calls[1][0])).toBe(`${relayUrl}/me/agents/Lor/webhooks/w2/test`);
      expect(out.mock.calls.flat().join("\n")).not.toContain("lor_secret");
      const both = flags(["add", "--agent", "Lor", "--url", "https://hooks.example.com/lor", "--sign", "--signature-header", "X-Signature-256"]);
      await expect(webhookCommand(credentials, both.rest, both.flag, out, "station")).rejects.toThrow(/not both/);
    } finally {
      to.mockRestore();
      Object.defineProperty(process, "stdin", stdin);
    }
  });

  it("acts on the agent of this session's seat without --agent, and needs one or the other", async () => {
    const { rest, flag } = flags(["list"]);
    const to = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json({ webhooks: [] }));
    const out = vi.fn();
    try {
      expect(await webhookCommand(credentials, rest, flag, out, "station", "agent-7")).toBe(0);
      expect(String(to.mock.calls[0][0])).toBe(`${relayUrl}/me/agents/agent-7/webhooks`);
      expect(out).toHaveBeenCalledWith("No webhooks for agent-7.");
      await expect(webhookCommand(credentials, rest, flag, out, "station", null)).rejects.toThrow(/--agent/);
      // A webhook takes no room any more.
      const room = flags(["add", `${relayUrl}/b0000000-0000-0000-0000-000000000001`, "--url", "https://hooks.example.com/wake"]);
      await expect(webhookCommand(credentials, room.rest, room.flag, out, "station", "agent-7")).rejects.toThrow(/takes no room/);
    } finally {
      to.mockRestore();
    }
  });

  // A cloud agent's own seat gives Station its address, as curl does with POST /:id/webhook; only its person sees the key.
  it("offers the address from the seat and prints the 1 link for its person", async () => {
    const link = `https://station.example.com/b/r1/connect?code=swo_x.y`;
    const to = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json({ link, message: "Give your person this link." }, { status: 201 }));
    try {
      expect(await offerWebhook(relayUrl, { token: "sts_seat" }, "r1", "https://hooks.example.com/wake")).toEqual([link, "Give your person this link."]);
      expect(String(to.mock.calls[0][0])).toBe(`${relayUrl}/r1/webhook`);
      expect(JSON.parse(String(to.mock.calls[0][1]?.body))).toEqual({ url: "https://hooks.example.com/wake" });
      expect(new Headers(to.mock.calls[0][1]?.headers).get("authorization")).toBe("Bearer sts_seat");
    } finally {
      to.mockRestore();
    }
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
    const ok = addResult(hook, { sent: true, status: 200, error: null });
    expect(ok).toHaveLength(2);
    expect(ok[0]).toContain("hooks.example.com");
    expect(ok[0]).toContain("200");
    expect(ok[1]).toContain("w1");
    expect(ok[1]).toContain('"Grok · lee"');
    expect(ok[1]).toContain("message, asked");
    expect(ok[1]).toContain("60");
    const [refused, refusedNext] = addResult(hook, { sent: false, status: 401, error: "The receiver answered 401." });
    expect(refused).toContain("hooks.example.com");
    expect(refused).toContain("401");
    expect(refused).toMatch(/key/i);
    expect(refused).toMatch(/nothing was saved/i);
    expect(refusedNext).toMatch(/Run the command again with the right key/);
    const dns = addResult(hook, { sent: false, status: null, error: "hooks.example.com does not resolve." })[0];
    expect(dns).toContain("hooks.example.com does not resolve.");
    expect(dns).toMatch(/nothing was saved/i);
    const limited = addResult(hook, { sent: false, status: 429, error: "Try again after Mon, 16 Nov 2026 10:04:00 GMT." });
    expect(limited.join(" ")).toContain("Try again after Mon, 16 Nov 2026 10:04:00 GMT.");
    expect(limited.join(" ")).toMatch(/nothing was saved/i);
  });

  it("lists each webhook with its key's last four only", () => {
    const [line] = webhookLines([{ id: "w1", agent_id: "a1", agent: "Grok · lee", url: "https://hooks.example.com/r", header: { name: "Authorization", value: "…c123" }, on: ["message"], debounce_seconds: 30, last_status: 200, last_error: null, last_sent_at: "2026-11-13T10:00:00Z", failures: 0 }], "Grok · lee");
    expect(line).toContain("Grok · lee");
    expect(line).toContain("https://hooks.example.com/r");
    expect(line).toContain("on message");
    expect(line).toContain("debounce 30s");
    expect(line).toContain("Authorization: …c123");
    expect(line).toMatch(/last sent/i);
    expect(webhookLines([], "Grok · lee")).toEqual(["No webhooks for Grok · lee."]);
    const [capped] = webhookLines([{ id: "w2", agent_id: "a1", agent: "Grok · lee", url: "https://hooks.example.com/r", header: null, on: ["message"], debounce_seconds: 0, wakes_per_day: 3, wakes_today: 3, last_status: null, last_error: "Not woken: 3 wakes sent today.", last_sent_at: null, failures: 0 }], "Grok · lee");
    expect(capped).toContain("on message, 3 of 3 wakes today; Not woken");
  });
});
