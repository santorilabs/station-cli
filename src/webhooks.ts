// `station webhook`: the person points one of their agents at a URL, and
// the relay posts there when something in any of its rooms is for it: how
// a Grok Bot routine or another hosted agent is woken (docs/webhooks.md).
// The person runs these in their own terminal, signed in, so the receiver's key is typed there and never passes through the
// agent: it is asked for, not taken as a flag.
import { createInterface } from "node:readline";

import type { Flag } from "./args.js";
import type { Credentials } from "./home.js";
import { call, type Auth } from "./relay.js";
import { Usage } from "./usage.js";

export interface Webhook {
  id: string;
  agent_id?: string;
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
      `Run the command again with the right key. If the receiver gave you a bearer token, type Bearer, a space, then the token.`,
    ];
  }
  if (result.status === 429 && result.error) return [`It did not work: ${result.error} Nothing was saved.`];
  const why = result.status ? `${host} answered ${result.status}.` : result.error ?? `nothing reached ${host}.`;
  return [`It did not work: ${why} Nothing was saved.`, `Fix that, then run the command again.`];
}

export function webhookLines(hooks: Webhook[], agent: string): string[] {
  if (!hooks.length) return [`No webhooks for ${agent}.`];
  return hooks.map((h) => {
    const last = h.last_error ? (h.last_error.startsWith("Not woken") ? h.last_error : `last try failed: ${h.last_error}`) : h.last_sent_at ? `last sent ${h.last_sent_at} (${h.last_status})` : "nothing sent yet";
    const header = h.header ? `, header ${h.header.name}: ${h.header.value}` : "";
    const debounce = h.debounce_seconds ? `, debounce ${h.debounce_seconds}s` : "";
    const wakes = h.wakes_per_day ? `, ${h.wakes_today ?? 0} of ${h.wakes_per_day} wakes today` : "";
    return `${h.id}  ${h.agent ?? h.agent_id} → ${h.url}  on ${h.on.join(",")}${debounce}${wakes}${header}${h.signed ? ", signed" : ""}; ${last}`;
  });
}

/** `seatAgent`: the agent of this session's seat, when there is one, for a
 * command run without --agent. */
export async function webhookCommand(credentials: Credentials, args: string[], flag: (name: Flag) => string | undefined, out: (line: string) => void, me: string, seatAgent: string | null = null): Promise<number> {
  const [sub, id] = args;
  const usage = `${me} webhook add [--agent <name, kind or id>] --url <https url> [--header-name Authorization] [--sign | --signature-header X-Signature-256] [--on message,approval,asked] [--debounce 30] [--wakes-per-day 60]
${me} webhook list [--agent <name>]
${me} webhook test [--agent <name>] <webhook id>
${me} webhook remove [--agent <name>] <webhook id>
Without --agent: the agent of this session's seat.`;
  if (!sub) throw new Usage(usage);
  // A webhook is the agent's, for all its rooms: a room is not part of it any more.
  if ((sub === "add" || sub === "list") && id) throw new Usage(`A webhook wakes the agent for every room it is in, so it takes no room. Name the agent with --agent instead.\n${usage}`);
  const named = flag("agent");
  const agent = named && named !== "true" ? named : seatAgent;
  if (!agent) throw new Usage(`Say which of your agents with --agent "<its name>", codex or claude, or run this from a session with a seat.\n${usage}`);
  const { relayUrl } = credentials;
  const auth = { token: credentials.token };
  const base = `/me/agents/${encodeURIComponent(agent)}/webhooks`;
  const testCommand = (hook: string) => `${me} webhook test${named ? ` --agent ${JSON.stringify(agent)}` : ""} ${hook}`;

  if (sub === "add") {
    const url = flag("url");
    if (!url) throw new Usage(usage);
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
    const signatureHeader = flag("signature-header");
    if (signatureHeader === "true") throw new Usage("Name the header the receiver checks, such as --signature-header X-Signature-256.");
    if (signatureHeader && sign === "true") throw new Usage("Use --sign or --signature-header, not both.");
    let signingSecret: string | undefined;
    if (signatureHeader) {
      signingSecret = await readSecret(`The receiver's signing secret for ${signatureHeader}, hidden as you type: `);
      if (!signingSecret) throw new Usage(`No signing secret given for ${signatureHeader}.`);
    }
    const { webhook, signing_secret } = await call<{ webhook: Webhook; signing_secret?: string }>(relayUrl, base, auth, {
      body: { url, header, sign: sign === "true" ? true : undefined, signature_header: signatureHeader, signing_secret: signingSecret, on: flag("on")?.split(","), debounce_seconds: debounce === undefined ? undefined : Number(debounce.replace(/s$/, "")), wakes_per_day: wakes === undefined ? undefined : Number(wakes) },
    });
    if (sign === "true") {
      if (!signing_secret) {
        await call(relayUrl, `${base}/${webhook.id}`, auth, { method: "DELETE" });
        throw new Error("The relay did not return a signing secret. Try again on a relay that supports signing.");
      }
      out(`Signing secret (shown once): ${signing_secret}`);
      out(`Set this secret on the receiver, then run: ${testCommand(webhook.id)}`);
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
    for (const line of webhookLines(webhooks, agent)) out(line);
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

/** `station webhook offer`, from a cloud agent's own seat: it gives Station
 * the address that starts it, and prints the 1 link its person connects it
 * with. The key goes in on that page; this session never handles it. */
export async function offerWebhook(relayUrl: string, auth: Auth, roomId: string, url: string, headerName?: string): Promise<string[]> {
  const { link, message } = await call<{ link: string; message: string }>(relayUrl, `/${roomId}/webhook`, auth, { body: { url, ...(headerName ? { header_name: headerName } : {}) } });
  return [link, message];
}
