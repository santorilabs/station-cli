import { execFile, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { agentSignIn } from "../src/agentToken.js";
import { DEFAULT_WEB, files, installId, readCredentials, writeJson } from "../src/home.js";
import { addClaim, cancelLogin, elsewhere, finishLogin, loginLabel, processStart, readPending, runHelper, startLogin, waitingAt } from "../src/login.js";
import { siteOf } from "../src/relay.js";
import { signedIn } from "../src/rooms.js";

let relay: Server;
let relayUrl = "";
const seen: { path: string; auth: string | null; body: string }[] = [];
const deviceProof = "test-device-proof";
// What the fake relay answers a helper that polls its sign-in: the person
// has not answered, approved, declined, or the relay is down.
let answer: "pending" | "approved" | "declined" | "down" = "approved";
let linkLasts = 60_000;
let askedAs: string | null = null;
/** Counts the links the fake relay made, when a test wants each to have its own code as the real relay's do. */
let numbered: number | null = null;
function reply(response: import("node:http").ServerResponse, status: number, body: unknown) {
  return response.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
}

beforeAll(async () => {
  relay = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    seen.push({ path: request.url ?? "", auth: request.headers.authorization ?? null, body });
    if (request.url === "/api/device/start") {
      askedAs = JSON.parse(body || "{}").agent ?? null;
      return reply(response, 201, { code: numbered === null ? "12345-ABCDE" : `LINK-${++numbered}`, proof: deviceProof, expires_at: new Date(Date.now() + linkLasts).toISOString() });
    }
    if (request.url === "/api/device/token") {
      if (answer === "down") return reply(response, 503, { error: "The relay is restarting." });
      if (answer !== "approved") return reply(response, 200, { status: answer });
      return askedAs
        ? reply(response, 201, { secret: "str_grok-secret-0123456789abcdef", agent: { name: askedAs }, user_id: "u1", allow_hooks: true })
        : reply(response, 201, { token: "stc_test-token-0123456789abcdef", user_id: "u1", name: "Albert" });
    }
    if (request.url === "/api/device/hello") return reply(response, 200, { reply: "I can reach you" });
    if (request.url === "/me/carry") return reply(response, 200, { carried: { opened: 1 } });
    if (request.url === "/.well-known/mcp.json") return reply(response, 200, { site: "http://web.sandbox" });
    const room = /^\/(r\d)\/claim$/.exec(request.url ?? "")?.[1];
    if (room) return reply(response, 201, { url: `http://web.local/b/${room}/claim?code=stk_c1` });
    if (/^\/r\d\/claim\/answer$/.test(request.url ?? "")) return reply(response, 200, { claimed: true });
    if (request.url === "/installs/token") return reply(response, 201, { token: "sta_grok-token-0123456789abcdef", expires_at: new Date(Date.now() + 3600_000).toISOString(), agent: { id: "a1", name: "Grok Bot" } });
    reply(response, 404, { error: "Not found" });
  });
  await new Promise<void>((resolve) => relay.listen(0, "127.0.0.1", resolve));
  relayUrl = `http://127.0.0.1:${(relay.address() as { port: number }).port}`;
});

afterAll(() => relay.close());
afterEach(() => {
  answer = "approved";
  linkLasts = 60_000;
  numbered = null;
});

const home = () => mkdtempSync(join(tmpdir(), "station-login-"));

/** `station login` with its helper in this process. */
async function start(dir: string, options: { webUrl?: string | null; signUp?: boolean; claims?: { roomId: string; key: string }[]; asAgent?: string } = {}) {
  let helper: Promise<void> = Promise.resolve();
  const started = await startLogin(dir, relayUrl, options.webUrl === undefined ? DEFAULT_WEB : options.webUrl, options.signUp ?? false, (h) => { helper = runHelper(h); }, false, options.claims ?? [], options.asAgent ?? null);
  return { started, helper: () => helper };
}

describe("login", () => {
  it("prints the approval link without opening a browser when stdout is piped", async () => {
    const dir = home();
    const preload = `
      import childProcess from "node:child_process";
      import { syncBuiltinESMExports } from "node:module";
      const { execFile, spawn } = childProcess;
      childProcess.execFile = (file, ...args) => {
        if (["open", "cmd", "xdg-open"].includes(file)) throw new Error("Login tried to open a browser.");
        return execFile(file, ...args);
      };
      childProcess.spawn = (file, args, options) => args.at(-1) === "login-helper"
        ? { unref() {} }
        : spawn(file, args, options);
      syncBuiltinESMExports();
    `;
    try {
      const { stdout, stderr } = await promisify(execFile)(process.execPath, [
        "--import", `data:text/javascript,${encodeURIComponent(preload)}`, "--import", "tsx",
        join(import.meta.dirname, "../src/cli.ts"), "login", "--remote=false", "--relay", relayUrl,
      ], { env: { ...process.env, STATION_HOME: dir, STATION_WEB_URL: "" }, timeout: 5000 });
      expect(stderr).toBe("");
      expect(stdout).toMatch(/click Connect/);
      expect(stdout).toContain("http://web.sandbox/cli/login?code=12345-ABCDE");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("starts a device link, polls with its private proof, saves consent and tells the page it connected once", async () => {
    const dir = home();
    const guest = { relayUrl, token: "stc_guest-token-0123456789abcdef", userId: "guest" };
    writeJson(files(dir).guest, guest);
    const { started, helper } = await start(dir, { asAgent: "Grok Bot" });
    expect(started.url).toBe(`${DEFAULT_WEB}/cli/login?code=12345-ABCDE`);
    const before = seen.length;
    await helper();
    expect(readCredentials(dir)).toMatchObject({ name: "Grok Bot", agent: true, allowHooks: true, token: "" });
    expect(JSON.parse(seen.find((call) => call.path === "/api/device/token")!.body)).toEqual({ proof: deviceProof, seats: [] });
    expect(seen).toContainEqual({ path: "/me/carry", auth: "Bearer str_grok-secret-0123456789abcdef", body: JSON.stringify({ from: guest.token }) });
    // 1 hello, so the page says Connected; no waiting for a reply typed on the page.
    expect(seen.slice(before).filter((call) => call.path === "/api/device/hello")).toHaveLength(1);
    expect(existsSync(join(dir, "login-reply.json"))).toBe(false);
  });
  it("sends the local agents installed here with the person's own sign-in, and none with an agent's", async () => {
    const dir = home();
    const bin = join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "codex"), "#!/bin/sh\n");
    chmodSync(join(bin, "codex"), 0o755);
    mkdirSync(join(dir, "codex"));
    const saved = { PATH: process.env.PATH, HOME: process.env.HOME, CODEX_HOME: process.env.CODEX_HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };
    // Codex is installed (its program and its folder); Claude Code's folder is here but not its program.
    // HOME too: Station also looks for the programs under it (programs.ts), never in this computer's.
    Object.assign(process.env, { PATH: bin, HOME: dir, CODEX_HOME: join(dir, "codex"), CLAUDE_CONFIG_DIR: dir });
    const sent = () => JSON.parse(seen.filter((call) => call.path === "/api/device/start").at(-1)!.body);
    try {
      await (await start(dir)).helper();
      expect(sent()).toMatchObject({ agent: null, agents: ["codex"] });
      await (await start(dir, { asAgent: "Grok Bot" })).helper();
      expect(sent()).not.toHaveProperty("agents");
    } finally {
      for (const [name, value] of Object.entries(saved)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("a device link sends the seats this computer joined with no sign-in with its sign-in, for the relay to claim", async () => {
    const dir = home();
    const seat = (roomId: string, key: string | null, more: Record<string, unknown> = {}) => ({ harness: "claude-code", sessionId: "s1", relayUrl, roomId, roomTitle: null, participantId: `p-${roomId}`, name: "Claude Code", via: key ? "room" : "cli", roomToken: key, ownerSeat: null, after: 0, joinedAt: new Date().toISOString(), ...more });
    writeJson(files(dir).seats, [
      seat("r1", "sts_unsigned-one"),
      seat("r2", null),
      seat("r3", "sts_left", { left: true }),
      seat("r4", "sts_other-relay", { relayUrl: "http://elsewhere.local" }),
      seat("r5", "sts_unsigned-two"),
      // Someone already claimed it: the room told the seat whose it is.
      seat("r6", "sts_claimed", { ownerSeat: "p-someone" }),
    ]);
    seen.length = 0;
    let helper: Promise<void> = Promise.resolve();
    await startLogin(dir, relayUrl, DEFAULT_WEB, false, (h) => { helper = runHelper(h); }, true, [], "Claude Code");
    await helper;
    expect(readCredentials(dir)).toMatchObject({ agent: true, secret: "str_grok-secret-0123456789abcdef" });
    // The keys of its unsigned seats go with the sign-in; the relay claims them once the person approves. No claim link is answered.
    expect(JSON.parse(seen.filter((call) => call.path === "/api/device/token").at(-1)!.body)).toEqual({ proof: deviceProof, seats: ["sts_unsigned-one", "sts_unsigned-two"] });
    expect(seen.filter(({ path }) => /claim/.test(path))).toEqual([]);
    // The page hears this computer connected.
    expect(seen.filter((call) => call.path === "/api/device/hello")).toHaveLength(1);
  });

  it("signs in as one agent with --agent: its secret is saved, never the person's token, and every command trades it", async () => {
    const dir = home();
    const { helper } = await start(dir, { asAgent: "Grok Bot" });
    await helper();
    const saved = readCredentials(dir)!;
    expect([saved.name, saved.agent, saved.secret, saved.token]).toEqual(["Grok Bot", true, "str_grok-secret-0123456789abcdef", ""]);
    const env: NodeJS.ProcessEnv = {};
    await agentSignIn(env, Date.now(), dir);
    expect([env.STATION_AGENT_TOKEN, env.STATION_AGENT_NAME, env.STATION_RELAY_URL]).toEqual(["sta_grok-token-0123456789abcdef", "Grok Bot", relayUrl]);
    expect(readCredentials(dir, env)!.token).toBe("sta_grok-token-0123456789abcdef");
  });

  it("returns the link while the person decides, and the helper saves the sign-in after Approve", async () => {
    answer = "pending";
    const dir = home();
    const { started, helper } = await start(dir);
    expect(new URL(started.url).pathname).toBe("/cli/login");
    expect(waitingAt(dir)).toBe(started.url);
    // A command that does not wait for the person comes back at once.
    expect(await finishLogin(dir, 15_000, false)).toBeNull();
    expect(() => signedIn(dir)).toThrow(/after the person approves/);
    answer = "approved";
    await helper();
    const credentials = readCredentials(dir)!;
    // Station's own site is not saved, so a domain move reaches every sign-in.
    expect(credentials).not.toHaveProperty("webUrl");
    expect(credentials.name).toBe("Albert");
    expect(JSON.parse(seen.filter(({ path }) => path === "/api/device/token").at(-1)!.body).install_id).toBe(installId(dir));
    // The proof is gone once it is used.
    expect(readPending(dir)).toBeNull();
  });

  it("makes a seat that came in with no sign-in the person's who signs in", async () => {
    const dir = home();
    seen.length = 0;
    const { helper } = await start(dir, { claims: [{ roomId: "r1", key: "sts_seat-key" }] });
    await helper();
    expect(readCredentials(dir)?.token).toBe("stc_test-token-0123456789abcdef");
    // The seat's key goes with the sign-in; the relay claims it once the person approves.
    expect(JSON.parse(seen.filter(({ path }) => path === "/api/device/token").at(-1)!.body).seats).toEqual(["sts_seat-key"]);
    expect(seen.filter(({ path }) => path.startsWith("/r"))).toEqual([]);
  });

  it("a seat that joins while the link waits rides on the same link, and a newer login keeps both", async () => {
    answer = "pending";
    const dir = home();
    const first = await start(dir, { claims: [{ roomId: "r1", key: "sts_one" }] });
    expect(addClaim(dir, "http://elsewhere.local", { roomId: "r2", key: "sts_two" })).toBeNull();
    expect(addClaim(dir, relayUrl, { roomId: "r2", key: "sts_two" })).toBe(first.started.url);
    // The person runs station login themselves: the seats stay on the new link.
    const { helper } = await start(dir);
    expect(readPending(dir)?.claims).toEqual([{ roomId: "r1", key: "sts_one" }, { roomId: "r2", key: "sts_two" }]);
    seen.length = 0;
    answer = "approved";
    await Promise.all([first.helper(), helper()]);
    expect(JSON.parse(seen.filter(({ path }) => path === "/api/device/token").at(-1)!.body).seats).toEqual(["sts_one", "sts_two"]);
  });

  it("gives two seats that join at the same moment one link, so the link each agent hands its person signs the computer in", async () => {
    answer = "pending";
    numbered = 0;
    seen.length = 0;
    const dir = home();
    // Two joins with no sign-in, each finding no link waiting: both ask the relay for one before either saved its own.
    const [one, two] = await Promise.all([start(dir, { claims: [{ roomId: "r1", key: "sts_one" }] }), start(dir, { claims: [{ roomId: "r2", key: "sts_two" }] })]);
    expect(two.started.url).toBe(one.started.url);
    expect(waitingAt(dir)).toBe(one.started.url);
    expect(readPending(dir)?.claims?.map((claim) => claim.key).sort()).toEqual(["sts_one", "sts_two"]);
    // The one helper left polls for both seats; then the person approves.
    await expect.poll(() => seen.some(({ path, body }) => path === "/api/device/token" && body.includes("sts_one") && body.includes("sts_two")), { timeout: 10_000 }).toBe(true);
    seen.length = 0;
    answer = "approved";
    await Promise.all([one.helper(), two.helper()]);
    expect(readCredentials(dir)?.token).toBe("stc_test-token-0123456789abcdef");
    expect((JSON.parse(seen.filter(({ path }) => path === "/api/device/token").at(-1)!.body).seats as string[]).sort()).toEqual(["sts_one", "sts_two"]);
  });

  it("waits for another join that is saving its link at that moment, and rides on that link", async () => {
    answer = "pending";
    numbered = 0;
    seen.length = 0;
    const dir = home();
    // Another join is between its last look at login.json and its write: it holds the file's lock.
    const lock = `${files(dir).login}.lock`;
    writeFileSync(lock, "");
    // This join, a process of its own, asks the relay for a link for its seat meanwhile.
    const second = promisify(execFile)(process.execPath, ["--import", "tsx", join(import.meta.dirname, "fixtures/second_command.ts"), "join-link", dir, relayUrl, "sts_two"], { env: { ...process.env, HOME: dir, STATION_HOME: dir } });
    await expect.poll(() => seen.some(({ path }) => path === "/api/device/start"), { timeout: 45_000, interval: 50 }).toBe(true);
    // It has its own link now and is at the lock. The lock is still the other join's own, held a moment ago.
    utimesSync(lock, new Date(), new Date());
    await new Promise((resolve) => setTimeout(resolve, 500));
    // The other join saves its link, with a helper that is running (this test's process), and lets go.
    const first = { relayUrl, webUrl: DEFAULT_WEB, verifier: "first", label: "this computer", startedAt: Date.now(), pid: process.pid, url: `${DEFAULT_WEB}/cli/login?code=FIRST`, device: { proof: "first-proof", expires_at: new Date(Date.now() + 60_000).toISOString() }, claims: [{ roomId: "r1", key: "sts_one" }] };
    writeJson(files(dir).login, first);
    rmSync(lock);
    // One link for both seats, and it is the one that kept its helper.
    expect(JSON.parse((await second).stdout)).toEqual({ url: first.url });
    expect(readPending(dir)?.verifier).toBe("first");
    expect(readPending(dir)?.claims?.map((claim) => claim.key)).toEqual(["sts_one", "sts_two"]);
  }, 60_000);

  it("saves a website someone chose with --web, and --signup asks for the sign-up page", async () => {
    const dir = home();
    const { started, helper } = await start(dir, { webUrl: "http://web.local", signUp: true });
    expect(new URL(started.url).searchParams.get("signup")).toBe("1");
    await helper();
    expect(readCredentials(dir)!.webUrl).toBe("http://web.local");
  });

  it("lets the next command wait for a sign-in that is under way", async () => {
    answer = "pending";
    const dir = home();
    const { helper } = await start(dir);
    // Nobody has clicked Approve: a short wait comes back empty and the login keeps waiting.
    expect(await finishLogin(dir, 100)).toBeNull();
    expect(readPending(dir)).not.toBeNull();
    const waiting = finishLogin(dir, 5_000);
    answer = "approved";
    expect((await waiting)?.name).toBe("Albert");
    await helper();
  });

  it("says why a sign-in failed, once", async () => {
    answer = "declined";
    const dir = home();
    const { helper } = await start(dir);
    await helper();
    // One sentence, the helper's own: not wrapped in a second one.
    const declined = await finishLogin(dir, 100).then(() => "", (err: Error) => err.message);
    expect(declined).toMatch(/declined/i);
    expect(declined).toContain("station login");
    expect(declined).not.toContain(":");
    expect(readPending(dir)).toBeNull();
    expect(await finishLogin(dir, 100)).toBeNull();
  });

  it("says the link expired when nobody answered in time", async () => {
    answer = "pending";
    linkLasts = 300;
    const dir = home();
    const { helper } = await start(dir);
    await helper();
    const expired = await finishLogin(dir, 100).then(() => "", (err: Error) => err.message);
    expect(expired).toMatch(/expired/i);
    expect(expired).toContain("station login");
  });

  it("says Station could not be reached, not that the link expired, when the relay was down", async () => {
    answer = "down";
    linkLasts = 300;
    const dir = home();
    const { helper } = await start(dir);
    await helper();
    const down = await finishLogin(dir, 100).then(() => "", (err: Error) => err.message);
    expect(down).toMatch(/could not be reached/i);
    expect(down).toContain(relayUrl);
    expect(down).toContain("The relay is restarting.");
    expect(down).toContain("station login");
    expect(down).not.toMatch(/expired/i);
  });

  it("waits for a new login even when an older sign-in is saved", async () => {
    answer = "pending";
    const dir = home();
    writeJson(files(dir).credentials, { relayUrl, token: "stc_old", userId: "u0", name: "Someone else" });
    const { helper } = await start(dir);
    // Switching accounts: the old sign-in does not count as this login finishing.
    expect(await finishLogin(dir, 100)).toBeNull();
    answer = "approved";
    await helper();
    expect((await finishLogin(dir, 100))?.name).toBe("Albert");
  });

  it("saves nothing for a login that logout cancelled", async () => {
    answer = "pending";
    const dir = home();
    const { helper } = await start(dir);
    cancelLogin(dir);
    answer = "approved";
    await helper();
    expect(readCredentials(dir)).toBeNull();
    expect(readPending(dir)).toBeNull();
  });

  it("takes a login whose time is long over as over, whoever has its helper's process number now", async () => {
    const dir = home();
    // An unrelated process of this user: the helper was killed before it could clean up, and the system gave its number away.
    const other = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    await new Promise((resolve) => other.once("spawn", resolve));
    const signalled: [number, unknown][] = [];
    const real = process.kill.bind(process);
    // Nothing is really signalled here: only the asking whether a process is there goes through.
    const kill = vi.spyOn(process, "kill").mockImplementation((pid, signal) => (signal === 0 ? real(pid, 0) : (signalled.push([pid, signal]), true)));
    /** `pidStart`: when the helper said it started, as it writes it down; left out, the file is an older CLI's. */
    const left = (startedAt: number, pidStart?: string | null) => writeJson(files(dir).login, { relayUrl, webUrl: DEFAULT_WEB, verifier: "left-behind", label: "this computer", startedAt, pid: other.pid, ...(pidStart === undefined ? {} : { pidStart }), url: `${DEFAULT_WEB}/cli/login?code=OLD`, device: { proof: "old-proof", expires_at: new Date(startedAt + 10 * 60_000).toISOString() } });
    const anotherStart = "Mon Jan  1 00:00:00 2001";
    const twoHoursAgo = Date.now() - 2 * 60 * 60_000;
    try {
      left(twoHoursAgo);
      // No link is waiting, so a join starts a new one and no command is told to wait for the old one.
      expect(waitingAt(dir)).toBeNull();
      expect(addClaim(dir, relayUrl, { roomId: "r1", key: "sts_one" })).toBeNull();
      expect(await finishLogin(dir, 100)).toBeNull();
      expect(readPending(dir)).toBeNull();
      // station logout and a new station login leave that process alone.
      left(twoHoursAgo);
      cancelLogin(dir);
      left(twoHoursAgo);
      const { helper } = await start(dir);
      await helper();
      expect(signalled).toEqual([]);
      // Inside the link's time too, a process that only has the number is not the helper: it started at another time than the helper wrote down.
      left(Date.now(), anotherStart);
      expect(waitingAt(dir)).toBeNull();
      cancelLogin(dir);
      left(Date.now(), anotherStart);
      const again = await start(dir);
      await again.helper();
      expect(signalled).toEqual([]);
      // A file with no start written down (an older CLI's helper) proves nothing: no signal. Its helper ends by itself once the file is not its own.
      left(Date.now());
      cancelLogin(dir);
      expect(signalled).toEqual([]);
      // The helper itself, by its number and its start, is stopped as before.
      left(Date.now(), processStart(other.pid!));
      cancelLogin(dir);
      expect(signalled).toEqual([[other.pid, "SIGTERM"]]);
    } finally {
      kill.mockRestore();
      other.kill();
    }
  });

  it("guesses the person's browser is on another computer over ssh or on a Linux with no screen", () => {
    expect(elsewhere({}, "darwin")).toBe(false);
    expect(elsewhere({ DISPLAY: ":0" }, "linux")).toBe(false);
    expect(elsewhere({ WAYLAND_DISPLAY: "wayland-0" }, "linux")).toBe(false);
    expect(elsewhere({}, "linux")).toBe(true);
    expect(elsewhere({ SSH_CONNECTION: "10.0.0.1 1 10.0.0.2 22" }, "darwin")).toBe(true);
  });

  it("builds the link on the site the relay pairs with, unless a site is given", async () => {
    // The sandbox relay with no --web gave a station.site link: a sign-in that cannot finish.
    const asked = await start(home(), { webUrl: null });
    expect(new URL(asked.started.url).origin).toBe("http://web.sandbox");
    expect(asked.started.webUrl).toBe("http://web.sandbox");
    const given = await start(home(), { webUrl: "http://localhost:5180/" });
    expect(new URL(given.started.url).origin).toBe("http://localhost:5180");
    await Promise.all([asked.helper(), given.helper()]);
  });

  it("refuses a site from the relay that is more than a plain address", async () => {
    // The link reaches cmd on Windows (openBrowser): a relay must not put shell characters in it.
    for (const site of ['http://evil&calc.exe', 'https://web.local/path?x=1', 'file:///etc/passwd']) {
      const odd = createServer((_request, response) => response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ site })));
      await new Promise<void>((resolve) => odd.listen(0, "127.0.0.1", resolve));
      try {
        const err = await startLogin(home(), `http://127.0.0.1:${(odd.address() as { port: number }).port}`, null, false, () => {}).then(() => "", (e: Error) => e.message);
        expect(err).toMatch(/website/i);
        expect(err).toContain("--web");
      } finally {
        odd.close();
      }
    }
  });

  it("takes an IPv6 site from the relay", async () => {
    const v6 = createServer((_request, response) => response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ site: "http://[::1]:5180" })));
    await new Promise<void>((resolve) => v6.listen(0, "127.0.0.1", resolve));
    try {
      expect(await siteOf(`http://127.0.0.1:${(v6.address() as { port: number }).port}`)).toBe("http://[::1]:5180");
    } finally {
      v6.close();
    }
  });

  it("takes Station's own site from a relay that does not name one", async () => {
    const old = createServer((_request, response) => response.writeHead(404, { "Content-Type": "application/json" }).end("{}"));
    await new Promise<void>((resolve) => old.listen(0, "127.0.0.1", resolve));
    try {
      expect(await siteOf(`http://127.0.0.1:${(old.address() as { port: number }).port}`)).toBe(DEFAULT_WEB);
    } finally {
      old.close();
    }
  });

  it("names a computer the person cannot recognize as another computer", () => {
    expect(loginLabel("Alberts-MacBook.local", false)).toBe("Alberts-MacBook");
    expect(loginLabel("2b9d67d015d1", true)).toBe("another computer (2b9d67d015d1)");
  });
});
