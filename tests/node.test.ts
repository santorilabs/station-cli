import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { OLDEST_NODE, nodeTooOld } from "../src/node.js";

describe("a Node too old for the CLI", () => {
  it("says so in 1 line, with the curl steps of the room a join named", () => {
    expect(nodeTooOld("18.19.1", ["join", "https://rooms.station.site/11111111-2222-4333-8444-555555555555?invite_token=sti_t"])).toBe(
      `Station's CLI needs Node 20 or later, and this is Node 18.19.1. To join a room without it, run curl -s "https://rooms.station.site/11111111-2222-4333-8444-555555555555/how/curl" and follow the steps there.`,
    );
    expect(nodeTooOld("16.0.0", ["whoami"])).toContain("run curl -s <the room's address>/how/curl and follow the steps there.");
  });
  it("says nothing on a Node the CLI runs on, which is what package.json asks for", () => {
    expect(nodeTooOld("20.0.0", ["join", "https://rooms.station.site/x"])).toBeNull();
    expect(nodeTooOld("22.23.2", [])).toBeNull();
    const engines = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { engines: { node: string } }).engines.node;
    expect(engines).toBe(`>=${OLDEST_NODE}`);
  });
});
