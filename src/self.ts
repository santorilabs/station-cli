// The command an agent types to run Station again, and which Station this
// is. Installed, the command is `station`; run through npx it is not on the
// agent's PATH, so the hints Station prints must say
// `npx -y @santori/station@latest`. Without @latest, npx reuses whatever
// copy it cached first and never picks up a new release.
import { readFileSync } from "node:fs";

export const PACKAGE = "@santori/station";

export function selfCommand(script: string = process.argv[1] ?? ""): string {
  return script.includes("/_npx/") ? `npx -y ${PACKAGE}@latest` : "station";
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
