// A computer with no Station sign-in can still open a public room. For
// that the relay gives it an identity of its own (POST /cli/guest), kept
// here in ~/.station/guest.json, apart from credentials.json: the computer
// still counts as not signed in for everything else. The rooms it opens
// belong to that identity, so losing the file before a sign-in leaves them
// with nobody to rename, archive or delete them. `station login` carries
// them into the person's account (carryGuest) and the file goes.
import { hostname } from "node:os";

import { files, readJson, remove, withLock, writeJson } from "./home.js";
import { call } from "./relay.js";

export interface Guest {
  relayUrl: string;
  token: string;
  userId: string;
}

/** This computer's identity on that relay, when it has one. */
export function readGuest(home: string, relayUrl: string): Guest | null {
  const guest = readJson<Guest | null>(files(home).guest, null);
  return guest && guest.relayUrl === relayUrl && typeof guest.token === "string" ? guest : null;
}

/** This computer's identity on that relay, asked for the first time it is needed.
 * A test run sets STATION_TEST=1, so the identity is marked test and its
 * rooms stay out of Station's analytics. */
export async function guestFor(home: string, relayUrl: string, env: NodeJS.ProcessEnv = process.env): Promise<Guest> {
  const known = readGuest(home, relayUrl);
  if (known) return known;
  const label = hostname().replace(/\.local$/, "").slice(0, 80);
  const body = env.STATION_TEST === "1" ? { label, test: true } : { label };
  const answer = await call<{ token: string; user_id: string }>(relayUrl, "/cli/guest", null, { body });
  // Another command asked at the same moment and saved its answer first: theirs stands, as with
  // installId. Else the room that command opens would belong to an identity this computer drops.
  // The look and the save are one turn under the file's lock, so two commands cannot both save.
  return withLock(files(home).guest, () => {
    const saved = readGuest(home, relayUrl);
    if (saved) return saved;
    const guest: Guest = { relayUrl, token: answer.token, userId: answer.user_id };
    writeJson(files(home).guest, guest);
    return guest;
  });
}

/** After a sign-in: the rooms this computer opened with no sign-in become
 * the person's, and its old identity is let go. Returns how many rooms
 * moved, or null when there was nothing to carry or it could not be done
 * (the file stays, so the next sign-in tries again). */
export async function carryGuest(home: string, relayUrl: string, token: string, deviceLinked = false): Promise<number | null> {
  const guest = readGuest(home, relayUrl);
  if (!guest) return null;
  try {
    const { carried } = await call<{ carried: { opened: number } }>(relayUrl, "/me/carry", { token }, { body: { from: guest.token } });
    // The old token is the person's now too (the relay moved it): end it.
    if (!deviceLinked) await call(relayUrl, "/me/cli-token", { token: guest.token }, { method: "DELETE" }).catch(() => undefined);
    remove(files(home).guest);
    return carried.opened;
  } catch (error) {
    console.error(`Could not move the rooms this computer opened before signing in: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}
