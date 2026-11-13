import { mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { DEFAULT_WEB, files, readCredentials, writeJson } from "../src/home.js";
import { cancelLogin, finishLogin, readPending, runHelper, startLogin, waitingAt } from "../src/login.js";

let relay: Server;
let relayUrl = "";

beforeAll(async () => {
  relay = createServer((request, response) => {
    response.writeHead(request.url === "/cli/token" ? 200 : 404, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ token: "stc_test-token-0123456789abcdef", user_id: "u1", name: "Albert" }));
  });
  await new Promise<void>((resolve) => relay.listen(0, "127.0.0.1", resolve));
  relayUrl = `http://127.0.0.1:${(relay.address() as { port: number }).port}`;
});

afterAll(() => relay.close());

const home = () => mkdtempSync(join(tmpdir(), "station-login-"));

/** Starts a login with the helper in this process, the way `station login`
 * starts it in its own. */
async function start(dir: string, webUrl: string, signUp = false) {
  let helper: Promise<void> = Promise.resolve();
  const started = await startLogin(dir, relayUrl, webUrl, signUp, (h) => {
    helper = runHelper(h, 5_000);
  });
  return { started, helper: () => helper };
}

/** Plays the website's part: the browser comes back to the helper with a code. */
async function connect(url: string) {
  const link = new URL(url);
  const back = new URLSearchParams(link.pathname === "/signup" ? link.searchParams.get("next")!.split("?")[1] : link.search);
  await fetch(`http://127.0.0.1:${back.get("port")}/callback?state=${back.get("state")}&code=c1`);
}

describe("login", () => {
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
    await expect(finishLogin(dir, 100)).rejects.toThrow("did not ask for");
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
});
