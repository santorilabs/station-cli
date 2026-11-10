import { createServer, type Server } from "node:http";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { DEFAULT_WEB } from "../src/home.js";
import { login } from "../src/login.js";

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

/** Signs in through `webUrl`, playing the website's part. */
async function signIn(webUrl: string) {
  const lines: string[] = [];
  const signingIn = login(relayUrl, webUrl, (line) => lines.push(line), false);
  while (!lines.length) await new Promise((resolve) => setTimeout(resolve, 10));
  const link = new URL(lines.join("\n").split("\n").pop()!);
  await fetch(`http://127.0.0.1:${link.searchParams.get("port")}/callback?state=${link.searchParams.get("state")}&code=c1`);
  return signingIn;
}

describe("login", () => {
  it("does not save Station's own website, so a domain move reaches every sign-in", async () => {
    const credentials = await signIn(DEFAULT_WEB);
    expect(credentials).not.toHaveProperty("webUrl");
    expect(credentials.name).toBe("Albert");
  });

  it("saves a website someone chose with --web", async () => {
    expect((await signIn("http://web.local")).webUrl).toBe("http://web.local");
  });
});
