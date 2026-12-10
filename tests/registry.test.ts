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
    expect(server.version.localeCompare(pkg.version, undefined, { numeric: true })).toBeGreaterThanOrEqual(0);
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

  // GitHub's MCP Registry (VS Code, Copilot) reads the repository from here
  // and shows its README. station-site-plugin is public and describes the server.
  it("names the public plugin repository", () => {
    expect(server.repository).toEqual({ url: "https://github.com/santorilabs/station-site-plugin", source: "github" });
  });

  // A link from a listing says which listing, so the people who arrive can
  // be told apart (docs/launch-links.md). The registry takes any https
  // address with no spaces or quotes; npm shows homepage as written.
  it("tags the links to the site with where they are shown", () => {
    const tags = (link: string) => {
      const url = new URL(link);
      expect(`${url.origin}${url.pathname}`).toBe("https://station.site/");
      return Object.fromEntries(url.searchParams);
    };
    expect(tags(server.websiteUrl)).toEqual({ utm_source: "mcp-registry", utm_medium: "listing" });
    expect(tags(pkg.homepage)).toEqual({ utm_source: "npm", utm_medium: "listing" });
    expect(server.websiteUrl).not.toMatch(/["'<> \t\n\r]/);
  });

  it("fits the registry's limits", () => {
    expect(server.name).toMatch(/^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/);
    expect(server.description.length).toBeLessThanOrEqual(100);
  });
});
