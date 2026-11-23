// The command an agent types to run Station again, and which Station this
// is. Installed, the command is `station`; run through npx it is not on the
// agent's PATH, so the hints Station prints must say
// `npx -y @santori/station@latest`. Without @latest, npx reuses whatever
// copy it cached first and never picks up a new release.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, delimiter, join } from "node:path";

export const PACKAGE = "@santori/station";

export function selfCommand(script: string = process.argv[1] ?? ""): string {
  return script.includes("/_npx/") ? `npx -y ${PACKAGE}@latest` : "station";
}

/** How another agent's app starts this same CLI's `station mcp`: the npx
 * line through npx, an installed `station` by its path, and a build run
 * with node (a checkout) with that node. */
export function mcpCommand(script: string = process.argv[1] ?? "", node: string = process.execPath, path: string = process.env.PATH ?? ""): string[] {
  if (script.includes("/_npx/")) return ["npx", "-y", `${PACKAGE}@latest`, "mcp"];
  if (basename(script) === "station") return [script, "mcp"];
  // A `station` on PATH that is this same script outlives a node upgrade.
  const real = (file: string) => {
    try {
      return realpathSync(file);
    } catch {
      return null;
    }
  };
  const bin = path.split(delimiter).filter(Boolean).map((dir) => join(dir, "station")).find((file) => real(file) !== null && real(file) === real(script));
  return bin ? [bin, "mcp"] : [node, script, "mcp"];
}

/** A program on PATH, by its full path; null when it is not there. */
export function onPath(program: string, env: NodeJS.ProcessEnv = process.env): string | null {
  for (const dir of (env.PATH ?? "").split(delimiter).filter(Boolean)) {
    const file = join(dir, program);
    if (existsSync(file)) return file;
  }
  return null;
}

/** The command a seat types to run Station again as itself. A worker named
 * with STATION_SESSION keeps the name in front: without it the command acts
 * for another seat, or for none. */
export function agentCommand(script: string = process.argv[1] ?? "", env: NodeJS.ProcessEnv = process.env): string {
  const name = env.STATION_SESSION?.trim().slice(0, 80);
  if (!name) return selfCommand(script);
  const quoted = /^[A-Za-z0-9._@:+-]+$/.test(name) ? name : `'${name.replace(/'/g, `'\\''`)}'`;
  return `STATION_SESSION=${quoted} ${selfCommand(script)}`;
}

/** This CLI's version, from its package.json (npm always ships it). */
export const VERSION: string = (() => {
  try {
    return (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version?: string }).version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
})();

/** Whether version `a` is newer than `b` (numbers only; a daemon from before
 * versions were reported counts as oldest). */
export function newer(a: string, b: string | undefined): boolean {
  if (!b) return true;
  const parts = (v: string) => v.split("-")[0].split(".").map((n) => Number(n) || 0);
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0);
  }
  return false;
}
