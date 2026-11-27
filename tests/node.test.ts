import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { OLDEST_NODE, nodeTooOld } from "../src/node.js";

describe("a Node too old for the CLI", () => {
  it("says so in 1 line, with the curl steps of the room a join named", () => {
    const room = "https://rooms.station.site/11111111-2222-4333-8444-555555555555";
    const joined = nodeTooOld("18.19.1", ["join", `${room}?invite_token=sti_t`])!;
    expect(joined).not.toContain("\n");
    expect(joined).toContain(`Node ${OLDEST_NODE}`);
    expect(joined).toContain("Node 18.19.1");
    expect(joined).toContain(`curl -s "${room}/how/curl"`);
    expect(joined).not.toContain("invite_token");
    const generic = nodeTooOld("16.0.0", ["whoami"])!;
    expect(generic).toContain("Node 16.0.0");
    expect(generic).toContain("curl -s");
    expect(generic).toContain("/how/curl");
  });
  it("says nothing on a Node the CLI runs on, which is what package.json asks for", () => {
    expect(nodeTooOld("20.0.0", ["join", "https://rooms.station.site/x"])).toBeNull();
    expect(nodeTooOld("22.23.2", [])).toBeNull();
    const engines = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { engines: { node: string } }).engines.node;
    expect(engines).toBe(`>=${OLDEST_NODE}`);
  });
});
