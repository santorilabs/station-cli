import { describe, expect, it } from "vitest";

import { wantsProxy } from "../src/proxy.js";

// Node's fetch uses HTTPS_PROXY only when NODE_USE_ENV_PROXY was set as it
// started, so the CLI starts itself again with it (proxy.ts).
describe("the proxy", () => {
  it("starts again with NODE_USE_ENV_PROXY when a proxy is set and this Node can use it", () => {
    expect(wantsProxy({ HTTPS_PROXY: "http://proxy:3128" }, "22.21.0")).toBe(true);
    expect(wantsProxy({ http_proxy: "http://proxy:3128" }, "24.1.0")).toBe(true);
    // Set already (this is the second start), no proxy, or a Node that ignores it.
    expect(wantsProxy({ HTTPS_PROXY: "http://proxy:3128", NODE_USE_ENV_PROXY: "1" }, "22.23.4")).toBe(false);
    expect(wantsProxy({}, "22.23.4")).toBe(false);
    expect(wantsProxy({ HTTPS_PROXY: " " }, "22.23.4")).toBe(false);
    expect(wantsProxy({ HTTPS_PROXY: "http://proxy:3128" }, "22.20.0")).toBe(false);
  });
});
