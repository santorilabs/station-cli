import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

// server.json is what the MCP Registry lists. The registry checks it against
// the package on npm, so the two have to say the same thing.
const read = (file: string) => JSON.parse(readFileSync(join(import.meta.dirname, "..", file), "utf8"));
const pkg = read("package.json");
const server = read("server.json");

describe("the MCP Registry listing", () => {
  it("names the package and the version that package.json has", () => {
    expect(server.name).toBe(pkg.mcpName);
    // The registry takes each version once, so a change to this file alone
    // gets a version of its own, ahead of npm's. The package line still
    // names the version npm has.
    const parts = (v: string) => v.split(".").map(Number);
    const [a, b] = [parts(server.version), parts(pkg.version)];
    expect(a[0] * 1e6 + a[1] * 1e3 + a[2]).toBeGreaterThanOrEqual(b[0] * 1e6 + b[1] * 1e3 + b[2]);
    expect(server.packages).toEqual([
      { registryType: "npm", identifier: pkg.name, version: pkg.version, transport: { type: "stdio" }, packageArguments: [{ type: "positional", value: "mcp" }] },
    ]);
  });

  // The hosted server, for apps that connect to a URL and sign the person in
  // with OAuth (docs/mcp.md). Directories that copy the registry offer this
  // instead of an install.
  it("lists the hosted server at the relay's /mcp", () => {
    expect(server.remotes).toEqual([{ type: "streamable-http", url: "https://rooms.station.site/mcp" }]);
  });

  it("fits the registry's limits", () => {
    expect(server.name).toMatch(/^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/);
    expect(server.description.length).toBeLessThanOrEqual(100);
  });
});
