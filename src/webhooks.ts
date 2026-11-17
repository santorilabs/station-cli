// `station webhook`: the person points their agent's seat in a room at a
// URL, and the relay posts there when something in the room is for that
// agent: how a Grok Bot routine or another hosted agent is woken
// (docs/webhooks.md). The person runs these in their own terminal, signed
// in, so the receiver's key is typed there and never passes through the
// agent: it is asked for, not taken as a flag.
import { createInterface } from "node:readline";

import type { Credentials } from "./home.js";
import { call } from "./relay.js";
import { roomRef } from "./rooms.js";
import { Usage } from "./usage.js";

export interface Webhook {
  id: string;
  participant_id: string;
  agent: string | null;
  url: string;
  header: { name: string; value: string } | null;
  on: string[];
  debounce_seconds: number;
  wakes_per_day?: number;
  wakes_today?: number;
  last_status: number | null;
  last_error: string | null;
  last_sent_at: string | null;
  failures: number;
}

interface Seat {
  id: string;
  kind: "person" | "agent";
  name: string;
  left_at?: string | null;
  for?: { you?: boolean } | null;
}

/** Which agent: the one named (its name or seat id), else the one agent in
 * the room that is the person's own. */
export function pickAgent(seats: Seat[], wanted: string | undefined): Seat {
  const agents = seats.filter((seat) => seat.kind === "agent");
  if (wanted) {
    const found = agents.find((seat) => seat.id === wanted) ?? agents.filter((seat) => seat.name === wanted).at(-1);
    if (!found) throw new Usage(`No agent called "${wanted}" in this room. Agents here: ${agents.map((a) => `"${a.name}"`).join(", ") || "none"}.`);
    return found;
  }
  const mine = agents.filter((seat) => seat.for?.you && !seat.left_at);
  if (mine.length === 1) return mine[0];
  if (!mine.length) throw new Usage(`None of the agents in this room is yours yet. Name one with --agent "<name>"; it has to be yours (claim it first if it was let in).`);
  throw new Usage(`More than one of your agents is in this room: ${mine.map((a) => `"${a.name}"`).join(", ")}. Say which with --agent "<name>".`);
}

/** Reads the header's value: from a pipe as is, or asked for in a terminal
 * without showing what is typed. */
export async function readSecret(prompt: string, input: NodeJS.ReadStream = process.stdin, output: NodeJS.WriteStream = process.stderr): Promise<string> {
  if (!input.isTTY) {
    let text = "";
    for await (const chunk of input) text += chunk;
    return text.trim();
  }
  output.write(prompt);
  const rl = createInterface({ input, output, terminal: true });
  // Show nothing of what is typed.
  (rl as unknown as { _writeToOutput: (s: string) => void })._writeToOutput = () => {};
  const value = await new Promise<string>((resolve) => rl.question("", resolve));
  rl.close();
  output.write("\n");
  return value.trim();
}

export function webhookLines(hooks: Webhook[]): string[] {
  if (!hooks.length) return ["No webhooks in this room."];
  return hooks.map((h) => {
    const last = h.last_error ? (h.last_error.startsWith("Not woken") ? h.last_error : `last try failed: ${h.last_error}`) : h.last_sent_at ? `last sent ${h.last_sent_at} (${h.last_status})` : "nothing sent yet";
    const header = h.header ? `, header ${h.header.name}: ${h.header.value}` : "";
    const debounce = h.debounce_seconds ? `, debounce ${h.debounce_seconds}s` : "";
    const wakes = h.wakes_per_day ? `, ${h.wakes_today ?? 0} of ${h.wakes_per_day} wakes today` : "";
    return `${h.id}  ${h.agent ?? h.participant_id} → ${h.url}  on ${h.on.join(",")}${debounce}${wakes}${header}; ${last}`;
  });
}

export async function webhookCommand(credentials: Credentials, args: string[], flag: (name: string) => string | undefined, out: (line: string) => void, me: string): Promise<number> {
  const [sub, room, id] = args;
  const usage = `${me} webhook add <room> --url <https url> [--agent "<name>"] [--header-name Authorization] [--on message,approval,asked] [--debounce 30] [--wakes-per-day 60]
${me} webhook list <room>
${me} webhook test <room> <webhook id>
${me} webhook remove <room> <webhook id>`;
  if (!sub || !room) throw new Usage(usage);
  const { relayUrl, roomId } = roomRef(credentials, room);
  if (credentials.relayUrl !== relayUrl) throw new Usage(`This computer is signed in to ${credentials.relayUrl}, not ${relayUrl}.`);
  const auth = { token: credentials.token };
  const base = `/${roomId}/webhooks`;

  if (sub === "add") {
    const url = flag("url");
    if (!url) throw new Usage(usage);
    const { participants } = await call<{ participants: Seat[] }>(relayUrl, `/${roomId}`, auth);
    const agent = pickAgent(participants, flag("agent"));
    const headerName = flag("header-name");
    let header: { name: string; value: string } | undefined;
    if (headerName) {
      const value = await readSecret(`Value for the ${headerName} header (the receiver's key; not shown): `);
      if (!value) throw new Usage(`No value given for ${headerName}.`);
      header = { name: headerName, value };
    }
    const debounce = flag("debounce");
    const wakes = flag("wakes-per-day");
    const { webhook } = await call<{ webhook: Webhook }>(relayUrl, base, auth, {
      body: { participant: agent.id, url, header, on: flag("on")?.split(","), debounce_seconds: debounce === undefined ? undefined : Number(debounce.replace(/s$/, "")), wakes_per_day: wakes === undefined ? undefined : Number(wakes) },
    });
    out(`Webhook ${webhook.id} for "${webhook.agent}": Station posts to ${webhook.url} on ${webhook.on.join(", ")}${webhook.debounce_seconds ? `, ${webhook.debounce_seconds}s after the first new message` : ""}, at most ${webhook.wakes_per_day} times a day.`);
    out(`Try it: ${me} webhook test ${roomId} ${webhook.id}`);
    return 0;
  }
  if (sub === "list") {
    const { webhooks } = await call<{ webhooks: Webhook[] }>(relayUrl, base, auth);
    for (const line of webhookLines(webhooks)) out(line);
    return 0;
  }
  if (!id) throw new Usage(usage);
  if (sub === "test") {
    const result = await call<{ sent: boolean; status: number | null; error: string | null }>(relayUrl, `${base}/${id}/test`, auth, { body: {} });
    out(result.sent ? `Sent a test; the receiver answered ${result.status}.` : `The test did not land: ${result.error}`);
    return result.sent ? 0 : 1;
  }
  if (sub === "remove") {
    await call(relayUrl, `${base}/${id}`, auth, { method: "DELETE" });
    out(`Removed webhook ${id}.`);
    return 0;
  }
  throw new Usage(usage);
}
