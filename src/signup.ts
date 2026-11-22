// `station signup --email <address>`: an agent signs its person up with
// their email (relay: signups.ts). The relay answers a sign-in for this
// computer at once, so the agent can open private rooms, and emails the
// address a link. The person confirms from that email within the week; no
// browser has to open first, and no code comes back to the agent.
//
// Run again on the same computer, it sends the email again, to a corrected
// address if one is given.
import { hostname } from "node:os";

import { readGuest } from "./guest.js";
import { DEFAULT_WEB, files, readCredentials, remove, writeJson, type Credentials } from "./home.js";
import { cancelLogin, claimSeat, elsewhere, loginLabel, readPending } from "./login.js";
import { call, siteOf } from "./relay.js";

interface Answer {
  token?: string;
  user_id: string;
  name?: string;
  email: string;
  locks_at: string;
  sent?: boolean;
}

/** "November 26": the day the rooms lock, as the email says it. */
export function lockDay(locksAt: string): string {
  return new Date(locksAt).toLocaleDateString("en-US", { month: "long", day: "numeric", timeZone: "UTC" });
}

/** Signs the person up, saves this computer's sign-in, and returns what to print. */
export async function signUp(home: string, relayUrl: string, webUrl: string | null, email: string, me = "station", label = loginLabel(hostname(), elsewhere())): Promise<string[]> {
  const saved = readCredentials(home);
  // A computer already signed in here says so: the relay sends the email
  // again for a sign-up that waits, and refuses one that has an account.
  const auth = saved && saved.relayUrl === relayUrl ? { token: saved.token } : null;
  // A computer that opened rooms with no sign-in signs up as the identity
  // that holds them (guest.ts), so the rooms are the person's with no carry.
  const guest = saved ? null : readGuest(home, relayUrl);
  // Before the sign-up: its answer holds a new token, which a failed lookup after it would lose.
  const web = await siteOf(relayUrl, webUrl);
  const answer = await call<Answer>(relayUrl, "/signup", auth ?? (guest ? { token: guest.token } : null), { body: { email, label } });
  const day = lockDay(answer.locks_at);
  const confirm = `Tell the person you work for, in your own chat: Station emailed ${answer.email} a link. They open it and press Confirm by ${day}. Until they do, they cannot open these rooms in a browser, and after ${day} the rooms lock.`;
  const fix = `Wrong address? Run: ${me} signup --email <the right one>`;
  const token = answer.token ?? guest?.token;
  if (!token) {
    return [answer.sent ? `Sent the email again, to ${answer.email}.` : `Signed up as ${answer.email}. This computer's agents can now open private rooms: ${me} new --title "<a few words>"`, confirm, fix];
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
  return [`Signed up as ${answer.email}. This computer is signed in, and its agents can open private rooms now: ${me} new --title "<a few words>"`, confirm, fix];
}
