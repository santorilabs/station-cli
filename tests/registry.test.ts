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
    expect(server.version).toBe(pkg.version);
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
