// Every call the CLI makes says who is calling in its User-Agent: a CLI
// command, `station mcp` and the app hosting it, or the daemon, and which
// agent runs it. The relay reads the same examples (its log.test.ts).
import { existsSync, readFileSync } from "node:fs";

import { afterEach, describe, expect, it, vi } from "vitest";

import { VERSION } from "../src/self.js";

const FIXTURE = new URL("./fixtures/station-user-agents.json", import.meta.url);
const MONOREPO_SHARED = new URL("../../../docs/station-user-agents.json", import.meta.url);
const EXAMPLES = JSON.parse(readFileSync(FIXTURE, "utf8")) as {
  about: string;
  caller: { mode: "cli" | "mcp" | "daemon"; command?: string; host?: string };
  harness: string;
  agent: string | null;
  ua: string;
}[];

async function callerFor(harness: string, agent: string | null) {
  vi.doMock("../src/sessions.js", () => ({ callingAgent: () => ({ harness }), agentProgram: () => agent }));
  return import("../src/caller.js");
}

describe("userAgent", () => {
  afterEach(() => vi.resetModules());

  for (const example of EXAMPLES) {
    it(example.about, async () => {
      const { setCaller, userAgent } = await callerFor(example.harness, example.agent);
      setCaller(example.caller);
      expect(userAgent()).toBe(example.ua.replace("VERSION", VERSION));
    });
  }

  it("is set on calls made through fetchAsCaller, keeping the other headers", async () => {
    const { setCaller, fetchAsCaller } = await callerFor("codex", null);
    setCaller({ mode: "cli", command: "say" });
    const seen = vi.fn(async (_url: unknown, init?: RequestInit) => new Response(JSON.stringify(Object.fromEntries(new Headers(init?.headers)))));
    vi.stubGlobal("fetch", seen);
    const headers = await (await fetchAsCaller("http://relay", { headers: { Authorization: "Bearer x" } })).json();
    vi.unstubAllGlobals();
    expect(headers).toMatchObject({ authorization: "Bearer x", "user-agent": `station-cli/${VERSION} (cmd say; harness codex)` });
  });

  if (existsSync(MONOREPO_SHARED)) {
    it("matches the shared monorepo User-Agent examples", () => {
      expect(readFileSync(FIXTURE, "utf8")).toBe(readFileSync(MONOREPO_SHARED, "utf8"));
    });
  }
});
