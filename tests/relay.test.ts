import { afterEach, describe, expect, it, vi } from "vitest";

import { call, parseRoomUrl, RelayError } from "../src/relay.js";

afterEach(() => vi.unstubAllGlobals());

describe("CLI request messages", () => {
  it("keeps successful JSON and empty replies unchanged", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(Response.json({ id: "room", state: "here" })).mockResolvedValueOnce(new Response(null, { status: 204 })));
    expect(await call("http://relay.local", "/room", null)).toEqual({ id: "room", state: "here" });
    expect(await call("http://relay.local", "/room", null)).toBeUndefined();
  });

  it("gives a next step for a connection failure, keeping its cause", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("connection refused")));
    await expect(call("http://relay.local", "/room", null)).rejects.toMatchObject({
      status: 0,
      message: "Could not reach http://relay.local: connection refused. Check the address and connection, then try again.",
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
