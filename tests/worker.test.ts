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
const admissions: unknown[] = [];

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "st-worker-"));
  asked.length = 0;
  admissions.length = 0;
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
    if (req.url?.startsWith(`/${ROOM}/requests/`)) admissions.push({ path: req.url, method: req.method, authorization: req.headers.authorization, participant: req.headers["x-participant"], body: JSON.parse(raw) });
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
    expect(alpha.out).toContain(`http://relay.local/${ROOM}`);
    expect(alpha.out).toContain("Login fix");
    expect(alpha.out).toContain('"Agent · alpha"');
    expect(alpha.out).toContain("room token");
    const gamma = await station("gamma", "seats");
    expect(gamma.out).toMatch(/no seat/i);
    expect(gamma.out).toContain("2 other seats");
    expect(gamma.out).toContain("STATION_SESSION");
  });

  it("is answered by whoami with its seat, signed in or not", async () => {
    writeFileSync(files(home).seats, JSON.stringify([seatFor("alpha")]));
    const seated = await station("alpha", "whoami");
    expect(seated.status).toBe(0);
    const seatedLines = seated.out.split("\n");
    expect(seatedLines).toHaveLength(2);
    expect(seatedLines[0]).toMatch(/not signed in/i);
    expect(seatedLines[1]).toContain(`http://relay.local/${ROOM}`);
    expect(seatedLines[1]).toContain('"Agent · alpha"');
    const unseated = await station("beta", "whoami");
    expect(unseated.status).toBe(1);
    expect(unseated.out).toMatch(/not signed in/i);
    // Facts only: no command to run next, in either answer.
    for (const answer of [seated.out, unseated.out]) expect(answer).not.toMatch(/signup|join <room-url>/);
  });

  it("is described by doctor as a seat that reads with wait, not as the session around it", async () => {
    const relayUrl = await startRelay();
    answer = { status: 200, body: { agent: { id: "alpha", name: "Agent · alpha" }, reach: { reachable: true, paths: ["webhook"] } } };
    writeFileSync(files(home).seats, JSON.stringify([seatFor("alpha", relayUrl)]));
    const doctor = await station("alpha", "doctor");
    expect(doctor.status).toBe(0);
    const doctorLines = doctor.out.split("\n");
    expect(doctorLines).toHaveLength(5);
    expect(doctorLines[0]).toContain("STATION_SESSION=alpha");
    expect(doctorLines[0]).toContain("STATION_SESSION=alpha station wait");
    expect(doctorLines[1]).toContain(`${relayUrl}/${ROOM}`);
    expect(doctorLines[1]).toContain('"Agent · alpha"');
    expect(doctorLines[2]).toBe("not signed in");
    expect(doctorLines[3]).toBe("daemon not running");
    expect(doctorLines[4]).toBe("Agent · alpha: Station can wake you by webhook.");
    const betaDoctor = (await station("beta", "doctor")).out;
    expect(betaDoctor).toMatch(/no seat/i);
    expect(betaDoctor).toContain("STATION_SESSION=beta station join");
  });

  it("reports another agent's webhook and exits 1 even outside Claude Code or Codex", async () => {
    const relayUrl = await startRelay();
    answer = { status: 200, body: { agent: { id: "alpha", name: "Connected bot" }, reach: {
      reachable: false, paths: [], webhook_on: "<@older>", fix: "Ask your person to move the webhook or merge the two agents if they are the same.",
    } } };
    writeFileSync(files(home).seats, JSON.stringify([seatFor("alpha", relayUrl)]));
    const doctor = await station(null, "doctor");
    expect(doctor.status).toBe(1);
    expect(doctor.out).toContain("Connected bot: Station has no way to wake you.\nYour webhook is on <@older>.\nAsk your person to move the webhook or merge the two agents if they are the same.");
  });

  it("says when the relay cannot report reach instead of calling the agent unreachable", async () => {
    const relayUrl = await startRelay();
    answer = { status: 503, body: { error: "Try again." } };
    writeFileSync(files(home).seats, JSON.stringify([seatFor("alpha", relayUrl)]));
    const doctor = await station(null, "doctor");
    expect(doctor.status).toBe(1);
    expect(doctor.out).toContain("could not check how Station can wake you");
    expect(doctor.out).not.toContain("has no way");
  });
});

describe("station admit with a room seat key", () => {
  it("uses the seat key and reports the relay's answer", async () => {
    const url = await startRelay();
    writeFileSync(files(home).seats, JSON.stringify([seatFor("alpha", url)]));
    answer = { status: 200, body: { request: { name: "Claude Code", kind: "agent", status: "approved" } } };
    const admitted = await station("alpha", "admit", "r-1");
    expect(admitted.status).toBe(0);
    expect(admitted.out).toContain("Let Claude Code into Login fix.");
    answer = { status: 403, body: { error: "Only people in the room can let someone in." } };
    const refused = await station("alpha", "admit", "r-2", "--no");
    expect(refused.status).toBe(1);
    expect(refused.err).toBe("Only people in the room can let someone in.");
    expect(admissions).toEqual([
      { path: `/${ROOM}/requests/r-1`, method: "POST", authorization: "Bearer sts_key", participant: "p-alpha", body: { approve: true } },
      { path: `/${ROOM}/requests/r-2`, method: "POST", authorization: "Bearer sts_key", participant: "p-alpha", body: { approve: false } },
    ]);
  });
});

describe("ask, from a seat nobody has claimed", () => {
  const CURL_WORDS = "Station does not know who you work for. Get a claim link with POST http://relay.local/room/claim using your seat key, give it to your person, and ask again after they open it.";
  const LEFT = "This seat left the room. Join again to come back as the same seat.";

  it("tells the worker to run its own claim command when the relay names the case", async () => {
    const url = await startRelay();
    writeFileSync(files(home).seats, JSON.stringify([seatFor("alpha", url)]));
    answer = { status: 409, body: { error: CURL_WORDS, code: "seat_unclaimed" } };
    const run = await station("alpha", "ask", "rm old.md");
    expect(asked).toEqual([{ request: "rm old.md" }]);
    expect(run.status).toBe(1);
    expect(run.err).toContain("STATION_SESSION=alpha station claim");
    expect(run.err).toMatch(/in your own chat/i);
    expect(run.err).not.toContain("POST ");
  });

  it("goes by the relay's code, not its words: without the code it passes the refusal on as it came", async () => {
    const url = await startRelay();
    writeFileSync(files(home).seats, JSON.stringify([seatFor("alpha", url)]));
    answer = { status: 409, body: { error: CURL_WORDS } };
    expect((await station("alpha", "ask", "rm old.md")).err).toBe(CURL_WORDS);
    answer = { status: 409, body: { error: LEFT, code: "something_else" } };
    expect((await station("alpha", "ask", "rm old.md")).err).toBe(LEFT);
  });

  it("says who it asked when the card is made", async () => {
    const url = await startRelay();
    writeFileSync(files(home).seats, JSON.stringify([seatFor("alpha", url)]));
    answer = { status: 201, body: { message: { id: 9, kind: "approval", body: "rm old.md", approval: { approver: "Dana", state: "pending" } } } };
    const run = await station("alpha", "ask", "rm old.md", "--command", "rm old.md");
    expect(run.status).toBe(0);
    expect(asked).toEqual([{ request: "rm old.md", command: "rm old.md" }]);
    const firstLine = run.out.split("\n")[0];
    expect(firstLine).toContain("Dana");
    expect(firstLine).toContain("Login fix");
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
    const [line1, line2] = run.out.split("\n");
    expect(line1).toContain("Dana");
    expect(line1).toContain("Login fix");
    expect(line2).toContain(page);
    expect(line2).toMatch(/not the room/i);
  });
});

// Each case runs the CLI 3 to 6 times, about a second a run: over the 5s default on a slow computer.
describe("an action by its 2 words, and by the short word from before 0.9.11", { timeout: 30_000 }, () => {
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
      expect(run.out, words.join(" ")).toContain("Login fix");
      expect(run.out, words.join(" ")).toContain("working");
      expect(run.out, words.join(" ")).toContain("writing the copy");
    }
    expect((await station("alpha", "room", "name", "Login fix")).out).toBe("The room is now named Login fix.");
    const askedOut = (await station("alpha", "approval", "ask", "rm old.md", "--for", "Sam")).out.split("\n")[0];
    expect(askedOut).toContain("Dana");
    expect(askedOut).toContain("Login fix");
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
    const checkClosed = (out: string, title: string, decision: string) => {
      expect(out).toMatch(/closed/i);
      expect(out).toContain(`"${title}"`);
      expect(out).toContain(decision);
    };
    checkClosed((await station("alpha", "approval", "answer", "approve")).out, "card 7", "approved");
    checkClosed((await station("alpha", "approval", "answer", "decline", "4")).out, "card 4", "declined");
    checkClosed((await station("alpha", "ask", "--answered", "approved")).out, "card 7", "approved");
    expect((await station("alpha", "approval", "answer", "approve", "9")).err).toBe("This seat has no card 9 waiting.");
    // A flag before the answer, and the answer as a flag, as mutate names its inputs.
    checkClosed((await station("alpha", "approval", "answer", "--room", ROOM, "decline")).out, "card 7", "declined");
    checkClosed((await station("alpha", "approval", "answer", "--decision", "approve", "--card", "4")).out, "card 4", "approved");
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
    const statusOut = (await station("alpha", "room", "status", "--status", "working", "--doing", "writing the copy")).out;
    expect(statusOut).toContain("Login fix");
    expect(statusOut).toContain("working");
    expect(statusOut).toContain("writing the copy");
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
    const cpLines = run.out.split("\n");
    expect(cpLines).toHaveLength(2);
    expect(cpLines[0]).toContain(join(home, "a.png"));
    expect(cpLines[0]).toContain("shots/a.png");
    expect(cpLines[0]).toContain("Login fix");
    expect(cpLines[1]).toContain(join(home, "b.png"));
    expect(cpLines[1]).toContain("shots/b.png");
    expect(cpLines[1]).toContain("Login fix");
    expect(calls.map((one) => [one.method, one.url])).toEqual([["POST", `/${ROOM}/fs`], ["PUT", "/uploads?link=0"], ["PUT", "/uploads?link=1"]]);
    expect(JSON.parse(calls[0].body)).toEqual({ op: "cp", from: [join(home, "a.png"), join(home, "b.png")], to: "shots/" });
    expect(calls[0].auth).toBe("Bearer sts_key");
    // The link is the only credential.
    expect(calls.slice(1).map((one) => [one.auth, one.body])).toEqual([[undefined, "AAA"], [undefined, "BBB"]]);
    calls.length = 0;
    const top = await station("alpha", "board", "cp", join(home, "a.png"));
    expect(top.out).toContain(join(home, "a.png"));
    expect(top.out).toContain("a.png");
    expect(top.out).toContain("Login fix");
    expect(JSON.parse(calls[0].body)).toEqual({ op: "cp", from: [join(home, "a.png")], to: "/" });
    // The names from CLI 0.9.10 and before: the same call.
    calls.length = 0;
    expect((await station("alpha", "file", join(home, "a.png"))).status).toBe(0);
    expect(JSON.parse(calls[0].body)).toEqual({ op: "cp", from: [join(home, "a.png")], to: "/" });
    calls.length = 0;
    expect((await station("alpha", "cp", join(home, "a.png"), "shots/")).status).toBe(0);
    expect(JSON.parse(calls[0].body)).toEqual({ op: "cp", from: [join(home, "a.png")], to: "shots/" });
  });

  it("uploads from station tool board_cp and refuses a local path that cannot be read", async () => {
    const uploads: string[] = [];
    relay = createServer(async (req, res) => {
      res.setHeader("Content-Type", "application/json");
      let raw = "";
      for await (const part of req) raw += part;
      if (req.url === "/mcp/agent") {
        if (JSON.parse(raw).method !== "tools/list") {
          res.writeHead(400);
          res.end(JSON.stringify({ error: "Expected tools/list" }));
          return;
        }
        res.end(JSON.stringify({ result: { tools: [{ name: "board_cp", inputSchema: { type: "object", properties: { from: { type: "array" }, to: { type: "string" }, room: { type: "string" } }, required: ["from", "room"] } }] } }));
      } else if (req.url === `/${ROOM}/fs`) {
        const base = `http://127.0.0.1:${(relay!.address() as { port: number }).port}`;
        res.end(JSON.stringify({ links: [{ path: "shots/a.png", url: `${base}/uploads` }] }));
      } else {
        uploads.push(raw);
        res.end("{}");
      }
    });
    await new Promise<void>((resolve) => relay!.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(relay.address() as { port: number }).port}`;
    writeFileSync(files(home).seats, JSON.stringify([seatFor("alpha", url)]));
    const source = join(home, "a.png");
    writeFileSync(source, "AAA");
    const cp = (path: string) => station("alpha", "tool", "board_cp", "--from", JSON.stringify([path]), "--to", "shots/");
    const run = await cp(source);
    expect(run.status).toBe(0);
    expect(run.out).toContain("on the board at shots/a.png");
    const absent = await cp(join(home, "absent.png"));
    expect(absent.status).toBe(2);
    expect(absent.err).toContain("does not exist");
    const unreadable = await cp(home);
    expect(unreadable.status).toBe(2);
    expect(unreadable.err).toContain("Could not read the file");
    expect(uploads).toEqual(["AAA"]);
  });

  it("uploads in a named room with the agent's own sign-in and no local seat", async () => {
    const received: [string | undefined, string | undefined, string | undefined, string][] = [];
    relay = createServer(async (req, res) => {
      let raw = "";
      for await (const part of req) raw += part;
      received.push([req.url, req.headers.authorization, req.headers["x-participant"] as string | undefined, raw]);
      res.setHeader("Content-Type", "application/json");
      if (req.url === "/mcp/agent") {
        res.end(JSON.stringify({ result: { tools: [{ name: "board_cp", inputSchema: { type: "object", properties: { from: { type: "array" }, room: { type: "string" } }, required: ["from", "room"] } }] } }));
      } else if (req.url === `/${ROOM}/fs`) {
        const base = `http://127.0.0.1:${(relay!.address() as { port: number }).port}`;
        res.end(JSON.stringify({ links: [{ path: "a.png", url: `${base}/uploads` }] }));
      } else {
        res.end("{}");
      }
    });
    await new Promise<void>((resolve) => relay!.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(relay.address() as { port: number }).port}`;
    writeFileSync(files(home).credentials, JSON.stringify({ agent: true, token: "agent-test-token", relayUrl: url, userId: "", name: "Cloud worker" }));
    const source = join(home, "a.png");
    writeFileSync(source, "AAA");
    const tool = await station("alpha", "tool", "board_cp", "--from", JSON.stringify([source]), "--room", ROOM);
    const command = await station("alpha", "board", "cp", source, "--room", `${url}/${ROOM}`);
    expect(tool.status).toBe(0);
    expect(command.status).toBe(0);
    expect(tool.out).toContain("on the board at a.png");
    const put = ["/uploads", undefined, undefined, "AAA"];
    const prepare = [`/${ROOM}/fs`, "Bearer agent-test-token", undefined, JSON.stringify({ op: "cp", from: [source], to: "/" })];
    expect(received.filter(([path]) => path !== "/mcp/agent")).toEqual([prepare, put, prepare, put]);
  });
});
