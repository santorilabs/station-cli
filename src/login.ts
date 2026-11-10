// `station login`: sign this computer in through the website.
//
// The CLI listens on 127.0.0.1 for one callback, makes a secret, and opens
// the website's /cli/login with the secret's sha256. The person, signed in
// there, approves; the website sends the browser back here with a one-time
// code; the CLI trades the code and its secret for a token (relay:
// cliAuth.ts). The code alone is useless, so a browser history leaks nothing.
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { hostname } from "node:os";

import { DEFAULT_WEB, type Credentials } from "./home.js";
import { call } from "./relay.js";

const WAIT_MS = 5 * 60_000;

export function newVerifier(): string {
  return randomBytes(32).toString("base64url");
}

export function challengeOf(verifier: string): string {
  return createHash("sha256").update(verifier, "utf8").digest("base64url");
}

export function loginUrl(webUrl: string, port: number, state: string, challenge: string, label: string): string {
  const params = new URLSearchParams({ port: String(port), state, challenge, host: label });
  return `${webUrl}/cli/login?${params}`;
}

function openBrowser(url: string): void {
  const command = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  execFile(command, args, () => {});
}

const page = (title: string, body: string) =>
  `<!doctype html><meta charset="utf-8"><title>${title}</title><body style="font-family:system-ui;max-width:420px;margin:120px auto;color:#141516"><h2 style="font-weight:500">${title}</h2><p style="color:#5c5f62">${body}</p></body>`;

/** Waits for the website to send the browser back with a code. */
function awaitCode(state: string): Promise<{ port: number; code: Promise<string> }> {
  return new Promise((resolveStart, rejectStart) => {
    let settle: { resolve: (code: string) => void; reject: (error: Error) => void };
    const code = new Promise<string>((resolve, reject) => {
      settle = { resolve, reject };
    });
    const server = createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (url.pathname !== "/callback") {
        response.writeHead(404).end();
        return;
      }
      const ok = url.searchParams.get("state") === state && url.searchParams.get("code");
      response.writeHead(ok ? 200 : 400, { "Content-Type": "text/html; charset=utf-8" });
      response.end(
        ok
          ? page("Station CLI connected", "You can close this tab and go back to the terminal.")
          : page("That did not work", "Run station login again in the terminal."),
      );
      server.close();
      clearTimeout(timer);
      if (ok) settle.resolve(url.searchParams.get("code")!);
      else settle.reject(new Error("The website sent back something Station did not ask for. Run station login again."));
    });
    const timer = setTimeout(() => {
      server.close();
      settle.reject(new Error("No answer from the website after five minutes. Run station login again."));
    }, WAIT_MS);
    server.on("error", rejectStart);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") return rejectStart(new Error("Could not listen for the website's answer."));
      resolveStart({ port: address.port, code });
    });
  });
}

export async function login(relayUrl: string, webUrl: string, say: (line: string) => void, browser = true): Promise<Credentials> {
  const verifier = newVerifier();
  const state = randomBytes(16).toString("base64url");
  const label = hostname().replace(/\.local$/, "");
  const { port, code } = await awaitCode(state);
  const url = loginUrl(webUrl, port, state, challengeOf(verifier), label);
  if (browser) {
    say(`Opening ${webUrl}/cli/login in your browser. If it does not open, visit:\n${url}`);
    openBrowser(url);
  } else {
    // Over SSH, or wherever this computer's browser is not the person's.
    say(`Open this link in a browser where you are signed in to Station:\n${url}`);
  }
  const granted = await code;
  const answer = await call<{ token: string; user_id: string; name: string }>(relayUrl, "/cli/token", null, {
    body: { code: granted, verifier },
  });
  // Station's own site is not saved, so a sign-in follows DEFAULT_WEB when the domain moves.
  const site = webUrl === DEFAULT_WEB ? {} : { webUrl };
  return { relayUrl, ...site, token: answer.token, userId: answer.user_id, name: answer.name };
}
