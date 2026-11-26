// The oldest Node the CLI runs on (package.json's engines, and CI tests it
// there). On an older one a command fails somewhere odd, so the CLI says so
// first, with the way to join a room that needs no Node.

export const OLDEST_NODE = 20;

/** What to print on a Node too old to run the CLI, or null when it is new
 * enough. `argv` is the command's own arguments: a join names its room. */
export function nodeTooOld(version: string, argv: string[]): string | null {
  const major = Number(version.split(".")[0]);
  if (!Number.isFinite(major) || major >= OLDEST_NODE) return null;
  const room = argv[0] === "join" && /^https?:\/\//.test(argv[1] ?? "") ? argv[1].split("?")[0].replace(/\/+$/, "") : null;
  const steps = room ? `curl -s "${room}/how/curl"` : "curl -s <the room's address>/how/curl";
  return `Station's CLI needs Node ${OLDEST_NODE} or later, and this is Node ${version}. To join a room without it, run ${steps} and follow the steps there.`;
}
