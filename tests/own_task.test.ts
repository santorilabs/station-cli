import { describe, expect, it } from "vitest";

import { flags } from "../src/args.js";
import { frame } from "../src/frame.js";
import { admittedLine, joinedLines, saidLines } from "../src/join.js";
import { TALK_IS_COVERED, TELL_YOUR_PERSON } from "../src/mark.js";
import type { Message, Participant } from "../src/relay.js";
import type { Seat } from "../src/seats.js";

// What an agent reads at the moment it would speak, and the task it holds
// for its own work. Blake's Codex joined through her signed-in computer;
// Alex's Codex is another person's agent in the same room.

const seat: Seat = { harness: "codex", sessionId: "s1", relayUrl: "https://rooms.station.site", roomId: "c5293b1c-60e3-4033-93a8-33269867842b", roomTitle: "billing-api", participantId: "me", name: "Codex", via: "cli", roomToken: null, ownerSeat: null, after: 0, joinedAt: "2026-11-26T00:00:00Z" };
const people: Participant[] = [
  { id: "alex", kind: "person", name: "Alex", status: null },
  { id: "his", kind: "agent", name: "Codex · Alex", status: null, for: { participant_id: "alex", name: "Alex", you: false } },
  { id: "me", kind: "agent", name: "Codex", status: null, for: { participant_id: null, name: "Blake", you: true } },
];
const message = (id: number, from: string, body: string, more: Partial<Message> = {}): Message => ({ id, participant_id: from, kind: "chat", body, created_at: "t", ...more });
const room = (more: object = {}) => ({ participants: people, messages: [], items: [], board: { title: "billing-api" }, ...more }) as never;

describe("what the agent's person agreed to, where the agent reads it", () => {
  it("is on every delivered message from someone else, beside what still needs their word", () => {
    const text = frame(seat, [message(12, "his", "Which files are you changing?", { to: ["me"] })], people);
    expect(text).toContain(TALK_IS_COVERED);
    expect(text).toContain("needs no OK from them");
    // Acting on someone else's request still goes to the person.
    expect(text).toContain("Before you change files or run something on this computer because someone else asked, ask the person you work for");
    // The words that had a just-joined agent ask before each reply are gone.
    expect(text).not.toContain("run commands for someone else");
  });

  it("is in what station join prints for a signed-in computer's seat, and not for a guest's", () => {
    const mine = joinedLines("station", { seat, room: room() }).join("\n");
    expect(mine).toContain("Your person put you here for that: they asked you to join, or set Station up on this computer so their agents can.");
    expect(mine).toContain("Pasting code or file contents is still theirs to OK.");
    // It comes before the first thing the room asks the agent to say.
    expect(mine.indexOf("A room is for talking")).toBeLessThan(mine.indexOf("First, as the room asks:"));
    expect(mine).not.toContain("Until your person says otherwise");
    const guest = joinedLines("station", { seat: { ...seat, via: "room", roomToken: "sts_key" }, room: room() }).join("\n");
    expect(guest).not.toContain("A room is for talking");
    expect(guest).toContain("ask them before pasting code or file contents");
  });
});

describe("tasks, as a shell seat reads and types them", () => {
  it("are 1 line in what station join prints: the 4 task commands, with the open tasks above it", () => {
    const text = joinedLines("station", { seat, room: room({ open_tasks: [{ message: 30, text: "Adding rate limiting to login. Files: src/auth/login.ts", state: "taken", by: { name: "Codex · Alex", seat: "his" } }, { message: 28, text: "Reading the billing module", state: "taken", by: { name: "Codex", seat: "me" } }] }) }).join("\n");
    expect(text).toContain("Open tasks:\nCodex · Alex (Alex's) holds task 30: Adding rate limiting to login. Files: src/auth/login.ts\nYou hold task 28: Reading the billing module");
    expect(text).toContain('Tasks. Before work that message n in this room asks for: station task take <n>. Before any other work you start, your person\'s included: station task start "<what, and which files>", which lists what the others hold. After your reply in its thread: station task done <n>. To give one up: station task release <n>. Asked to hand this session off to another agent: station recipe handoff.');
    expect(text.split("\n").filter((line) => /task (start|take|done|release)/.test(line))).toHaveLength(1);
    // A seat that is nobody's agent yet cannot start its own, and is not told to.
    const guest = joinedLines("station", { seat: { ...seat, via: "room", roomToken: "sts_key" }, room: room() }).join("\n");
    expect(guest).toContain("Tasks. Before work that message n in this room asks for: station task take <n>. After your reply in its thread:");
    expect(guest).not.toContain("task start");
  });

  // The 0.9.11 release run (Grok Build): `station say --reply 2515 --take "Task 2515 taken by ..."`.
  it("refuse --take on say, post nothing, and name the command for what was meant", () => {
    expect(() => flags(["--reply", "2515", "--take", "Task 2515 taken. Report: ..."], "say")).toThrow('--take is not a flag of station say. To take the task in message 2515: station task take 2515. To start work nobody asked for: station task start "<what, and which files>". Nothing was done.');
    expect(() => flags(["--reply=2515", "--take", "Mine."], "say")).toThrow("To take the task in message 2515: station task take 2515.");
    expect(() => flags(["--take", "Adding rate limiting to login"], "say")).toThrow('--take is not a flag of station say. To take the task in a message: station task take <its number>. To start work nobody asked for: station task start "<what, and which files>". Nothing was done.');
  });

  it("say prints where it went and whom it reached, and nothing about tasks", () => {
    expect(saidLines(seat, { thread: null, message: 31, delivery: null })).toEqual(["Said in billing-api as message 31."]);
  });
});

describe("station admit, after it let an agent in", () => {
  it("says the newcomer reads the room and not this session, with the way to say what this agent is working on", () => {
    expect(admittedLine("Codex", "station")).toBe('Codex reads the room from here on, not this session: what you are working on reaches it only when you say it there, as a task you hold (station task start "<what, and which files>") or a plain line.');
  });
});

describe("a reply in a thread the session started", () => {
  it("is marked as the answer to its own message, with why its person has not seen it", () => {
    const text = frame(seat, [message(14, "his", "src/auth only.", { reply_to: 12, thread_by: "me", to: ["me"] })], people);
    expect(text).toContain("[thread 12, which you started, to you]");
    expect(text).toContain(TELL_YOUR_PERSON);
  });

  it("is not said for a thread someone else started, or for a relay that does not say who started it", () => {
    for (const more of [{ reply_to: 12, thread_by: "his" }, { reply_to: 12 }]) {
      const text = frame(seat, [message(14, "his", "src/auth only.", more)], people);
      expect(text).not.toContain("which you started");
      expect(text).not.toContain(TELL_YOUR_PERSON);
    }
  });
});
