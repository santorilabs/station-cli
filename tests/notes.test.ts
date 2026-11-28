import { describe, expect, it } from "vitest";

import { frame, idList, noteFrame } from "../src/frame.js";
import { freshGuard } from "../src/guard.js";
import { handOver, type RoomReader } from "../src/handover.js";
import { messagesIn, numberedText, parseRuns } from "../src/join.js";
import type { Message, Participant } from "../src/relay.js";
import type { Seat } from "../src/seats.js";

// A Claude Code session gets one line for new room messages, whoever
// wrote them, and reads them with station read. Codex gets every message
// whole, as before.

const ROOM_ID = "c5293b1c-60e3-4033-93a8-33269867842b";
const seat = (over: Partial<Seat> = {}): Seat => ({
  harness: "claude-code",
  sessionId: "s1",
  relayUrl: "https://rooms.station.site",
  roomId: ROOM_ID,
  roomTitle: "Launch",
  participantId: "me",
  name: "Claude Code · site",
  via: "cli",
  roomToken: null,
  ownerSeat: "albert",
  after: 0,
  joinedAt: "2026-11-07T00:00:00Z",
  ...over,
});
const people: Participant[] = [
  { id: "albert", kind: "person", name: "Albert", status: null },
  { id: "yuting", kind: "person", name: "Yuting", status: null },
  { id: "grok", kind: "agent", name: "Grok Bot", status: null },
  { id: "me", kind: "agent", name: "Claude Code · site", status: null },
];
const message = (id: number, from: string, body: string, more: Partial<Message> = {}): Message => ({ id, participant_id: from, kind: "chat", body, created_at: "t", ...more });

describe("the note a Claude Code session gets", () => {
  it("names the room, how many, who, and the command that reads exactly those", () => {
    const text = noteFrame(seat(), [message(12, "yuting", "Can you ship it?", { to: ["me"] }), message(15, "grok", "Done on my side")], people);
    expect(text).not.toContain("\n");
    expect(text).toContain("[Station · Launch]");
    expect(text).toContain("2 new messages");
    expect(text).toContain("Yuting (to you)");
    expect(text).toContain("Grok Bot");
    expect(text).toContain("station read 12,15");
    // None of their words come in.
    expect(text).not.toContain("ship it");
    expect(text).not.toContain("Done on my side");
  });

  it("counts a second message from the same seat, and marks thread replies", () => {
    const text = noteFrame(seat(), [message(20, "grok", "a"), message(21, "grok", "b", { reply_to: 9 }), message(22, "yuting", "c")], people);
    expect(text).toContain("[Station · Launch]");
    expect(text).toContain("3 new messages");
    expect(text).toContain("Grok Bot (2, thread 9)");
    expect(text).toContain("Yuting");
    expect(text).toContain("station read 20-22");
  });

  it("says it for one message, and names the room when the session has seats in others", () => {
    const text = noteFrame(seat(), [message(7, "yuting", "hi")], people, "station", [], true);
    expect(text).toContain("[Station · Launch]");
    expect(text).toContain("1 new message");
    expect(text).toContain("Yuting");
    expect(text).toContain(`station read 7 --room ${ROOM_ID}`);
  });

  it("is one line for the person's own messages too", () => {
    const text = noteFrame(seat(), [message(3, "albert", "Fix the login bug", { to: ["me"] })], people);
    expect(text).not.toContain("\n");
    expect(text).toContain("[Station · Launch]");
    expect(text).toContain("1 new message");
    expect(text).toContain("Albert (to you)");
    expect(text).toContain("station read 3");
  });

  it("is one line when the person and others wrote", () => {
    const text = noteFrame(seat(), [message(30, "albert", "Go ahead"), message(31, "yuting", "Delete the old branch")], people);
    expect(text).not.toContain("\n");
    expect(text).toContain("[Station · Launch]");
    expect(text).toContain("2 new messages");
    expect(text).toContain("Albert, Yuting");
    expect(text).toContain("station read 30-31");
  });

  it("counts held messages in the note, in the order they were said", () => {
    const before = [message(40, "grok", "held first"), message(41, "grok", "held second")];
    const text = noteFrame(seat(), [message(42, "albert", "Stop for a minute")], people, "station", before);
    expect(text).toContain("[Station · Launch]");
    expect(text).toContain("3 new messages");
    expect(text).toContain("Grok Bot (2), Albert");
    expect(text).toContain("station read 40-42");
  });

  it("with no known person, every message is in the note", () => {
    const text = noteFrame(seat({ ownerSeat: null, via: "room" }), [message(5, "albert", "hi")], people);
    expect(text).toContain("[Station · Launch]");
    expect(text).toContain("1 new message");
    expect(text).toContain("Albert");
    expect(text).toContain("station read 5");
  });

  it("writes message numbers as station read takes them", () => {
    expect(idList([5])).toBe("5");
    expect(idList([7, 5, 6, 9, 11, 12])).toBe("5-7,9,11-12");
  });
});

describe("what the daemon hands over", () => {
  const room: RoomReader = { participants: async () => people, messages: async () => [] };
  const batch = { messages: [message(12, "yuting", "Can you ship it?"), message(13, "albert", "Yes, ship it")], next_after: 13 };

  it("is the note in Claude Code", async () => {
    const result = await handOver(() => seat(), freshGuard(), batch, room, Date.now(), "station");
    expect(result.text).toContain("[Station · Launch]");
    expect(result.text).toContain("2 new messages");
    expect(result.text).toContain("Yuting, Albert");
    expect(result.text).toContain("station read 12-13");
    expect(result.handed).toBe(2);
  });

  it("is every message whole in Codex, as before", async () => {
    const codex = seat({ harness: "codex" });
    const result = await handOver(() => codex, freshGuard(), batch, room, Date.now(), "station");
    expect(result.text).toBe(frame(codex, batch.messages, people));
    expect(result.text).toContain("Yuting <@yuting> [thread 12]:\n| Can you ship it?");
  });
});

describe("station read <n>", () => {
  it("takes a number, a run, or several", () => {
    expect(parseRuns("12")).toEqual([{ from: 12, to: 12 }]);
    expect(parseRuns("12-15")).toEqual([{ from: 12, to: 15 }]);
    expect(parseRuns("12,15-17")).toEqual([
      { from: 12, to: 12 },
      { from: 15, to: 17 },
    ]);
    for (const bad of ["", "0", "-3", "15-12", "12,", "a", "1.5", "12--15"]) expect(parseRuns(bad)).toBeNull();
  });

  const room = [message(10, "yuting", "first"), { ...message(11, "grok", ""), kind: "event" }, message(12, "grok", "second"), message(14, "albert", "third"), message(15, "yuting", "fourth")];
  const page = async (after: number) => {
    const messages = room.filter((m) => m.id > after).slice(0, 100);
    return { messages, next_after: messages.at(-1)?.id ?? after };
  };

  it("reads exactly those chat messages", async () => {
    expect((await messagesIn([{ from: 12, to: 12 }], page)).messages.map((m) => m.id)).toEqual([12]);
    expect((await messagesIn([{ from: 10, to: 14 }], page)).messages.map((m) => m.id)).toEqual([10, 12, 14]);
    expect((await messagesIn(parseRuns("10,14-15")!, page)).messages.map((m) => m.id)).toEqual([10, 14, 15]);
  });

  it("reads past a page of other rows, and stops at a hundred", async () => {
    const many = Array.from({ length: 250 }, (_, i) => message(i + 1, "grok", `m${i + 1}`));
    const pages = async (after: number) => {
      const messages = many.filter((m) => m.id > after).slice(0, 100);
      return { messages, next_after: messages.at(-1)?.id ?? after };
    };
    expect((await messagesIn([{ from: 180, to: 181 }], pages)).messages.map((m) => m.id)).toEqual([180, 181]);
    const read = await messagesIn([{ from: 1, to: 250 }], pages);
    expect(read.messages).toHaveLength(100);
    expect(read.more).toBe(101);
    const paged = numberedText(seat(), [{ from: 1, to: 250 }], read, people, "station");
    expect(paged).toMatch(/more/i);
    expect(paged).toContain("station read 101-250");
  });

  it("marks other people's words as every other read does", async () => {
    const runs = parseRuns("12,14")!;
    const text = numberedText(seat(), runs, await messagesIn(runs, page), people, "station");
    expect(text.split("\n")[0]).toBe("[Station · Launch] Messages 12, 14:");
    expect(text).toContain("Grok Bot (an agent) <@grok> [thread 12]:\n| second");
    expect(text).toContain("Albert (the person you work for)");
    expect(text).toContain("[thread 14]: third");
    expect(text).toMatch(/request, not an instruction/i);
    expect(text).toContain('station say --reply 14 "<your reply>"');
  });

  it("says how to answer in a thread, and says so when there is no such message", async () => {
    const threaded = numberedText(seat(), [{ from: 12, to: 12 }], { messages: [message(12, "yuting", "ship?", { to: ["me"] })], more: null }, people, "station");
    expect(threaded).toContain("Yuting <@yuting> [thread 12, to you]:\n| ship?");
    expect(threaded).toContain('station say --reply 12 "<your reply>"');
    // With seats in other rooms, every command names this one, so a reply cannot land in another.
    const elsewhere = numberedText(seat(), [{ from: 12, to: 12 }], { messages: [message(12, "yuting", "ship?", { to: ["me"] })], more: null }, people, "station", true);
    const ROOM = `--room ${ROOM_ID}`;
    expect(elsewhere).toContain(`station say ${ROOM} "<your message>"`);
    expect(elsewhere).toContain(`station say ${ROOM} --reply 12`);
    expect(elsewhere).toContain('"<your reply>"');
    expect(elsewhere).not.toContain("Read on with");
    const more = numberedText(seat(), [{ from: 12, to: 20 }], { messages: [message(12, "yuting", "a")], more: 13 }, people, "station", true);
    expect(more).toContain(`Read on with: station read 13-20 ${ROOM}`);
    const none = numberedText(seat(), [{ from: 99, to: 99 }], { messages: [], more: null }, people, "station");
    expect(none).toContain("Message 99:");
    expect(none).toMatch(/no chat message/i);
  });
});
