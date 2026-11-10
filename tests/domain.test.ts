import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { DEFAULT_WEB } from "../src/home.js";

// Station moved from its Netlify subdomain to station.site. The old address
// stays only where something still has to accept it.
const OLD = "stationsite.netlify.app";
const KEPT: Record<string, string> = {
  "netlify.toml": "redirects the old address to station.site",
  "supabase/config.toml": "lets sign-ins started on the old address finish",
  "render.yaml": "lets tabs still open on the old address connect (CENTRIFUGO_CLIENT_ALLOWED_ORIGINS)",
  "apps/cli/src/home.ts": "reads sign-ins saved with the old address as station.site",
  "apps/cli/tests/rooms.test.ts": "tests that",
  "apps/cli/tests/domain.test.ts": "this test",
  "tasks/todo.md": "the history of the move",
};

const root = join(import.meta.dirname, "../../..");
const tracked = execFileSync("git", ["ls-files"], { cwd: root, encoding: "utf8" })
  .split("\n")
  .filter((path) => path && !path.endsWith(".tgz") && !path.endsWith(".png") && path !== "package-lock.json");

describe("Station's address", () => {
  it("is station.site everywhere except where the old one is kept on purpose", () => {
    const found = tracked.filter((path) => !(path in KEPT) && readFileSync(join(root, path), "utf8").includes(OLD));
    expect(found).toEqual([]);
  });

  it("is the site the relay links to in production", () => {
    const render = readFileSync(join(root, "render.yaml"), "utf8");
    expect(render).toMatch(new RegExp(`key: WEB_URL\\n\\s+value: ${DEFAULT_WEB}\\n`));
    expect(render.split("\n").filter((line) => line.includes(OLD)).every((line) => line.includes("station.site https://"))).toBe(true);
  });
});
