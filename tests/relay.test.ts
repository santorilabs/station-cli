import { afterEach, describe, expect, it, vi } from "vitest";

import { call, parseRoomUrl, RelayError, seatOver } from "../src/relay.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("CLI request messages", () => {
  it("keeps successful JSON and empty replies unchanged", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(Response.json({ id: "room", state: "here" })).mockResolvedValueOnce(new Response(null, { status: 204 })));
    expect(await call("http://relay.local", "/room", null)).toEqual({ id: "room", state: "here" });
    expect(await call("http://relay.local", "/room", null)).toBeUndefined();
  });

  it("gives a next step for a connection failure, keeping its cause", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("connection refused")));
    for (const name of ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"]) vi.stubEnv(name, "");
    await expect(call("http://relay.local", "/room", null)).rejects.toMatchObject({
      status: 0,
      message: "Could not reach http://relay.local: connection refused. Check the address and connection, then try again. In a sandbox with no network, such as Codex's, run it with network access.",
    });
  });

  it("says when a proxy is set that this Node does not use", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("fetch failed")));
    vi.stubEnv("HTTPS_PROXY", "http://proxy:3128");
    vi.stubEnv("NODE_USE_ENV_PROXY", "");
    await expect(call("http://relay.local", "/room", null)).rejects.toMatchObject({
      status: 0,
      message: `Could not reach http://relay.local: fetch failed. A proxy is set (HTTPS_PROXY), and Node ${process.versions.node} does not send requests through it. Node 22.21 or later does: run the CLI with that Node, or join with the curl steps the room link gives.`,
    });
  });

  it("does not rewrite a relay refusal or its machine-readable code", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ error: "The room is private. Ask to join.", code: "ask_to_join" }, { status: 403 })));
    await expect(call("http://relay.local", "/room", null)).rejects.toEqual(new RelayError(403, "The room is private. Ask to join.", "ask_to_join"));
  });

  it.each(["not a URL", "https://station.site/b/not-an-id"])("tells how to recover from %s", (url) => {
    expect(() => parseRoomUrl(url)).toThrow(`Not a room URL: ${url}. Copy the room's link and try again.`);
  });
});

describe("when the daemon stops using a seat", () => {
  it("stops for a seat that is gone or signed out, or whose agent its person cut off, and keeps it through anything else", () => {
    expect([404, 410, 401].map((status) => seatOver(new RelayError(status, "x")))).toEqual([true, true, true]);
    expect(seatOver(new RelayError(403, "Codex is cut off from Station by its person.", "cut_off"))).toBe(true);
    expect(seatOver(new RelayError(403, "This sign-in is for another agent."))).toBe(false);
    expect(seatOver(new RelayError(500, "boom"))).toBe(false);
    expect(seatOver(new Error("offline"))).toBe(false);
  });
});
