import { execFile, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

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
    if (request.url === "/.well-known/mcp.json") return json(200, { site: "http://web.sandbox" });
    if (request.url === "/cli/guest") return json(201, { token: `stc_guest-${seen.length}`, user_id: "g1" });
    if (request.url === "/") return json(201, { board: { id: "room1", is_public: true, room_url: `${relayUrl}/room1` }, paste: "Join this room." });
    if (request.url === "/api/device/start") return json(201, { code: "12345-ABCDE", proof: "test-proof", expires_at: new Date(Date.now() + 60_000).toISOString() });
    if (request.url === "/api/device/token") return json(201, { token: "stc_account", user_id: "u1", name: "Albert" });
    if (request.url === "/api/device/hello") return json(200, { reply: "Hello back" });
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
  it.each(["flag", "flag over environment", "environment"])("opens a room and creates its guest identity on the same relay: %s", async (source) => {
    const dir = home();
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: dir, STATION_HOME: dir };
    delete env.STATION_RELAY_URL;
    delete env.STATION_WEB_URL;
    if (source !== "flag") env.STATION_RELAY_URL = source === "environment" ? relayUrl : "http://127.0.0.1:1";
    const guard = `const original = globalThis.fetch;
      globalThis.fetch = (url, init) => {
        if (new URL(url).origin !== ${JSON.stringify(relayUrl)}) throw new Error("Test refused a request outside its relay.");
        return original(url, init);
      };`;
    const args = ["--import", `data:text/javascript,${encodeURIComponent(guard)}`, "--import", "tsx", join(import.meta.dirname, "../src/cli.ts"), "new", "--title", "Guest relay test"];
    if (source !== "environment") args.push("--relay", `${relayUrl}/`);
    const answer = await promisify(execFile)(process.execPath, args, { env });
    expect(answer.stderr).toBe("");
    expect(answer.stdout).toContain(`Opened a public room: ${relayUrl}/room1`);
    expect(answer.stdout).toContain("Its page: http://web.sandbox/b/room1");
    expect(seen).toMatchObject([
      { method: "GET", path: "/.well-known/mcp.json", auth: null },
      { method: "POST", path: "/cli/guest", auth: null },
      { method: "POST", path: "/", auth: "Bearer stc_guest-2" },
    ]);
    expect(JSON.parse(seen[2].body)).toEqual({ title: "Guest relay test", is_public: true });
    expect(readGuest(dir, relayUrl)?.relayUrl).toBe(relayUrl);
    expect(readCredentials(dir)).toBeNull();
  });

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

  it("marks its identity test only when a test run sets STATION_TEST=1", async () => {
    await guestFor(home(), relayUrl, { STATION_TEST: "1" });
    await guestFor(home(), relayUrl, { STATION_TEST: "0" });
    await guestFor(home(), relayUrl, {});
    const bodies = seen.filter((call) => call.path === "/cli/guest").map((call) => JSON.parse(call.body));
    expect(bodies.map((body) => body.test)).toEqual([true, undefined, undefined]);
    expect(bodies.every((body) => typeof body.label === "string")).toBe(true);
  });

  it("keeps one identity when two commands ask for it at the same moment: the one saved first stands for both", async () => {
    const dir = home();
    const [one, two] = await Promise.all([guestFor(dir, relayUrl), guestFor(dir, relayUrl)]);
    // Both act as the identity this computer keeps, so each room they open is one a sign-in can carry.
    expect(two).toEqual(one);
    expect(readGuest(dir, relayUrl)).toEqual(one);
  });

  it("waits for another command that is saving the identity at that moment, and keeps theirs", async () => {
    const dir = home();
    // Another command is between its last look at guest.json and its write: it holds the file's lock.
    const lock = `${files(dir).guest}.lock`;
    writeFileSync(lock, "");
    // This command, a process of its own, asks the relay for an identity meanwhile.
    const second = promisify(execFile)(process.execPath, ["--import", "tsx", join(import.meta.dirname, "fixtures/second_command.ts"), "guest", dir, relayUrl], { env: { ...process.env, HOME: dir, STATION_HOME: dir } });
    await expect.poll(() => seen.some((call) => call.path === "/cli/guest"), { timeout: 45_000, interval: 50 }).toBe(true);
    // It has its answer now and is at the lock. The lock is still the other command's own, held a moment ago.
    utimesSync(lock, new Date(), new Date());
    await new Promise((resolve) => setTimeout(resolve, 500));
    // The other command saves its identity and lets go.
    const theirs = { relayUrl, token: "stc_guest-theirs", userId: "g0" };
    writeJson(files(dir).guest, theirs);
    rmSync(lock);
    expect(JSON.parse((await second).stdout)).toEqual(theirs);
    expect(readGuest(dir, relayUrl)).toEqual(theirs);
  }, 60_000);

  it("does not wait on a lock that a killed command left behind", async () => {
    const dir = home();
    const lock = `${files(dir).guest}.lock`;
    writeFileSync(lock, "");
    const aMinuteAgo = new Date(Date.now() - 60_000);
    utimesSync(lock, aMinuteAgo, aMinuteAgo);
    const guest = await guestFor(dir, relayUrl);
    expect(readGuest(dir, relayUrl)).toEqual(guest);
    expect(existsSync(lock)).toBe(false);
  });

  it("hands its rooms to the person who signs in, then lets the identity go", async () => {
    const dir = home();
    const guest = await guestFor(dir, relayUrl);
    let helper: Promise<void> = Promise.resolve();
    const started = await startLogin(dir, relayUrl, DEFAULT_WEB, false, (h) => {
      helper = runHelper(h);
    });
    expect(new URL(started.url).searchParams.get("code")).toBe("12345-ABCDE");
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
    expect(`${asPrivate.stdout}${asPrivate.stderr}`).toMatch(/private/i);
    expect(`${asPrivate.stdout}${asPrivate.stderr}`).toMatch(/signed in/i);
    const inTeam = run("--team", "Santori");
    expect(inTeam.status).toBe(2);
    expect(`${inTeam.stdout}${inTeam.stderr}`).toMatch(/team/i);
    expect(`${inTeam.stdout}${inTeam.stderr}`).toMatch(/signed in/i);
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
