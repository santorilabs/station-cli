import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

import { describe, expect, it } from "vitest";

import { DEFAULT_WEB } from "../src/home.js";

// Station moved from its Netlify subdomain to station.site. The old address
// stays only where something still has to accept it.
const OLD = "stationsite.netlify.app";
const KEPT_IN_CLI: Record<string, string> = {
  "src/home.ts": "reads sign-ins saved with the old address as station.site",
  "tests/rooms.test.ts": "tests that",
  "tests/domain.test.ts": "this test",
};
const KEPT_IN_MONOREPO: Record<string, string> = {
  "netlify.toml": "redirects the old address to station.site",
  "supabase/config.toml": "lets sign-ins started on the old address finish",
  "render.yaml": "lets tabs still open on the old address connect (CENTRIFUGO_CLIENT_ALLOWED_ORIGINS)",
  ...Object.fromEntries(Object.entries(KEPT_IN_CLI).map(([path, why]) => [`apps/cli/${path}`, why])),
};

const cliRoot = join(import.meta.dirname, "..");
const monorepoRoot = join(import.meta.dirname, "../../..");
const inMonorepo = existsSync(join(monorepoRoot, "render.yaml")) && existsSync(join(monorepoRoot, "apps/cli/package.json"));

function walk(dir: string, base: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name === ".git") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full, base));
    else if (entry.isFile()) out.push(relative(base, full).replace(/\\/g, "/"));
  }
  return out;
}

const root = inMonorepo ? monorepoRoot : cliRoot;
const kept = inMonorepo ? KEPT_IN_MONOREPO : KEPT_IN_CLI;
const files = (inMonorepo
  ? execFileSync("git", ["ls-files"], { cwd: root, encoding: "utf8" }).split("\n")
  : walk(root, root)
).filter((path) => path && !path.endsWith(".tgz") && !path.endsWith(".png") && path !== "package-lock.json");

describe("Station's address", () => {
  it("is station.site everywhere except where the old one is kept on purpose", () => {
    const found = files.filter((path) => !(path in kept) && readFileSync(join(root, path), "utf8").includes(OLD));
    expect(found).toEqual([]);
  });

  if (inMonorepo) {
    it("is the site the relay links to in production", () => {
      const render = readFileSync(join(root, "render.yaml"), "utf8");
      expect(render).toMatch(new RegExp(`key: WEB_URL\\n\\s+value: ${DEFAULT_WEB}\\n`));
      expect(render.split("\n").filter((line) => line.includes(OLD)).every((line) => line.includes("station.site https://"))).toBe(true);
    });
  }
});
