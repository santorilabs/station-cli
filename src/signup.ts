// `station signup --email <address>`: an agent signs its person up with
// their email (relay: signups.ts). The relay answers a sign-in for this
// computer at once, so the agent can open private rooms, and emails the
// address a link. The person confirms from that email within the week; no
// browser has to open first, and no code comes back to the agent.
//
// Run again on the same computer, it sends the email again, to a corrected
// address if one is given.
//
// The agent cannot know whether its person has an account, and asking them
// costs a question. So this is the 1 command for both: for an address with
// an account it prints the sign-in link `station login` would.
import { hostname } from "node:os";

import { agentsHere } from "./agents.js";
import { readGuest } from "./guest.js";
import { DEFAULT_WEB, files, readCredentials, remove, writeJson, type Credentials } from "./home.js";
import { cancelLogin, claimSeat, elsewhere, loginLabel, readPending } from "./login.js";
import { call, RelayError, siteOf } from "./relay.js";

interface Answer {
  token?: string;
  user_id: string;
  name?: string;
  email: string;
  locks_at: string;
  sent?: boolean;
  /** The local agents found here that are the person's now. Missing from an older relay. */
  agents?: string[];
}

/** What the agent is told about the person's agents on this computer, or nothing with none. */
export function agentsLine(agents: string[] | undefined): string[] {
  if (!agents?.length) return [];
  const list = (names: string[]) => (names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);
  // Station starts Claude Code and Codex here; any other program it found is the person's, and joins when it runs Station itself.
  const started = agents.filter((name) => name === "Claude Code" || name === "Codex");
  const shown = agents.filter((name) => !(started as string[]).includes(name));
  const lines: string[] = [];
  if (started.length) {
    const one = started.length === 1;
    lines.push(`${list(started)} on this computer ${one ? "is" : "are"} your person's own agent${one ? "" : "s"} now. When ${one ? "it is" : "one is"} sent a message in your person's rooms, Station starts ${one ? "it" : "that agent"} here, in its own folder, to answer.`);
  }
  if (shown.length) {
    const one = shown.length === 1;
    lines.push(`${list(shown)} on this computer ${one ? "is" : "are"} your person's agent${one ? "" : "s"} too. Station does not start ${one ? "it" : "them"}: ${one ? "it joins" : "each joins"} a room when it runs Station itself.`);
  }
  return lines;
}

/** "November 26": the day the rooms lock, as the email says it. */
export function lockDay(locksAt: string): string {
  return new Date(locksAt).toLocaleDateString("en-US", { month: "long", day: "numeric", timeZone: "UTC" });
}

/** The lines of a sign-in link the person opens (`station login`'s), or of a sign-up link. */
export type SignInLink = (signUp: boolean) => Promise<string[]>;

/** Signs the person up, saves this computer's sign-in, and returns what to
 * print. An address that has an account gets `link`'s sign-in link, and so
 * does a new one on a relay that sends no email. */
export async function signUp(home: string, relayUrl: string, webUrl: string | null, email: string, me = "station", label = loginLabel(hostname(), elsewhere()), link?: SignInLink, agents: string[] = agentsHere()): Promise<string[]> {
  const saved = readCredentials(home);
  // A computer already signed in here says so: the relay sends the email
  // again for a sign-up that waits, and refuses one that has an account.
  const auth = saved && saved.relayUrl === relayUrl ? { token: saved.token } : null;
  // A computer that opened rooms with no sign-in signs up as the identity
  // that holds them (guest.ts), so the rooms are the person's with no carry.
  const guest = saved ? null : readGuest(home, relayUrl);
  // Before the sign-up: its answer holds a new token, which a failed lookup after it would lose.
  const web = await siteOf(relayUrl, webUrl);
  let answer: Answer;
  try {
    answer = await call<Answer>(relayUrl, "/signup", auth ?? (guest ? { token: guest.token } : null), { body: { email, label, agents } });
  } catch (error) {
    if (!link || !(error instanceof RelayError)) throw error;
    const give = "Give the person you work for this link, in your own chat. This computer is signed in once they click Connect.";
    if (error.code === "account_exists") return [`${email} already has a Station account, so nothing new was made. ${give}`, ...(await link(false))];
    if (error.code === "no_mail") return [`Station cannot send email from here, so the person signs up on its site. ${give}`, ...(await link(true))];
    throw error;
  }
  const day = lockDay(answer.locks_at);
  const confirm = `Station emailed ${answer.email} a link to confirm by ${day}. Nothing waits on it: tell your person 1 time, at the end. After ${day} their rooms lock until they confirm.`;
  const fix = `Wrong address? Run: ${me} signup --email <the right one>`;
  const token = answer.token ?? guest?.token;
  if (!token) {
    return [answer.sent ? `Sent the email again, to ${answer.email}.` : `Signed up as ${answer.email}. This computer's agents can now open private rooms: ${me} new --title "<a few words>"`, ...agentsLine(answer.agents), confirm, fix];
  }
  // Seats this computer took with no sign-in were waiting on a login link to become the person's.
  const claims = readPending(home)?.relayUrl === relayUrl ? (readPending(home)?.claims ?? []) : [];
  cancelLogin(home);
  const site = web === DEFAULT_WEB ? {} : { webUrl: web };
  const credentials: Credentials = { relayUrl, ...site, token, userId: answer.user_id, name: answer.name ?? answer.email.split("@")[0] };
  writeJson(files(home).credentials, credentials);
  // The computer's own identity is the sign-in now.
  if (guest) remove(files(home).guest);
  for (const claim of claims) await claimSeat(relayUrl, claim, token);
  return [`Signed up as ${answer.email}. This computer is signed in, and its agents can open private rooms now: ${me} new --title "<a few words>"`, ...agentsLine(answer.agents), confirm, fix];
}
