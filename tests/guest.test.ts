import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, statSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { carryGuest, guestFor, readGuest } from "../src/guest.js";
import { DEFAULT_WEB, files, readCredentials, writeJson } from "../src/home.js";
import { runHelper, startLogin } from "../src/login.js";

// A computer with no sign-in: its own identity from the relay, kept in
// guest.json, and carried into the person's account when they sign in.

let relay: Server;
let relayUrl = "";
let carryStatus = 200;
const seen: { method: string; path: string; auth: string | null; body: string }[] = [];

beforeAll(async () => {
  relay = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    seen.push({ method: request.method ?? "", path: request.url ?? "", auth: request.headers.authorization ?? null, body });
    const json = (status: number, value: unknown) => response.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(value));
    if (request.url === "/cli/guest") return json(201, { token: `stc_guest-${seen.length}`, user_id: "g1" });
    if (request.url === "/cli/token") return json(200, { token: "stc_account", user_id: "u1", name: "Albert" });
    if (request.url === "/me/carry") return carryStatus === 200 ? json(200, { carried: { opened: 2, joined: 0, shared: 0 } }) : json(carryStatus, { error: "Sign in to carry this browser's rooms into your account." });
    if (request.url === "/me/cli-token") return response.writeHead(204).end();
    json(404, { error: "No such room." });
  });
  await new Promise<void>((resolve) => relay.listen(0, "127.0.0.1", resolve));
  relayUrl = `http://127.0.0.1:${(relay.address() as { port: number }).port}`;
});
afterAll(() => relay.close());
beforeEach(() => {
  seen.length = 0;
  carryStatus = 200;
});

const home = () => mkdtempSync(join(tmpdir(), "station-guest-"));

describe("a computer with no sign-in", () => {
  it("asks Station for its identity once and keeps it where only this user reads it", async () => {
    const dir = home();
    expect(readGuest(dir, relayUrl)).toBeNull();
    const first = await guestFor(dir, relayUrl);
    const again = await guestFor(dir, relayUrl);
    expect(again).toEqual(first);
    expect(seen.filter((call) => call.path === "/cli/guest")).toHaveLength(1);
    expect(seen[0].auth).toBeNull();
    expect(statSync(files(dir).guest).mode & 0o777).toBe(0o600);
    // An identity is for the relay that made it.
    expect(readGuest(dir, "http://other.local")).toBeNull();
    // And it is not a sign-in.
    expect(readCredentials(dir)).toBeNull();
  });

  it("hands its rooms to the person who signs in, then lets the identity go", async () => {
    const dir = home();
    const guest = await guestFor(dir, relayUrl);
    let helper: Promise<void> = Promise.resolve();
    const started = await startLogin(dir, relayUrl, DEFAULT_WEB, false, (h) => {
      helper = runHelper(h, 5_000);
    });
    const back = new URL(started.url).searchParams;
    await fetch(`http://127.0.0.1:${back.get("port")}/callback?state=${back.get("state")}&code=c1`);
    await helper;
    expect(readCredentials(dir)?.token).toBe("stc_account");
    const carry = seen.find((call) => call.path === "/me/carry");
    expect(carry?.auth).toBe("Bearer stc_account");
    expect(JSON.parse(carry?.body ?? "{}")).toEqual({ from: guest.token });
    expect(seen.find((call) => call.path === "/me/cli-token")).toMatchObject({ method: "DELETE", auth: `Bearer ${guest.token}` });
    expect(existsSync(files(dir).guest)).toBe(false);
  });

  it("keeps the identity when the rooms could not be moved, so the next sign-in tries again", async () => {
    const dir = home();
    await guestFor(dir, relayUrl);
    carryStatus = 401;
    expect(await carryGuest(dir, relayUrl, "stc_account")).toBeNull();
    expect(existsSync(files(dir).guest)).toBe(true);
    expect(seen.some((call) => call.path === "/me/cli-token")).toBe(false);
    carryStatus = 200;
    expect(await carryGuest(dir, relayUrl, "stc_account")).toBe(2);
  });

  it("refuses an unsigned station new that asks for a private room or a team's, and asks Station for nothing", () => {
    const dir = home();
    const run = (...args: string[]) => spawnSync(process.execPath, ["--import", "tsx", join(import.meta.dirname, "../src/cli.ts"), "new", ...args], { encoding: "utf8", env: { ...process.env, STATION_HOME: dir, STATION_RELAY_URL: relayUrl } });
    const asPrivate = run("--public=false", "--title", "Salary review");
    expect(asPrivate.status).toBe(2);
    expect(`${asPrivate.stdout}${asPrivate.stderr}`).toContain("A private room needs this computer signed in");
    const inTeam = run("--team", "Santori");
    expect(inTeam.status).toBe(2);
    expect(`${inTeam.stdout}${inTeam.stderr}`).toContain("A room in a team needs this computer signed in");
    expect(seen).toEqual([]);
    expect(existsSync(files(dir).guest)).toBe(false);
  });

  it("carries nothing when the computer never opened a room unsigned", async () => {
    const dir = home();
    writeJson(files(dir).credentials, { relayUrl, token: "stc_account", userId: "u1", name: "Albert" });
    expect(await carryGuest(dir, relayUrl, "stc_account")).toBeNull();
    expect(seen).toEqual([]);
  });
});
