import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

import { describe, expect, it } from "vitest";

// npx keeps the first copy it fetched unless the command says @latest, so a
// person who copies `npx -y @santori/station` stays on that version for good.
// Every command we print or publish says @latest.
const UNPINNED = /npx -y (@santori\/station|\$\{PACKAGE\})(?!@)/;

// The README's Updating section names the bad form to explain why.
const EXPLAINS = "Without it, `npx -y @santori/station` reuses";

const cliRoot = join(import.meta.dirname, "..");
const monorepoRoot = join(import.meta.dirname, "../../..");
const inMonorepo = existsSync(join(monorepoRoot, "apps/cli/package.json")) && existsSync(join(monorepoRoot, "apps/relay/package.json"));

function walk(dir: string, base: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name === ".git" || entry.name === "tests") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full, base));
    else if (entry.isFile()) out.push(relative(base, full).replace(/\\/g, "/"));
  }
  return out;
}

const root = inMonorepo ? monorepoRoot : cliRoot;
const shipped = (inMonorepo
  ? execFileSync("git", ["ls-files", "apps", "README.md"], { cwd: root, encoding: "utf8" }).split("\n")
  : walk(root, root)
).filter((path) => path && !path.includes("/tests/") && !path.includes("/dist/") && !/\.(png|tgz|jpg|svg)$/.test(path));

describe("npx commands", () => {
  it("say @latest", () => {
    const found = shipped.flatMap((path) =>
      readFileSync(join(root, path), "utf8")
        .split("\n")
        .map((line, i) => ({ path, line: i + 1, text: line }))
        .filter(({ text }) => UNPINNED.test(text) && !text.includes(EXPLAINS)),
    );
    expect(found).toEqual([]);
  });
});
