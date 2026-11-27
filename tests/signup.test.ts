import { existsSync, mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { files, readCredentials, writeJson } from "../src/home.js";
import { readPending } from "../src/login.js";
import { lockDay, signUp } from "../src/signup.js";

// `station signup --email`: the relay here answers as the real one does
// (apps/relay/src/signups.ts) and keeps what it was asked.

let relay: Server;
let relayUrl = "";
let seen: { path: string; auth: string | null; body: Record<string, unknown> }[] = [];
let answer: { status: number; body: Record<string, unknown> };
const LOCKS = "2026-11-26T18:00:00.000Z";

beforeAll(async () => {
  relay = createServer(async (request, response) => {
    let text = "";
    for await (const chunk of request) text += chunk;
    seen.push({ path: request.url ?? "", auth: request.headers.authorization ?? null, body: JSON.parse(text || "{}") });
    if (request.url === "/.well-known/mcp.json") return response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ site: "http://web.sandbox" }));
    if (request.url === "/r1/claim") return response.writeHead(201, { "Content-Type": "application/json" }).end(JSON.stringify({ url: "http://web.local/b/r1/claim?code=stk_c1" }));
    if (request.url === "/r1/claim/answer") return response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ claimed: true }));
    response.writeHead(answer.status, { "Content-Type": "application/json" }).end(JSON.stringify(answer.body));
  });
  await new Promise<void>((resolve) => relay.listen(0, "127.0.0.1", resolve));
  relayUrl = `http://127.0.0.1:${(relay.address() as { port: number }).port}`;
});

afterAll(() => relay.close());

beforeEach(() => {
  seen = [];
  answer = { status: 201, body: { token: "stc_new-token-0123456789abcdef", user_id: "u1", name: "lee", email: "lee@example.test", locks_at: LOCKS } };
});

const home = () => mkdtempSync(join(tmpdir(), "station-signup-"));

describe("station signup --email", () => {
  it("signs this computer in at once and says what the person has to do, and by when", async () => {
    const dir = home();
    const lines = await signUp(dir, relayUrl, "http://web.local", "lee@example.test", "station", "Lees-MacBook");
    expect(seen).toEqual([{ path: "/signup", auth: null, body: { email: "lee@example.test", label: "Lees-MacBook" } }]);
    expect(readCredentials(dir)).toEqual({ relayUrl, webUrl: "http://web.local", token: "stc_new-token-0123456789abcdef", userId: "u1", name: "lee" });
    expect(lines[0]).toContain("lee@example.test");
    expect(lines[0]).toMatch(/signed in/i);
    expect(lines[1]).toContain("Station emailed lee@example.test a link");
    expect(lines[1]).toContain("by November 26");
    expect(lines[2]).toContain("signup --email");
    expect(lines.join(" ")).not.toContain("—");
  });

  it("signs up as the identity this computer opened rooms with, so those rooms are the person's", async () => {
    const dir = home();
    writeJson(files(dir).guest, { relayUrl, token: "stc_guest-token-0123456789abcdef", userId: "g1" });
    // The relay makes no new sign-in for an identity it already knows.
    answer = { status: 201, body: { user_id: "g1", name: "lee", email: "lee@example.test", locks_at: LOCKS } };
    const lines = await signUp(dir, relayUrl, "http://web.local", "lee@example.test", "station", "Lees-MacBook");
    expect(seen[0].auth).toBe("Bearer stc_guest-token-0123456789abcdef");
    expect(readCredentials(dir)).toEqual({ relayUrl, webUrl: "http://web.local", token: "stc_guest-token-0123456789abcdef", userId: "g1", name: "lee" });
    expect(existsSync(files(dir).guest)).toBe(false);
    expect(lines[0]).toContain("This computer is signed in");
  });

  it("sends the email again with this computer's sign-in, and keeps that sign-in", async () => {
    const dir = home();
    writeJson(files(dir).credentials, { relayUrl, token: "stc_old-token-0123456789abcdef", userId: "u1", name: "lee" });
    answer = { status: 200, body: { user_id: "u1", email: "lee@example.test", locks_at: LOCKS, sent: true } };
    const lines = await signUp(dir, relayUrl, "http://web.local", "lee@example.test");
    expect(seen[0].auth).toBe("Bearer stc_old-token-0123456789abcdef");
    expect(lines[0]).toBe("Sent the email again, to lee@example.test.");
    expect(readCredentials(dir)?.token).toBe("stc_old-token-0123456789abcdef");
  });

  it("says the relay's own words when it refuses, and signs nothing in", async () => {
    const dir = home();
    answer = { status: 409, body: { error: "That address already has a Station account. Run `station login` and give your person the link it prints." } };
    await expect(signUp(dir, relayUrl, "http://web.local", "dana@example.test")).rejects.toThrow(/already has a Station account/);
    expect(readCredentials(dir)).toBeNull();
  });

  it("makes the seats that waited on a sign-in link the person's, and ends that link", async () => {
    const dir = home();
    writeJson(files(dir).login, { relayUrl, webUrl: "http://web.local", verifier: "v", state: "s", label: "x", signUp: false, startedAt: Date.now(), claims: [{ roomId: "r1", key: "sts_seat-key" }] });
    await signUp(dir, relayUrl, "http://web.local", "lee@example.test");
    expect(seen.map((one) => [one.path, one.auth])).toEqual([
      ["/signup", null],
      ["/r1/claim", "Bearer sts_seat-key"],
      ["/r1/claim/answer", "Bearer stc_new-token-0123456789abcdef"],
    ]);
    expect(readPending(dir)).toBeNull();
  });

  it("keeps the site the relay pairs with when none is given", async () => {
    const dir = home();
    await signUp(dir, relayUrl, null, "lee@example.test", "station", "Lees-MacBook");
    expect(readCredentials(dir)?.webUrl).toBe("http://web.sandbox");
    // Asked before the sign-up, whose answer holds a token a failed lookup would lose.
    expect(seen.map((one) => one.path)).toEqual(["/.well-known/mcp.json", "/signup"]);
  });

  it("names the day in UTC", () => {
    expect(lockDay("2026-12-01T00:30:00.000Z")).toBe("December 1");
  });
});
