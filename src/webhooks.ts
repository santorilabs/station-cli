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
  signed?: boolean;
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
  const rl = createInterface({ input, output, terminal: true });
  // readline clears the line before it draws the question, so the question
  // goes through readline too. After that, nothing typed is shown.
  let muted = false;
  (rl as unknown as { _writeToOutput: (s: string) => void })._writeToOutput = (s) => {
    if (!muted) output.write(s);
  };
  const answer = new Promise<string>((resolve) => rl.question(prompt, resolve));
  muted = true;
  const value = await answer;
  rl.close();
  output.write("\n");
  return value.trim();
}

interface TestResult {
  sent: boolean;
  status: number | null;
  error: string | null;
}

/** What `webhook add` says after its test send: whether it works, and if not,
 * why, in the person's terms. */
export function addResult(webhook: Pick<Webhook, "id" | "agent" | "url" | "on" | "debounce_seconds" | "wakes_per_day">, result: TestResult): string[] {
  const host = new URL(webhook.url).host;
  if (result.sent) {
    const debounce = webhook.debounce_seconds ? `, ${webhook.debounce_seconds}s after the first new message` : "";
    return [
      `It works: ${host} accepted a test (${result.status}).`,
      `Webhook ${webhook.id} for "${webhook.agent}": Station posts there on ${webhook.on.join(", ")}${debounce}, at most ${webhook.wakes_per_day} times a day.`,
    ];
  }
  if (result.status === 401 || result.status === 403) {
    return [
      `It did not work: ${host} refused the key (${result.status}). Nothing was saved.`,
      `Run the command again with the right key. For a Grok Bot routine, type Bearer, a space, then the routine's key.`,
    ];
  }
  const why = result.status ? `${host} answered ${result.status}.` : result.error ?? `nothing reached ${host}.`;
  return [`It did not work: ${why} Nothing was saved.`, `Fix that, then run the command again.`];
}

export function webhookLines(hooks: Webhook[]): string[] {
  if (!hooks.length) return ["No webhooks in this room."];
  return hooks.map((h) => {
    const last = h.last_error ? (h.last_error.startsWith("Not woken") ? h.last_error : `last try failed: ${h.last_error}`) : h.last_sent_at ? `last sent ${h.last_sent_at} (${h.last_status})` : "nothing sent yet";
    const header = h.header ? `, header ${h.header.name}: ${h.header.value}` : "";
    const debounce = h.debounce_seconds ? `, debounce ${h.debounce_seconds}s` : "";
    const wakes = h.wakes_per_day ? `, ${h.wakes_today ?? 0} of ${h.wakes_per_day} wakes today` : "";
    return `${h.id}  ${h.agent ?? h.participant_id} → ${h.url}  on ${h.on.join(",")}${debounce}${wakes}${header}${h.signed ? ", signed" : ""}; ${last}`;
  });
}

export async function webhookCommand(credentials: Credentials, args: string[], flag: (name: string) => string | undefined, out: (line: string) => void, me: string): Promise<number> {
  const [sub, room, id] = args;
  const usage = `${me} webhook add <room> --url <https url> [--agent "<name>"] [--header-name Authorization] [--sign] [--on message,approval,asked] [--debounce 30] [--wakes-per-day 60]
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
      const value = await readSecret(`${headerName} header value, hidden as you type: `);
      if (!value) throw new Usage(`No value given for ${headerName}.`);
      header = { name: headerName, value };
    }
    const debounce = flag("debounce");
    const wakes = flag("wakes-per-day");
    const sign = flag("sign");
    if (sign !== undefined && sign !== "true" && sign !== "false") throw new Usage("Use --sign to generate a signing secret.");
    const { webhook, signing_secret } = await call<{ webhook: Webhook; signing_secret?: string }>(relayUrl, base, auth, {
      body: { participant: agent.id, url, header, sign: sign === "true" ? true : undefined, on: flag("on")?.split(","), debounce_seconds: debounce === undefined ? undefined : Number(debounce.replace(/s$/, "")), wakes_per_day: wakes === undefined ? undefined : Number(wakes) },
    });
    if (sign === "true") {
      if (!signing_secret) {
        await call(relayUrl, `${base}/${webhook.id}`, auth, { method: "DELETE" });
        throw new Error("The relay did not return a signing secret. Try again on a relay that supports signing.");
      }
      out(`Signing secret (shown once): ${signing_secret}`);
      out(`Set this secret on the receiver, then run: ${me} webhook test ${roomId} ${webhook.id}`);
      return 0;
    }
    // Send the test now, so the person learns here whether the key works. A
    // webhook the receiver refuses is removed: it would only fail on every wake.
    const result = await call<TestResult>(relayUrl, `${base}/${webhook.id}/test`, auth, { body: {} });
    if (!result.sent) await call(relayUrl, `${base}/${webhook.id}`, auth, { method: "DELETE" });
    for (const line of addResult(webhook, result)) out(line);
    return result.sent ? 0 : 1;
  }
  if (sub === "list") {
    const { webhooks } = await call<{ webhooks: Webhook[] }>(relayUrl, base, auth);
    for (const line of webhookLines(webhooks)) out(line);
    return 0;
  }
  if (!id) throw new Usage(usage);
  if (sub === "test") {
    const result = await call<TestResult>(relayUrl, `${base}/${id}/test`, auth, { body: {} });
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
