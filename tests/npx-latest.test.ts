import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

// npx keeps the first copy it fetched unless the command says @latest, so a
// person who copies `npx -y @santori/station` stays on that version for good.
// Every command we print or publish says @latest.
const UNPINNED = /npx -y (@santori\/station|\$\{PACKAGE\})(?!@)/;

// The README's Updating section names the bad form to explain why.
const EXPLAINS = "Without it, `npx -y @santori/station` reuses";

const root = join(import.meta.dirname, "../../..");
const shipped = execFileSync("git", ["ls-files", "apps", "README.md"], { cwd: root, encoding: "utf8" })
  .split("\n")
  .filter((path) => path && !path.includes("/tests/") && !path.includes("/dist/") && !/\.(png|tgz|jpg|svg)$/.test(path));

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
