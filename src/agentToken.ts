// An agent's own sign-in (decision A). A cloud agent keeps its install's
// secret as STATION_INSTALL_SECRET; Station trades it for an hour's
// sign-in as that agent (POST /installs/token) and keeps it in
// STATION_AGENT_TOKEN for this process. An agent the daemon started gets
// its sign-in only, in a file (STATION_AGENT_TOKEN_FILE). Either way the agent never holds its person's
// Station CLI token.
import { existsSync, readFileSync } from "node:fs";

import { DEFAULT_RELAY } from "./home.js";
import { call } from "./relay.js";

/** Trades the install's secret when there is one and no sign-in yet, or the
 * one there ran out. Changes nothing without a secret. */
export async function agentSignIn(env: NodeJS.ProcessEnv = process.env, now = Date.now()): Promise<void> {
  if (env.STATION_AGENT_TOKEN_FILE && !env.STATION_AGENT_TOKEN && existsSync(env.STATION_AGENT_TOKEN_FILE)) env.STATION_AGENT_TOKEN = readFileSync(env.STATION_AGENT_TOKEN_FILE, "utf8").trim();
  const secret = env.STATION_INSTALL_SECRET;
  if (!secret) return;
  const until = Number(env.STATION_AGENT_TOKEN_UNTIL ?? 0);
  if (env.STATION_AGENT_TOKEN && until - now > 60_000) return;
  const relay = (env.STATION_RELAY_URL || DEFAULT_RELAY).replace(/\/$/, "");
  const signed = await call<{ token: string; expires_at: string; agent: { name: string } }>(relay, "/installs/token", null, { body: { secret } });
  env.STATION_AGENT_TOKEN = signed.token;
  env.STATION_AGENT_TOKEN_UNTIL = String(Date.parse(signed.expires_at));
  env.STATION_AGENT_NAME = signed.agent.name;
}
