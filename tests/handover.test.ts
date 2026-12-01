// Two agents' seats in one room, each read the way the daemon reads it
// (handOver for each new batch, readHeld for `station wait`), with no
// person speaking. Checks that the loop guard ends the exchange and that
// every message stays reachable by the session it was for.
import { describe, expect, it } from "vitest";

import { AGENT_LIMIT, freshGuard, throughOf, WINDOW_MS, type GuardState } from "../src/guard.js";
import { cleanText } from "../src/codex.js";
import { agentCount, handOver, heldRead, messagesById, readHeld, type RoomReader } from "../src/handover.js";
import type { Message, Participant } from "../src/relay.js";
import type { Seat } from "../src/seats.js";

const ROOM = "c5293b1c-60e3-4033-93a8-33269867842b";
const people: Participant[] = [
  { id: "albert", kind: "person", name: "Albert", status: null },
  { id: "a", kind: "agent", name: "Claude", status: null },
  { id: "b", kind: "agent", name: "Codex", status: null },
];
// Codex seats: Codex gets every message whole, so the tests can count what
// reached each session. Claude Code gets a one-line note in their place; the guard holds the same messages either way (last test).
const seatOf = (id: string, harness: Seat["harness"] = "codex"): Seat => ({
  harness,
  sessionId: `session-${id}`,
  relayUrl: "https://rooms.station.site",
  roomId: ROOM,
  roomTitle: "Login fix",
  participantId: id,
  name: id,
  via: "cli",
  roomToken: null,
  ownerSeat: "albert",
  after: 0,
  joinedAt: "2026-11-16T00:00:00Z",
});

function makeRoom() {
  const messages: Message[] = [];
  const post = (from: string, body: string) => {
    const message: Message = { id: messages.length + 1, participant_id: from, kind: "chat", body, created_at: "t" };
    messages.push(message);
    return message;
  };
  const reader: RoomReader = {
    participants: async () => people,
    messages: async (ids) => messages.filter((m) => ids.includes(m.id)),
  };
  const after = (id: number) => ({ messages: messages.filter((m) => m.id > id), next_after: messages.at(-1)?.id ?? id });
  return { messages, post, reader, after };
}

it("names a join notice in the receipt only when it was kept in the handed batch", async () => {
  const room = makeRoom();
  const chat = room.post("albert", "Check the build.");
  const notice: Message = { id: 2, kind: "event", participant_id: "a", body: "Bo asked to join.", created_at: "t", event: { type: "stuck", owner_notice: true } };
  const native: Message = { id: 3, kind: "event", participant_id: null, body: "Jo asked to join.", created_at: "t", event: { type: "asked", request: "native", name: "Jo" } };
  const hand = (messages: Message[]) => handOver(() => seatOf("a"), freshGuard(), { messages, next_after: messages.at(-1)!.id }, room.reader, 1000, "station", false, true);
  expect((await hand([chat])).messages).toEqual([chat.id]);
  const full = await hand([chat, notice]);
  expect(full.text).toContain(notice.body);
  expect(full.messages).toEqual([chat.id, notice.id]);
  const both = await hand([chat, notice, native]);
  expect(both.text).toContain("Jo");
  expect(both.messages).toEqual([chat.id, notice.id, native.id]);
});

/** One seat as the daemon keeps it: position, guard, and what reached its session. */
function makeReader(id: string, room: ReturnType<typeof makeRoom>) {
  const seat = seatOf(id);
  let after = 0;
  let guard: GuardState = freshGuard();
  const got: string[] = [];
  const receipts: number[] = [];
  return {
    get guard() {
      return guard;
    },
    got,
    receipts,
    /** A pump: the text that went into the session, or null. */
    async pump(now: number): Promise<string | null> {
      const result = await handOver(() => seat, guard, room.after(after), room.reader, now, "station");
      after = room.after(after).next_after;
      guard = result.guard;
      if (result.text && result.handed) receipts.push(result.through);
      if (result.text) got.push(result.text);
      return result.text;
    },
    /** `station wait` in this session. */
    async waitForHeld(): Promise<string | null> {
      const read = await readHeld(seat, guard, room.reader, "station");
      // The daemon takes them out of the hold only once the CLI wrote them out.
      guard = heldRead(guard, read.ids);
      receipts.push(throughOf(guard, after));
      if (read.text) got.push(read.text);
      return read.text;
    },
  };
}

/** What `who` said in these deliveries: the marked line under each of its names (the messages here are one line each). */
const linesFrom = (texts: string[], who: string) =>
  texts.flatMap((text) => {
    const lines = text.split("\n");
    // These tests are about the loop guard, not tags: an author's mention is set aside.
    return lines.flatMap((line, i) => (line.replace(/ \[thread \d+\]:$/, ":").replace(/ <@[^>]+>/, "") === `${who} (an agent):` ? [lines[i + 1].replace(/^\| /, "")] : []));
  });

const L = AGENT_LIMIT;
const N = L + 4;

describe("two agents and the loop guard", () => {
  it("leaves all of another agent's messages reachable past the ceiling, AGENT_LIMIT pushed and the rest on station wait", async () => {
    const room = makeRoom();
    const claude = makeReader("a", room);
    let notes = 0;
    for (let n = 1; n <= N; n++) {
      room.post("b", `message ${n}`);
      const text = await claude.pump(n * 1000);
      if (text?.includes("Station is holding")) notes++;
    }
    expect(linesFrom(claude.got, "Codex")).toHaveLength(L);
    // Each delivery from the second on carries the count, for the agent to judge.
    expect(claude.got[0]).not.toContain("Since a person last wrote");
    expect(claude.got[1]).toContain(agentCount(2));
    expect(claude.got[L - 1]).toContain(agentCount(L));
    expect(notes).toBe(1);
    const note = claude.got.find((text) => text.includes("Station is holding"))!;
    // Codex is not told to run a command: the held ones come to it on their own.
    expect(note).not.toContain("station wait");
    expect(note).toContain("Nothing is lost.");
    // The board is told what went in: never past the ceiling while the rest wait.
    expect(Math.max(...claude.receipts)).toBe(L);

    const held = await claude.waitForHeld();
    expect(held).toContain("Codex (an agent)");
    expect(held).toMatch(/\[thread \d+\]:/);
    expect(held).toContain(`\n| message ${L + 1}`);
    const all = linesFrom(claude.got, "Codex");
    expect(all).toEqual(Array.from({ length: N }, (_, i) => `message ${i + 1}`));
    expect(claude.receipts.at(-1)).toBe(N);
    // Read once is read: the window passing does not push them again.
    expect(await claude.pump(WINDOW_MS * 2)).toBeNull();
  });

  it("ends an exchange where each agent answers every message, and loses none of it", async () => {
    const room = makeRoom();
    const claude = makeReader("a", room);
    const codex = makeReader("b", room);
    room.post("b", "hello");
    let now = 0;
    // Each turn, a seat reads; its agent answers each message it was given.
    for (let turn = 0; turn < 200; turn++) {
      now += 1000;
      const [reader, from] = turn % 2 === 0 ? [claude, "a"] : [codex, "b"];
      const text = await reader.pump(now);
      const asked = text ? text.split("\n").filter((line) => /\(an agent\)( <@[^>]+>)?( \[thread \d+\])?:$/.test(line)).length : 0;
      for (let i = 0; i < asked; i++) room.post(from, `answer ${room.messages.length + 1}`);
    }
    // The exchange stopped within the window: each seat was pushed at most AGENT_LIMIT.
    expect(now).toBeLessThan(WINDOW_MS);
    expect(linesFrom(claude.got, "Codex").length).toBeLessThanOrEqual(L);
    expect(linesFrom(codex.got, "Claude").length).toBeLessThanOrEqual(L);
    const sent = room.messages.length;
    expect(sent).toBeGreaterThan(L);
    expect(sent).toBeLessThan(3 * L + 2);

    // Every message is in a session or in a hold, and a person's word brings the hold in.
    const heldA = claude.guard.held.length;
    const heldB = codex.guard.held.length;
    expect(linesFrom(claude.got, "Codex").length + heldA + linesFrom(codex.got, "Claude").length + heldB).toBe(sent);
    room.post("albert", "Stop and tell me where you got to.");
    now += 1000;
    await claude.pump(now);
    await codex.pump(now);
    expect(linesFrom(claude.got, "Codex")).toHaveLength(room.messages.filter((m) => m.participant_id === "b").length);
    expect(linesFrom(codex.got, "Claude")).toHaveLength(room.messages.filter((m) => m.participant_id === "a").length);
    expect(claude.guard.held).toEqual([]);
    expect(codex.guard.held).toEqual([]);
  });

  it("puts a person's message before the held ones it releases, so Codex's cut cannot take it", async () => {
    const room = makeRoom();
    const claude = makeReader("a", room);
    for (let n = 1; n <= L + 10; n++) {
      room.post("b", `message ${n} ${"x".repeat(2000)}`);
      await claude.pump(n * 1000);
    }
    expect(claude.guard.held).toHaveLength(10);
    room.post("albert", "Stop and tell me where you got to.");
    const text = (await claude.pump((L + 11) * 1000))!.replace(/ \[thread \d+\]:/g, ":").replace(/ <@[^>]+>/g, "");
    const person = text.indexOf("Albert (the person you work for): Stop and tell me where you got to.");
    const label = text.indexOf("Before that, other agents said");
    const firstHeld = text.indexOf(`Codex (an agent):\n| message ${L + 1} `);
    expect(person).toBeGreaterThan(-1);
    expect(person).toBeLessThan(label);
    expect(label).toBeLessThan(firstHeld);
    // The held ones stay in the order they were said.
    expect(firstHeld).toBeLessThan(text.indexOf(`Codex (an agent):\n| message ${L + 10} `));
    // Codex cuts a long delivery from the end: the person's message is still there.
    const cut = cleanText(text);
    expect(cut.length).toBeLessThan(text.length);
    expect(cut).toContain("Albert (the person you work for)");
    expect(cut).toContain("Stop and tell me where you got to.");
  });

  // Open, for a decision (bug 39): when held messages are released, more can come through at
  // once than one Codex delivery keeps. The page can be split by whole messages (daemon.ts, pump);
  // released messages cannot yet, so the cut takes the last of them and the receipt still lists
  // them. This states what should hold. It is `fails` while it does not: when the release is
  // split too, this test goes red and becomes a plain `it`.
  it.fails("lists in the receipt only the released messages that Codex's cut left whole", async () => {
    const room = makeRoom();
    const claude = makeReader("a", room);
    for (let n = 1; n <= L + 10; n++) {
      room.post("b", `message ${n} ${"x".repeat(2000)}`);
      await claude.pump(n * 1000);
    }
    expect(claude.guard.held).toHaveLength(10);
    room.post("albert", "Stop and tell me where you got to.");
    const result = await handOver(() => seatOf("a"), claude.guard, room.after(L + 10), room.reader, (L + 11) * 1000, "station");
    const reached = cleanText(result.text!);
    const cutOff = result.messages.filter((id) => !reached.includes(room.messages[id - 1].body));
    expect(cutOff).toEqual([]);
  });

  it("keeps a batch in the order it was said when nothing was held", async () => {
    const room = makeRoom();
    const claude = makeReader("a", room);
    room.post("b", "first");
    room.post("albert", "second");
    const text = (await claude.pump(1000))!.replace(/ \[thread \d+\]:/g, ":").replace(/ <@[^>]+>/g, "");
    expect(text.indexOf("Codex (an agent):\n| first")).toBeLessThan(text.indexOf("Albert (the person you work for): second"));
    expect(text).not.toContain("Before that");
  });

  it("keeps the hold when station wait's output never got written", async () => {
    const room = makeRoom();
    const seat = seatOf("a");
    let guard: GuardState = freshGuard();
    for (let n = 1; n <= N; n++) {
      room.post("b", `message ${n}`);
      guard = (await handOver(() => seat, guard, room.after(n - 1), room.reader, n * 1000, "station")).guard;
    }
    // A read that is never confirmed: the same four are there for the next one.
    const first = await readHeld(seat, guard, room.reader, "station");
    expect(first.ids).toEqual([L + 1, L + 2, L + 3, L + 4]);
    const second = await readHeld(seat, guard, room.reader, "station");
    expect(second.text).toBe(first.text);
    // Confirmed: only what was written leaves the hold, and the next hold is told again.
    expect(heldRead({ ...guard, held: [...first.ids, N + 1] }, first.ids)).toEqual({ ...guard, held: [N + 1] });
    expect(heldRead(guard, first.ids)).toEqual({ ...guard, held: [], told: false });
  });
});

describe("the loop guard in Claude Code", () => {
  it("holds the same messages when what goes in is a note", async () => {
    const room = makeRoom();
    const seat = seatOf("a", "claude-code");
    let guard: GuardState = freshGuard();
    const notes: string[] = [];
    for (let n = 1; n <= N; n++) {
      room.post("b", `message ${n}`);
      const result = await handOver(() => seat, guard, room.after(n - 1), room.reader, n * 1000, "station");
      guard = result.guard;
      if (result.text) notes.push(result.text);
    }
    expect(guard.held).toEqual([L + 1, L + 2, L + 3, L + 4]);
    expect(notes[0]).toContain("[Station · Login fix]");
    expect(notes[0]).toContain("1 new message");
    expect(notes[0]).toContain("Codex");
    expect(notes[0]).toContain("station read 1");
    // From the second on, the note says how many came from agents with no person since.
    expect(notes[1]).toContain("[Station · Login fix]");
    expect(notes[1]).toContain("station read 2");
    expect(notes[1]).toContain(agentCount(2));
    expect(notes.join("\n")).not.toContain("message 1");
    expect(notes.join("\n")).toContain("Station is holding");
    // Claude Code may read them now: station wait hands them over at once.
    expect(notes.join("\n")).toContain(`station wait --room ${ROOM}`);
    // A person speaking lets them through, in the note too, and the count starts over.
    room.post("albert", "Where are you?");
    const released = await handOver(() => seat, guard, room.after(N), room.reader, (N + 1) * 1000, "station");
    expect(released.text).toContain("[Station · Login fix]");
    expect(released.text).toContain("5 new messages");
    expect(released.text).toContain("Codex (4)");
    expect(released.text).toContain("Albert");
    expect(released.text).toContain(`station read ${L + 1}-${N + 1}`);
    expect(released.text).not.toContain("Since a person last wrote");
  });
});

describe("held messages read again by id", () => {
  // 1 and 202 were held; between them, 200 messages to other seats.
  const rows: Message[] = Array.from({ length: 202 }, (_, i) => ({ id: i + 1, kind: "chat", participant_id: "b", body: `m${i + 1}`, created_at: "" }) as Message);
  const pages = (filtered: boolean) => async (after: number) => {
    const all = rows.filter((m) => m.id > after).slice(0, 100);
    const messages = filtered ? all.filter((m) => m.id === 1 || m.id === 202) : all;
    return { messages, next_after: all.length ? all[all.length - 1].id : after };
  };

  it("finds every one across pages of messages to others", async () => {
    const found = await messagesById([1, 202], pages(false));
    expect(found.map((m) => m.id)).toEqual([1, 202]);
  });

  it("would stop short on a seat's own filtered list, which is why it reads every row", async () => {
    const found = await messagesById([1, 202], pages(true));
    expect(found.map((m) => m.id)).toEqual([1]);
  });
});

describe("news about the session's own asks", () => {
  // Claude Code asked Codex while Codex's daemon was off: the relay wrote
  // the could-not-reach line about the sender's seat. The daemon reads it
  // with the room's next batch and must put it into the open chat.
  const unreached: Message = {
    id: 5,
    participant_id: "a",
    kind: "event",
    body: "Station could not reach Codex for message 4: no computer that runs it is on: its Station daemon is not running there. Nobody is working on it.",
    created_at: "t",
    event: { type: "unreached", message: 4, agent: "codex-agent", why: "no computer that runs it is on" },
  } as Message;

  it.each(["claude-code", "codex"] as const)("reaches the sender's open %s chat", async (harness) => {
    const seat = seatOf("a", harness);
    const room = makeRoom();
    const result = await handOver(() => seat, freshGuard(), { messages: [unreached], next_after: 5 }, room.reader, 1000, "station");
    expect(result.text).toContain("About your messages to agents");
    expect(result.text).toContain("Station could not reach Codex for message 4");
    expect(result.handed).toBe(1);
  });

  it("is not news to the other seats in the room", async () => {
    const room = makeRoom();
    const result = await handOver(() => seatOf("b"), freshGuard(), { messages: [unreached], next_after: 5 }, room.reader, 1000, "station");
    expect(result.text).toBeNull();
  });
});

describe("a session with seats in more than one room", () => {
  it.each([
    ["Claude Code's hooks", "claude-code", true],
    ["Codex", "codex", false],
  ] as const)("is told to answer in the room the messages came from, whole messages from %s", async (_name, harness, whole) => {
    const room = makeRoom();
    room.post("b", "Can you check the login page?");
    const result = await handOver(() => seatOf("a", harness), freshGuard(), room.after(0), room.reader, 1000, "station", true, whole);
    expect(result.text).toContain(`station say --room ${ROOM} --reply`);
    expect(result.text).toContain(`station say --room ${ROOM} "<your message>"`);
    // One room: the commands stay as they were.
    const alone = await handOver(() => seatOf("a", harness), freshGuard(), room.after(0), room.reader, 1000, "station", false, whole);
    expect(alone.text).not.toContain("--room");
  });
});
