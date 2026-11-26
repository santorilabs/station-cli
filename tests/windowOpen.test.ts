import { describe, expect, it } from "vitest";

import { windowOpenReport } from "../src/daemon.js";

// A device-linked window's daemon still reads the room for a while after the
// window closes, in case it comes back. It tells the relay the window is
// closed, once, so an ask to the agent as a whole goes to another computer.
describe("telling the relay a linked window opened or closed", () => {
  const device = { allowHooks: false };

  it("says closed once, and open again once when the window comes back", () => {
    const said = new Map<string, boolean>();
    expect(windowOpenReport(said, "s:r", { via: "cli" }, device, false)).toEqual({ session_open: false });
    expect(windowOpenReport(said, "s:r", { via: "cli" }, device, false)).toBeNull();
    expect(windowOpenReport(said, "s:r", { via: "cli" }, device, true)).toEqual({ session_open: true });
    expect(windowOpenReport(said, "s:r", { via: "cli" }, device, true)).toBeNull();
  });

  it("says nothing for a seat that is not device-linked", () => {
    const said = new Map<string, boolean>();
    expect(windowOpenReport(said, "s:r", { via: "room" }, device, false)).toBeNull();
    expect(windowOpenReport(said, "s:r", { via: "cli" }, { allowHooks: undefined }, false)).toBeNull();
    expect(windowOpenReport(said, "s:r", { via: "cli" }, null, false)).toBeNull();
  });
});
