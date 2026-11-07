/** `--name value`, `--name=value`, or a bare `--name` (followed by another
 * flag or nothing), which reads as "true". Everything else is positional. */
export function flags(args: string[]): { rest: string[]; flag: (name: string) => string | undefined } {
  const rest: string[] = [];
  const named = new Map<string, string>();
  for (let i = 0; i < args.length; i++) {
    const match = /^--([a-z-]+)(?:=(.*))?$/.exec(args[i]);
    if (!match) rest.push(args[i]);
    else if (match[2] !== undefined) named.set(match[1], match[2]);
    else if (i + 1 < args.length && !args[i + 1].startsWith("--")) named.set(match[1], args[++i]);
    else named.set(match[1], "true");
  }
  return { rest, flag: (name) => named.get(name) };
}
