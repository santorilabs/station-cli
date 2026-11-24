/** `--name value`, `--name=value`, or a bare `--name` (followed by another
 * flag or nothing), which reads as "true". Everything else is positional.
 * `flag` is a name's last value, `all` every one (`--to A --to B`). */
export function flags(args: string[]): { rest: string[]; flag: (name: string) => string | undefined; all: (name: string) => string[] } {
  const rest: string[] = [];
  const named = new Map<string, string[]>();
  const set = (name: string, value: string) => named.set(name, [...(named.get(name) ?? []), value]);
  for (let i = 0; i < args.length; i++) {
    const match = /^--([a-z-]+)(?:=(.*))?$/.exec(args[i]);
    if (!match) rest.push(args[i]);
    else if (match[2] !== undefined) set(match[1], match[2]);
    else if (i + 1 < args.length && !args[i + 1].startsWith("--")) set(match[1], args[++i]);
    else set(match[1], "true");
  }
  return { rest, flag: (name) => named.get(name)?.at(-1), all: (name) => named.get(name) ?? [] };
}
