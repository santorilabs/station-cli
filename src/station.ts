// Station's own MCP server, at the relay's /mcp, with this computer's
// sign-in. `station mcp` passes agents' calls through to it (mcp.ts), and
// the commands that act as the person (rooms, new, admit, whoami) call the
// same tools, so a command and the tool an agent would use answer alike.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import { fetchAsCaller } from "./caller.js";
import type { Credentials } from "./home.js";
import { VERSION } from "./self.js";

/** Connects to Station's MCP server as the signed-in person. */
export type Connect = (credentials: Credentials, timeoutMs: number) => Promise<Client | null>;

export const connectTo: Connect = async (credentials, timeoutMs) => {
  const transport = new StreamableHTTPClientTransport(new URL(`${credentials.relayUrl}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${credentials.token}` } },
    fetch: fetchAsCaller,
  });
  const client = new Client({ name: "station-cli", version: VERSION });
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Station did not answer.")), timeoutMs);
  });
  try {
    await Promise.race([client.connect(transport), timeout]);
    return client;
  } finally {
    clearTimeout(timer);
  }
};

/** One of Station's tools, called as the signed-in person: its answer,
 * read as JSON. A refusal is thrown in Station's own words. */
export async function useTool<T>(credentials: Credentials, name: string, args: Record<string, unknown> = {}, connect: Connect = connectTo): Promise<T> {
  const client = await connect(credentials, 15_000);
  if (!client) throw new Error("Station did not answer.");
  try {
    const result = (await client.callTool({ name, arguments: args })) as { content?: { type: string; text?: string }[]; isError?: boolean };
    const text = (result.content ?? []).map((part) => part.text ?? "").join("\n");
    if (result.isError) throw new Error(text || `Station refused ${name}.`);
    return JSON.parse(text) as T;
  } finally {
    await client.close().catch(() => undefined);
  }
}

/** For `station doctor`: each of the person's agents Station could not
 * reach with an ask in the last day, as the relay says it (agents_list).
 * Only the person's sign-in lists their agents. */
export async function missedAsks(credentials: Credentials | null, connect: Connect = connectTo): Promise<string[]> {
  if (!credentials || credentials.agent) return [];
  const agents = await useTool<{ missed?: { fix: string } }[]>(credentials, "agents_list", {}, connect).catch(() => []);
  return agents.flatMap((agent) => (agent.missed ? [agent.missed.fix] : []));
}
