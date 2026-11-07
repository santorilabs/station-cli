// The command an agent types to run Station again. Installed, it is
// `station`; run through npx it is not on the agent's PATH, so the hints
// Station prints must say `npx -y @santori/station` instead.
export const PACKAGE = "@santori/station";

export function selfCommand(script: string = process.argv[1] ?? ""): string {
  return script.includes("/_npx/") ? `npx -y ${PACKAGE}` : "station";
}
