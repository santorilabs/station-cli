// A worker named with STATION_SESSION, run as a real `station` command:
// seats, whoami and doctor find its own seat, and ask tells it to claim when
// the relay says its seat has no person.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { files, installId } from "../src/home.js";
import type { Seat } from "../src/seats.js";
import { shellSession } from "../src/sessions.js";

const ROOM = "b0000000-0000-0000-0000-000000000001";
const CLI = join(import.meta.dirname, "../src/cli.ts");

let home: string;
let relay: Server | null = null;
let answer: { status: number; body: unknown } = { status: 201, body: {} };
const asked: unknown[] = [];

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "st-worker-"));
  asked.length = 0;
});
afterEach(() => {
  relay?.close();
  relay = null;
  rmSync(home, { recursive: true, force: true });
});

/** A relay that answers every card with `answer`. */
async function startRelay(): Promise<string> {
  relay = createServer(async (req, res) => {
    let raw = "";
    for await (const part of req) raw += part;
    if (req.url === `/${ROOM}/approvals`) asked.push(JSON.parse(raw));
    res.writeHead(answer.status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(answer.body));
  });
  await new Promise<void>((resolve) => relay!.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(relay.address() as { port: number }).port}`;
}

/** A seat for the worker `name`, keyed the way its join keys it outside any
 * harness: by its name, wherever it runs. */
function seatFor(name: string, relayUrl = "http://relay.local", extra: Partial<Seat> = {}): Seat {
  const session = shellSession(installId(home), { STATION_SESSION: name }, "/anywhere");
  return { harness: "shell", sessionId: session.id, relayUrl, roomId: ROOM, roomTitle: "Login fix", participantId: `p-${name}`, name: `Agent · ${name}`, via: "room", roomToken: "sts_key", ownerSeat: null, after: 0, joinedAt: new Date().toISOString(), ...extra };
}

/** `station <args>` as the worker `name`, away from this machine's Claude
 * Code and Codex. Not spawnSync: the relay above answers from this process. */
async function station(name: string | null, ...args: string[]): Promise<{ status: number | null; out: string; err: string }> {
  const nowhere = join(home, "none");
  const env: NodeJS.ProcessEnv = { ...process.env, STATION_HOME: home, CLAUDE_CONFIG_DIR: nowhere, CODEX_HOME: nowhere };
  delete env.CODEX_THREAD_ID;
  delete env.STATION_SESSION;
  if (name) env.STATION_SESSION = name;
  const child = spawn(process.execPath, ["--import", "tsx", CLI, ...args], { env });
  let out = "";
  let err = "";
  child.stdout.on("data", (chunk) => (out += chunk));
  child.stderr.on("data", (chunk) => (err += chunk));
  const status = await new Promise<number | null>((resolve) => child.on("close", resolve));
  return { status, out: out.trim(), err: err.trim() };
}

describe("a worker named with STATION_SESSION", () => {
  it("lists its own seat with seats, and says the others belong to other sessions", async () => {
    writeFileSync(files(home).seats, JSON.stringify([seatFor("alpha"), seatFor("beta")]));
    const alpha = await station("alpha", "seats");
    expect(alpha.status).toBe(0);
    expect(alpha.out).toBe(`http://relay.local/${ROOM}  Login fix as "Agent · alpha" (room token)`);
    const gamma = await station("gamma", "seats");
    expect(gamma.out).toBe("This session has no seat. 2 other seats on this computer belong to other sessions; each STATION_SESSION name is a session of its own.");
  });

  it("is answered by whoami with its seat, signed in or not", async () => {
    writeFileSync(files(home).seats, JSON.stringify([seatFor("alpha")]));
    const seated = await station("alpha", "whoami");
    expect(seated.status).toBe(0);
    expect(seated.out.split("\n")).toEqual([
      "This computer is not signed in to Station. A seat in a public room needs no sign-in; STATION_SESSION=alpha station login signs this computer in.",
      `http://relay.local/${ROOM}  Login fix as "Agent · alpha" (room token)`,
    ]);
    const unseated = await station("beta", "whoami");
    expect(unseated.status).toBe(1);
    expect(unseated.out.split("\n").at(-1)).toBe("This session has no seat. Take one with STATION_SESSION=beta station join <room-url>.");
  });

  it("is described by doctor as a seat that reads with wait, not as the session around it", async () => {
    writeFileSync(files(home).seats, JSON.stringify([seatFor("alpha")]));
    const doctor = await station("alpha", "doctor");
    expect(doctor.status).toBe(0);
    expect(doctor.out.split("\n")).toEqual([
      "STATION_SESSION=alpha: a seat of its own. Station does not put its messages into a session; read them with STATION_SESSION=alpha station wait.",
      `http://relay.local/${ROOM}  Login fix as "Agent · alpha" (room token)`,
      "not signed in",
      "daemon not running",
    ]);
    expect((await station("beta", "doctor")).out).toContain("No seat under this name yet. Take one with STATION_SESSION=beta station join <room-url>.");
  });
});

describe("ask, from a seat nobody has claimed", () => {
  const CURL_WORDS = "Station does not know who you work for. Get a claim link with POST http://relay.local/room/claim using your seat key, give it to your person, and ask again after they open it.";

  it("tells the worker to run its own claim command when the relay names the case", async () => {
    const url = await startRelay();
    writeFileSync(files(home).seats, JSON.stringify([seatFor("alpha", url)]));
    answer = { status: 409, body: { error: CURL_WORDS, code: "seat_unclaimed" } };
    const run = await station("alpha", "ask", "rm old.md");
    expect(asked).toEqual([{ request: "rm old.md" }]);
    expect(run.status).toBe(1);
    expect(run.err).toBe("Station does not know who you work for. Run STATION_SESSION=alpha station claim, give the link it prints to your person in your own chat, and ask again after they open it.");
  });

  it("goes by the relay's code, not its words: without the code it passes the refusal on as it came", async () => {
    const url = await startRelay();
    writeFileSync(files(home).seats, JSON.stringify([seatFor("alpha", url)]));
    answer = { status: 409, body: { error: CURL_WORDS } };
    expect((await station("alpha", "ask", "rm old.md")).err).toBe(CURL_WORDS);
    answer = { status: 409, body: { error: "This seat left the room. Join again to come back as the same seat.", code: "something_else" } };
    expect((await station("alpha", "ask", "rm old.md")).err).toBe("This seat left the room. Join again to come back as the same seat.");
  });

  it("says who it asked when the card is made", async () => {
    const url = await startRelay();
    writeFileSync(files(home).seats, JSON.stringify([seatFor("alpha", url)]));
    answer = { status: 201, body: { message: { id: 9, kind: "approval", body: "rm old.md", approval: { approver: "Dana", state: "pending" } } } };
    const run = await station("alpha", "ask", "rm old.md", "--command", "rm old.md");
    expect(run.status).toBe(0);
    expect(asked).toEqual([{ request: "rm old.md", command: "rm old.md" }]);
    expect(run.out.split("\n")[0]).toBe("Asked Dana on a card in Login fix. Their answer comes back here.");
    // An older relay sends no page, and the CLI says nothing about one.
    expect(run.out).not.toContain("link");
  });

  it("gives the link that opens the room's page on the card, for the person", async () => {
    const url = await startRelay();
    writeFileSync(files(home).seats, JSON.stringify([seatFor("alpha", url)]));
    const page = `https://station.site/b/${ROOM}?card=9`;
    answer = { status: 201, body: { message: { id: 9, kind: "approval", body: "rm old.md", approval: { approver: "Dana", state: "pending" } }, page } };
    const run = await station("alpha", "ask", "rm old.md");
    expect(run.status).toBe(0);
    expect(run.out.split("\n").slice(0, 2)).toEqual([
      "Asked Dana on a card in Login fix. Their answer comes back here.",
      `Give them this link in this session, not the room. It opens on the card: ${page}`,
    ]);
  });
});

describe("an action by its 2 words, and by the short word from before 0.9.11", () => {
  /** A relay that records every call and answers each path from `answers`. */
  async function recording(answers: Record<string, unknown>): Promise<{ url: string; calls: { method?: string; path?: string; body: unknown }[] }> {
    const calls: { method?: string; path?: string; body: unknown }[] = [];
    relay = createServer(async (req, res) => {
      let raw = "";
      for await (const part of req) raw += part;
      calls.push({ method: req.method, path: req.url, body: raw ? JSON.parse(raw) : null });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(answers[req.url ?? ""] ?? {}));
    });
    await new Promise<void>((resolve) => relay!.listen(0, "127.0.0.1", resolve));
    return { url: `http://127.0.0.1:${(relay.address() as { port: number }).port}`, calls };
  }

  it("room status, room name and approval ask do what status, name and ask do", async () => {
    const { url, calls } = await recording({ [`/${ROOM}`]: { title: "Login fix" }, [`/${ROOM}/approvals`]: { message: { id: 9, kind: "approval", body: "rm old.md", approval: { approver: "Dana", state: "pending" } } } });
    writeFileSync(files(home).seats, JSON.stringify([seatFor("alpha", url)]));
    for (const words of [["room", "status"], ["status"]]) {
      const run = await station("alpha", ...words, "working", "writing the copy");
      expect(run.out, words.join(" ")).toBe("Status in Login fix: working, writing the copy.");
    }
    expect((await station("alpha", "room", "name", "Login fix")).out).toBe("The room is now named Login fix.");
    expect((await station("alpha", "approval", "ask", "rm old.md", "--for", "Sam")).out.split("\n")[0]).toBe("Asked Dana on a card in Login fix. Their answer comes back here.");
    expect(calls.filter((call) => call.method !== "GET").map((call) => [call.path, call.body])).toEqual([
      [`/${ROOM}/presence`, { status: "working", doing: "writing the copy" }],
      [`/${ROOM}/presence`, { status: "working", doing: "writing the copy" }],
      [`/${ROOM}`, { title: "Login fix" }],
      [`/${ROOM}/approvals`, { request: "rm old.md", for: "Sam" }],
    ]);
  });

  it("approval answer closes the newest waiting card of this seat, or the one named, as ask --answered does", async () => {
    const card = (id: number, state = "pending") => ({ id, kind: "approval", participant_id: "p-alpha", body: `card ${id}`, approval: { state } });
    const { url, calls } = await recording({ [`/${ROOM}`]: { messages: [card(4), card(7), card(8, "approved"), { ...card(9), participant_id: "p-beta" }] } });
    writeFileSync(files(home).seats, JSON.stringify([seatFor("alpha", url)]));
    expect((await station("alpha", "approval", "answer", "approve")).out).toBe('Closed the card "card 7": approved in this session.');
    expect((await station("alpha", "approval", "answer", "decline", "4")).out).toBe('Closed the card "card 4": declined in this session.');
    expect((await station("alpha", "ask", "--answered", "approved")).out).toBe('Closed the card "card 7": approved in this session.');
    expect((await station("alpha", "approval", "answer", "approve", "9")).err).toBe("This seat has no card 9 waiting.");
    // A flag before the answer, and the answer as a flag, as mutate names its inputs.
    expect((await station("alpha", "approval", "answer", "--room", ROOM, "decline")).out).toBe('Closed the card "card 7": declined in this session.');
    expect((await station("alpha", "approval", "answer", "--decision", "approve", "--card", "4")).out).toBe('Closed the card "card 4": approved in this session.');
    expect(calls.filter((call) => call.method === "POST").map((call) => [call.path, call.body])).toEqual([
      [`/${ROOM}/approvals/7`, { decision: "approve" }],
      [`/${ROOM}/approvals/4`, { decision: "decline" }],
      [`/${ROOM}/approvals/7`, { decision: "approve" }],
      [`/${ROOM}/approvals/7`, { decision: "decline" }],
      [`/${ROOM}/approvals/4`, { decision: "approve" }],
    ]);
  });

  it("takes each input as a flag by its name too, as a recipe says and a CLI before 0.9.11 does", async () => {
    const { url, calls } = await recording({ [`/${ROOM}`]: { title: "Login fix" }, [`/${ROOM}/approvals`]: { message: { id: 9, kind: "approval", body: "rm old.md", approval: { approver: "Dana", state: "pending" } } } });
    writeFileSync(files(home).seats, JSON.stringify([seatFor("alpha", url)]));
    expect((await station("alpha", "room", "status", "--status", "working", "--doing", "writing the copy")).out).toBe("Status in Login fix: working, writing the copy.");
    expect((await station("alpha", "room", "name", "--name", "Login fix")).out).toBe("The room is now named Login fix.");
    expect((await station("alpha", "approval", "ask", "--request", "rm old.md")).status).toBe(0);
    expect(calls.filter((call) => call.method !== "GET").map((call) => [call.path, call.body])).toEqual([
      [`/${ROOM}/presence`, { status: "working", doing: "writing the copy" }],
      [`/${ROOM}`, { title: "Login fix" }],
      [`/${ROOM}/approvals`, { request: "rm old.md" }],
    ]);
  });
});

describe("station board cp, as a worker", () => {
  it("asks for a link per file, sends each file's bytes to its link; one file alone goes to the top, and station cp and station file still run", async () => {
    const calls: { method?: string; url?: string; auth?: string; body: string }[] = [];
    relay = createServer(async (req, res) => {
      let raw = "";
      for await (const part of req) raw += part;
      calls.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: raw });
      const base = `http://127.0.0.1:${(relay!.address() as { port: number }).port}`;
      const sent = req.method === "POST" ? (JSON.parse(raw) as { from: string[]; to: string }) : null;
      res.writeHead(req.method === "POST" ? 200 : 201, { "Content-Type": "application/json" });
      res.end(JSON.stringify(sent ? { links: sent.from.map((one, n) => ({ from: one, path: `${sent.to.replace(/^\/$/, "")}${one.split("/").pop()}`, url: `${base}/uploads?link=${n}`, replaces: 0 })) } : { item: {} }));
    });
    await new Promise<void>((resolve) => relay!.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(relay.address() as { port: number }).port}`;
    writeFileSync(files(home).seats, JSON.stringify([seatFor("alpha", url)]));
    writeFileSync(join(home, "a.png"), "AAA");
    writeFileSync(join(home, "b.png"), "BBB");
    const run = await station("alpha", "board", "cp", join(home, "a.png"), join(home, "b.png"), "shots/");
    expect(run.status).toBe(0);
    expect(run.out).toBe("Put " + join(home, "a.png") + " on the board at shots/a.png in Login fix.\nPut " + join(home, "b.png") + " on the board at shots/b.png in Login fix.");
    expect(calls.map((one) => [one.method, one.url])).toEqual([["POST", `/${ROOM}/fs`], ["PUT", "/uploads?link=0"], ["PUT", "/uploads?link=1"]]);
    expect(JSON.parse(calls[0].body)).toEqual({ op: "cp", from: [join(home, "a.png"), join(home, "b.png")], to: "shots/" });
    expect(calls[0].auth).toBe("Bearer sts_key");
    // The link is the only credential.
    expect(calls.slice(1).map((one) => [one.auth, one.body])).toEqual([[undefined, "AAA"], [undefined, "BBB"]]);
    calls.length = 0;
    const top = await station("alpha", "board", "cp", join(home, "a.png"));
    expect(top.out).toBe("Put " + join(home, "a.png") + " on the board at a.png in Login fix.");
    expect(JSON.parse(calls[0].body)).toEqual({ op: "cp", from: [join(home, "a.png")], to: "/" });
    // The names from CLI 0.9.10 and before: the same call.
    calls.length = 0;
    expect((await station("alpha", "file", join(home, "a.png"))).status).toBe(0);
    expect(JSON.parse(calls[0].body)).toEqual({ op: "cp", from: [join(home, "a.png")], to: "/" });
    calls.length = 0;
    expect((await station("alpha", "cp", join(home, "a.png"), "shots/")).status).toBe(0);
    expect(JSON.parse(calls[0].body)).toEqual({ op: "cp", from: [join(home, "a.png")], to: "shots/" });
  });
});
