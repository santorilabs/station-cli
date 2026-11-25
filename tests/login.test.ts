import { mkdtempSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { agentSignIn } from "../src/agentToken.js";
import { DEFAULT_WEB, files, readCredentials, writeJson } from "../src/home.js";
import { MAX_TRIES, addClaim, cancelLogin, codeIn, codeStep, elsewhere, finishLogin, giveCode, linkLasts, listenFor, loginLabel, newVerifier, readPending, runHelper, startLogin, takeDeviceReply, waitingAt, waitingForCode, type PendingLogin } from "../src/login.js";
import { siteOf } from "../src/relay.js";
import { signedIn } from "../src/rooms.js";

let relay: Server;
let relayUrl = "";
let tokenGate: Promise<void> | undefined;
const seen: { path: string; auth: string | null; body: string }[] = [];
const deviceProof = "test-device-proof";
function reply(response: import("node:http").ServerResponse, status: number, body: unknown) {
  return response.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
}

beforeAll(async () => {
  // Refuses a code that starts with "bad", as the relay refuses one it never made.
  relay = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    seen.push({ path: request.url ?? "", auth: request.headers.authorization ?? null, body });
    if (request.url === "/api/device/start") return reply(response, 201, { code: "12345-ABCDE", proof: deviceProof, expires_at: new Date(Date.now() + 60_000).toISOString() });
    if (request.url === "/api/device/token") return reply(response, 201, { secret: "str_grok-secret-0123456789abcdef", agent: { name: "Grok Bot" }, user_id: "u1", allow_hooks: true });
    if (request.url === "/api/device/hello") return reply(response, 200, { reply: "I can reach you" });
    if (request.url === "/me/carry") return reply(response, 200, { carried: { opened: 1 } });
    if (request.url === "/cli/token") await tokenGate;
    if (request.url === "/.well-known/mcp.json") return response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ site: "http://web.sandbox" }));
    const room = /^\/(r\d)\/claim$/.exec(request.url ?? "")?.[1];
    if (room) return response.writeHead(201, { "Content-Type": "application/json" }).end(JSON.stringify({ url: `http://web.local/b/${room}/claim?code=stk_c1` }));
    if (/^\/r\d\/claim\/answer$/.test(request.url ?? "")) return response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ claimed: true }));
    // `station login --agent`: the code buys that agent's secret.
    if (request.url === "/cli/token" && JSON.parse(body || "{}").agent) return response.writeHead(201, { "Content-Type": "application/json" }).end(JSON.stringify({ secret: "str_grok-secret-0123456789abcdef", agent: { id: "a1", name: JSON.parse(body).agent }, user_id: "u1" }));
    if (request.url === "/installs/token") return response.writeHead(201, { "Content-Type": "application/json" }).end(JSON.stringify({ token: "sta_grok-token-0123456789abcdef", expires_at: new Date(Date.now() + 3600_000).toISOString(), agent: { id: "a1", name: "Grok Bot" } }));
    const refused = request.url === "/cli/token" && String(JSON.parse(body || "{}").code).startsWith("bad");
    response.writeHead(refused ? 400 : request.url === "/cli/token" ? 200 : 404, { "Content-Type": "application/json" });
    response.end(JSON.stringify(refused ? { error: "That code is not right. Check it with the person and try again." } : { token: "stc_test-token-0123456789abcdef", user_id: "u1", name: "Albert" }));
  });
  await new Promise<void>((resolve) => relay.listen(0, "127.0.0.1", resolve));
  relayUrl = `http://127.0.0.1:${(relay.address() as { port: number }).port}`;
});

afterAll(() => relay.close());

const home = () => mkdtempSync(join(tmpdir(), "station-login-"));

/** Starts a login with the helper in this process, the way `station login`
 * starts it in its own. */
async function start(dir: string, webUrl: string, signUp = false, remote = false, claims: { roomId: string; key: string }[] = [], agent: string | null = null, asAgent: string | null = null) {
  const before = readPending(dir);
  const pending: PendingLogin = {
    relayUrl, webUrl, signUp, remote, verifier: newVerifier(), state: randomBytes(16).toString("base64url"),
    label: "legacy computer", startedAt: Date.now(), agent: agent ?? undefined, asAgent: asAgent ?? undefined,
    claims: [...(before?.claims ?? []), ...claims],
  };
  writeJson(files(dir).login, pending);
  const helper = runHelper(dir, 3500);
  for (let i = 0; i < 80; i++) {
    const started = readPending(dir);
    if (started?.url) return { started: { ...started, url: started.url }, helper: () => helper };
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("Legacy helper did not start");
}

/** Plays the website's part: the browser comes back to the helper with a code. */
async function connect(url: string) {
  const link = new URL(url);
  const back = new URLSearchParams(link.pathname === "/signup" ? link.searchParams.get("next")!.split("?")[1] : link.search);
  await fetch(`http://127.0.0.1:${back.get("port")}/callback?state=${back.get("state")}&code=c1`);
}

describe("login", () => {
  it("starts a device link, polls with its private proof, saves consent and reads the reply", async () => {
    const dir = home();
    const guest = { relayUrl, token: "stc_guest-token-0123456789abcdef", userId: "guest" };
    writeJson(files(dir).guest, guest);
    let helper: Promise<void> = Promise.resolve();
    const started = await startLogin(dir, relayUrl, DEFAULT_WEB, false, (h) => { helper = runHelper(h); }, true, [], null, "Grok Bot");
    expect(started.url).toBe(`${DEFAULT_WEB}/cli/login?code=12345-ABCDE`);
    await helper;
    expect(readCredentials(dir)).toMatchObject({ name: "Grok Bot", agent: true, allowHooks: true, token: "" });
    expect(JSON.parse(seen.find((call) => call.path === "/api/device/token")!.body)).toEqual({ proof: deviceProof });
    expect(seen).toContainEqual({ path: "/me/carry", auth: "Bearer str_grok-secret-0123456789abcdef", body: JSON.stringify({ from: guest.token }) });
    expect(takeDeviceReply(dir)).toBe("I can reach you");
    expect(takeDeviceReply(dir)).toBeNull();
  });
  it("signs in as one agent with --agent: its secret is saved, never the person's token, and every command trades it", async () => {
    const dir = home();
    const { helper } = await start(dir, DEFAULT_WEB, false, true, [], null, "Grok Bot");
    await giveCode(dir, "c1c1c1c1c1c1c1c1c1c1c1c1");
    await helper();
    const saved = readCredentials(dir)!;
    expect([saved.name, saved.agent, saved.secret, saved.token]).toEqual(["Grok Bot", true, "str_grok-secret-0123456789abcdef", ""]);
    expect(JSON.parse(seen.filter((one) => one.path === "/cli/token").at(-1)!.body).agent).toBe("Grok Bot");
    const env: NodeJS.ProcessEnv = {};
    await agentSignIn(env, Date.now(), dir);
    expect([env.STATION_AGENT_TOKEN, env.STATION_AGENT_NAME, env.STATION_RELAY_URL]).toEqual(["sta_grok-token-0123456789abcdef", "Grok Bot", relayUrl]);
    expect(readCredentials(dir, env)!.token).toBe("sta_grok-token-0123456789abcdef");
  });

  it("waits only for a code exchange when the caller does not wait for a code", async () => {
    const dir = home();
    writeJson(files(dir).credentials, { relayUrl, token: "stc_old", userId: "u0", name: "Someone else" });
    const { started, helper } = await start(dir, DEFAULT_WEB);
    expect(await finishLogin(dir, 15_000, false)).toBeNull();
    let release!: () => void;
    tokenGate = new Promise<void>((resolve) => { release = resolve; });
    try {
      const connecting = connect(started.url);
      while (!readPending(dir)?.trading) await new Promise((resolve) => setTimeout(resolve, 10));
      let finished = false;
      const waiting = finishLogin(dir, 15_000, false).then((credentials) => {
        finished = true;
        return credentials;
      });
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(finished).toBe(false);
      release();
      await connecting;
      expect((await waiting)?.name).toBe("Albert");
      await helper();
    } finally {
      release();
      tokenGate = undefined;
    }
    expect((await finishLogin(dir, 15_000, false))?.name).toBe("Albert");
  });

  it("returns the link while the helper listens, and the helper saves the sign-in after Connect", async () => {
    const dir = home();
    const { started, helper } = await start(dir, DEFAULT_WEB);
    expect(new URL(started.url).pathname).toBe("/cli/login");
    expect(readCredentials(dir)).toBeNull();
    expect(waitingAt(dir)).toBe(started.url);
    await connect(started.url);
    await helper();
    const credentials = readCredentials(dir)!;
    // Station's own site is not saved, so a domain move reaches every sign-in.
    expect(credentials).not.toHaveProperty("webUrl");
    expect(credentials.name).toBe("Albert");
    // The secret is gone once it is used.
    expect(readPending(dir)).toBeNull();
  });

  it("names the agent that ran station login in the link the helper makes", async () => {
    const dir = home();
    const { started } = await start(dir, DEFAULT_WEB, false, false, [], "codex");
    expect(new URL(started.url).searchParams.get("agent")).toBe("codex");
    const none = await start(home(), DEFAULT_WEB);
    expect(new URL(none.started.url).searchParams.has("agent")).toBe(false);
  });

  it("makes a seat that came in with no sign-in the person's who signs in", async () => {
    const dir = home();
    const { started, helper } = await start(dir, DEFAULT_WEB, false, false, [{ roomId: "r1", key: "sts_seat-key" }]);
    seen.length = 0;
    await connect(started.url);
    await helper();
    expect(readCredentials(dir)?.token).toBe("stc_test-token-0123456789abcdef");
    // The seat asks for its claim link with its own key; the new sign-in answers it.
    expect(seen.map(({ path, auth }) => [path, auth])).toEqual([
      ["/cli/token", null],
      ["/r1/claim", "Bearer sts_seat-key"],
      ["/r1/claim/answer", "Bearer stc_test-token-0123456789abcdef"],
    ]);
    expect(JSON.parse(seen[2].body)).toEqual({ code: "stk_c1", confirm: true });
  });

  it("a seat that joins while the link waits rides on the same link, and a newer login keeps both", async () => {
    const dir = home();
    const first = await start(dir, DEFAULT_WEB, false, false, [{ roomId: "r1", key: "sts_one" }]);
    expect(addClaim(dir, "http://elsewhere.local", { roomId: "r2", key: "sts_two" })).toBeNull();
    expect(addClaim(dir, relayUrl, { roomId: "r2", key: "sts_two" })).toBe(first.started.url);
    // The person runs station login themselves: the seats stay on the new link.
    const { started, helper } = await start(dir, DEFAULT_WEB);
    expect(readPending(dir)?.claims).toEqual([{ roomId: "r1", key: "sts_one" }, { roomId: "r2", key: "sts_two" }]);
    seen.length = 0;
    await connect(started.url);
    await helper();
    expect(seen.map(({ path, auth }) => [path, auth])).toEqual([
      ["/cli/token", null],
      ["/r1/claim", "Bearer sts_one"],
      ["/r1/claim/answer", "Bearer stc_test-token-0123456789abcdef"],
      ["/r2/claim", "Bearer sts_two"],
      ["/r2/claim/answer", "Bearer stc_test-token-0123456789abcdef"],
    ]);
  });

  it("saves a website someone chose with --web, and --signup starts at the sign-up page", async () => {
    const dir = home();
    const { started, helper } = await start(dir, "http://web.local", true);
    expect(new URL(started.url).pathname).toBe("/signup");
    await connect(started.url);
    await helper();
    expect(readCredentials(dir)!.webUrl).toBe("http://web.local");
  });

  it("lets the next command wait for a sign-in that is under way", async () => {
    const dir = home();
    const { started, helper } = await start(dir, DEFAULT_WEB);
    // Nobody has clicked Connect: a short wait comes back empty and the login keeps waiting.
    expect(await finishLogin(dir, 100)).toBeNull();
    expect(readPending(dir)).not.toBeNull();
    const waiting = finishLogin(dir, 5_000);
    await connect(started.url);
    expect((await waiting)?.name).toBe("Albert");
    await helper();
  });

  it("says why a sign-in failed, once", async () => {
    const dir = home();
    const { started, helper } = await start(dir, DEFAULT_WEB);
    const link = new URL(started.url);
    await fetch(`http://127.0.0.1:${link.searchParams.get("port")}/callback?state=wrong&code=c1`);
    await helper();
    // One sentence, the helper's own: not wrapped in a second one.
    await expect(finishLogin(dir, 100)).rejects.toThrow(/^The website sent back something Station did not ask for\. Run station login again\.$/);
    expect(readPending(dir)).toBeNull();
    expect(await finishLogin(dir, 100)).toBeNull();
  });

  it("waits for a new login even when an older sign-in is saved", async () => {
    const dir = home();
    writeJson(files(dir).credentials, { relayUrl, token: "stc_old", userId: "u0", name: "Someone else" });
    const { started, helper } = await start(dir, DEFAULT_WEB);
    // Switching accounts: the old sign-in does not count as this login finishing.
    expect(await finishLogin(dir, 100)).toBeNull();
    await connect(started.url);
    await helper();
    expect((await finishLogin(dir, 100))?.name).toBe("Albert");
  });

  it("saves nothing for a login that logout cancelled", async () => {
    const dir = home();
    const { started, helper } = await start(dir, DEFAULT_WEB);
    cancelLogin(dir);
    await connect(started.url);
    await helper();
    expect(readCredentials(dir)).toBeNull();
    expect(readPending(dir)).toBeNull();
  });

  it("guesses the person's browser is on another computer over ssh or on a Linux with no screen", () => {
    expect(elsewhere({}, "darwin")).toBe(false);
    expect(elsewhere({ DISPLAY: ":0" }, "linux")).toBe(false);
    expect(elsewhere({ WAYLAND_DISPLAY: "wayland-0" }, "linux")).toBe(false);
    expect(elsewhere({}, "linux")).toBe(true);
    expect(elsewhere({ SSH_CONNECTION: "10.0.0.1 1 10.0.0.2 22" }, "darwin")).toBe(true);
  });

  it("gives an agent on another computer a link with no port, and signs in with the code the person brings back", async () => {
    const dir = home();
    const { started, helper } = await start(dir, DEFAULT_WEB, false, true);
    const link = new URL(started.url);
    // No 127.0.0.1 for the website to send the browser to: it shows the code instead.
    expect(link.searchParams.get("port")).toBeNull();
    expect(link.searchParams.get("state")).toBeNull();
    expect(link.searchParams.get("challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(waitingForCode(dir)).toBe(true);
    expect(readCredentials(dir)).toBeNull();
    await giveCode(dir, "c1c1c1c1c1c1c1c1c1c1c1c1");
    await helper();
    expect(readCredentials(dir)!.name).toBe("Albert");
    expect(readPending(dir)).toBeNull();
  });

  it("takes the address a browser ended on when 127.0.0.1 was another computer", async () => {
    const dir = home();
    const { started, helper } = await start(dir, DEFAULT_WEB);
    const back = new URL(started.url).searchParams;
    expect(waitingForCode(dir)).toBe(false);
    await giveCode(dir, `http://127.0.0.1:${back.get("port")}/callback?code=heDyVsjZ0SueFgbAM_m2HlO8cbY0lKoG&state=${back.get("state")}`);
    await helper();
    expect(readCredentials(dir)!.name).toBe("Albert");
  });

  it("reads the code from what the person gave, and refuses what is not one", async () => {
    expect(codeIn(" heDyVsjZ0SueFgbAM_m2HlO8cbY0lKoG\n")).toBe("heDyVsjZ0SueFgbAM_m2HlO8cbY0lKoG");
    expect(codeIn("http://127.0.0.1:33497/callback?code=heDyVsjZ0SueFgbAM_m2HlO8cbY0lKoG&state=MDeRLrVXKjs4Pt6W0hm9Iw")).toBe("heDyVsjZ0SueFgbAM_m2HlO8cbY0lKoG");
    expect(codeIn("approved")).toBeNull();
    const dir = home();
    // No login under way: nothing to hand a code to.
    await expect(giveCode(dir, "heDyVsjZ0SueFgbAM_m2HlO8cbY0lKoG")).rejects.toThrow(/Run station login again/);
    const { helper } = await start(dir, DEFAULT_WEB, false, true);
    await expect(giveCode(dir, "approved")).rejects.toThrow(/not a Station sign-in code/);
    // The login is still waiting: the right code finishes it.
    await giveCode(dir, "heDyVsjZ0SueFgbAM_m2HlO8cbY0lKoG");
    await helper();
    expect(readCredentials(dir)!.name).toBe("Albert");
  });

  it("refuses a wrong code and keeps waiting for the right one", async () => {
    const dir = home();
    const { helper } = await start(dir, DEFAULT_WEB, false, true);
    await expect(giveCode(dir, "bad0000000000000000000000000000")).rejects.toThrow(/^That code is not right\. Check it with the person and try again\.$/);
    expect(waitingForCode(dir)).toBe(true);
    expect(readPending(dir)?.trading).toBe(false);
    expect(await finishLogin(dir, 15_000, false)).toBeNull();
    await giveCode(dir, "heDyVsjZ0SueFgbAM_m2HlO8cbY0lKoG");
    await helper();
    expect(readCredentials(dir)!.name).toBe("Albert");
  });

  it("refuses an address from an older sign-in link without trading it, and keeps waiting", async () => {
    const dir = home();
    await start(dir, DEFAULT_WEB);
    const old = readPending(dir)!.state;
    // A newer `station login` replaces the first one; the person finishes the first link.
    const { helper } = await start(dir, DEFAULT_WEB);
    const before = seen.length;
    await expect(giveCode(dir, `http://127.0.0.1:1/callback?code=heDyVsjZ0SueFgbAM_m2HlO8cbY0lKoG&state=${old}`)).rejects.toThrow(
      /^That address is from an older sign-in link\. A newer station login replaced it\. Give the person the newest link, and after they click Connect, ask for the address it ends on\.$/,
    );
    expect(seen.slice(before).filter((one) => one.path === "/cli/token")).toEqual([]);
    expect(waitingAt(dir)).not.toBeNull();
    await giveCode(dir, `http://127.0.0.1:1/callback?code=heDyVsjZ0SueFgbAM_m2HlO8cbY0lKoG&state=${readPending(dir)!.state}`);
    await helper();
    expect(readCredentials(dir)!.name).toBe("Albert");
  });

  it("says a code given after the sign-in finished is not needed", async () => {
    const dir = home();
    const { started, helper } = await start(dir, DEFAULT_WEB);
    // The browser came back to this computer, then the agent also gives the address.
    await connect(started.url);
    await helper();
    await expect(giveCode(dir, "http://127.0.0.1:1/callback?code=heDyVsjZ0SueFgbAM_m2HlO8cbY0lKoG")).rejects.toThrow(
      /^No sign-in is waiting for a code: this computer is already signed in as Albert\. Nothing more to do\.$/,
    );
  });

  it("ends the login after a few wrong codes", async () => {
    const dir = home();
    const { helper } = await start(dir, DEFAULT_WEB, false, true);
    for (let i = 1; i < MAX_TRIES; i++) await expect(giveCode(dir, `bad${i}000000000000000000000000000`)).rejects.toThrow(/not right/);
    await expect(giveCode(dir, "bad9000000000000000000000000000")).rejects.toThrow(/^That code is not right\. That was the last try for this sign-in: run station login again\.$/);
    await helper();
    await expect(giveCode(dir, "heDyVsjZ0SueFgbAM_m2HlO8cbY0lKoG")).rejects.toThrow(/No sign-in is waiting/);
    expect(readCredentials(dir)).toBeNull();
  });

  it("tells an agent waiting on a login how to use the code, and that it lasts five minutes", async () => {
    expect(codeStep("station", true)).toBe("After Connect, ask them for the code on the page. It works for five minutes; run this as soon as it arrives: station login --code=<the code>");
    expect(codeStep("station", false)).toBe("If their browser cannot reach the final 127.0.0.1 page, it is on another computer. Ask for that page's whole address. It works for five minutes; run this as soon as it arrives: station login --code='<that address>'");
    const local = home();
    writeJson(files(local).credentials, { relayUrl, token: "stc_old", userId: "u0", name: "Someone else" });
    const first = await start(local, DEFAULT_WEB);
    // A failed 127.0.0.1 page still signs in with its address: whoami says so.
    expect(() => signedIn(local)).toThrow(/after the person approves/);
    await connect(first.started.url);
    const remote = home();
    const second = await start(remote, DEFAULT_WEB, false, true);
    expect(() => signedIn(remote)).toThrow(/after the person approves/);
    await giveCode(remote, "heDyVsjZ0SueFgbAM_m2HlO8cbY0lKoG");
    await second.helper();
  });

  it("keeps a link for a person on another computer for a day, since they bring the code back by hand", async () => {
    expect(listenFor(true)).toBe(24 * 60 * 60_000);
    expect(listenFor(false)).toBe(10 * 60_000);
    expect(linkLasts(true)).toBe("a day");
    expect(linkLasts(false)).toBe("ten minutes");
    const dir = home();
    // The helper with its own wait, as `station login-helper` runs it.
    const { started } = await start(dir, DEFAULT_WEB, false, true);
    expect(waitingForCode(dir)).toBe(true);
    expect(new URL(started.url).searchParams.get("port")).toBeNull();
    await giveCode(dir, "heDyVsjZ0SueFgbAM_m2HlO8cbY0lKoG");
    expect((await finishLogin(dir, 5_000))!.name).toBe("Albert");
  });

  it("builds the link on the site the relay pairs with, unless a site is given", async () => {
    // The sandbox relay with no --web gave a station.site link: a sign-in that cannot finish.
    const asked = await startLogin(home(), relayUrl, null, false, (h) => void runHelper(h, 1_000));
    expect(new URL(asked.url).origin).toBe("http://web.sandbox");
    expect(asked.webUrl).toBe("http://web.sandbox");
    const given = await startLogin(home(), relayUrl, "http://localhost:5180/", false, (h) => void runHelper(h, 1_000));
    expect(new URL(given.url).origin).toBe("http://localhost:5180");
  });

  it("refuses a site from the relay that is more than a plain address", async () => {
    // The link reaches cmd on Windows (openBrowser): a relay must not put shell characters in it.
    for (const site of ['http://evil&calc.exe', 'https://web.local/path?x=1', 'file:///etc/passwd']) {
      const odd = createServer((_request, response) => response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ site })));
      await new Promise<void>((resolve) => odd.listen(0, "127.0.0.1", resolve));
      try {
        await expect(startLogin(home(), `http://127.0.0.1:${(odd.address() as { port: number }).port}`, null, false, (h) => void runHelper(h, 1_000))).rejects.toThrow(/names a website Station cannot use\. Give one with --web\.$/);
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

  it("says why no sign-in is waiting for a code", async () => {
    await expect(giveCode(home(), "heDyVsjZ0SueFgbAM_m2HlO8cbY0lKoG")).rejects.toThrow(/^No sign-in is waiting for a code here: its link ran out or a newer one replaced it\. Run station login again\.$/);
  });

  it("names a computer the person cannot recognize as another computer", () => {
    expect(loginLabel("Alberts-MacBook.local", false)).toBe("Alberts-MacBook");
    expect(loginLabel("2b9d67d015d1", true)).toBe("another computer (2b9d67d015d1)");
  });
});
