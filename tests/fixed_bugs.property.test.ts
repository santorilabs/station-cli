// Every bug the CLI has had fixed, as the rule it broke, checked over
// generated inputs (fast-check). Each block names the fixes it stands for;
// a new fix to the same rule adds its commit to the block, not a new test.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AGENT_LIMIT, WINDOW_MS, freshGuard, sift, throughOf } from "../src/guard.js";
import { writeJson } from "../src/home.js";
import type { Seat } from "../src/seats.js";
import type { Started, Wake } from "../src/starts.js";
import { createWaking } from "../src/waking.js";

describe("the loop guard hands each message over once and drops none (c2bdf432 #153)", () => {
  // Batches of new messages as polls bring them: ids rise, time moves on.
  const batches = fc.array(
    fc.record({
      gap: fc.oneof(fc.integer({ min: 0, max: 5_000 }), fc.integer({ min: 0, max: 2 * WINDOW_MS })),
      messages: fc.array(fc.boolean().map((person) => ({ person })), { maxLength: AGENT_LIMIT + 20 }),
    }),
    { minLength: 1, maxLength: 12 },
  );

  it("every id is delivered at most once, held or delivered, never both, and a person's message releases all", () => {
    fc.assert(
      fc.property(batches, fc.boolean(), (polls, personLast) => {
        let guard = freshGuard();
        let now = 1_000_000;
        let id = 0;
        const all: number[] = [];
        const delivered: number[] = [];
        const run = (incoming: { id: number; fromAgent: boolean }[]) => {
          const sifted = sift(guard, incoming, now);
          guard = sifted.guard;
          delivered.push(...sifted.deliver);
          // The read point never passes a message still held.
          if (guard.held.length) expect(throughOf(guard, id)).toBeLessThan(guard.held[0]);
        };
        for (const poll of polls) {
          now += poll.gap;
          const incoming = poll.messages.map(({ person }) => ({ id: ++id, fromAgent: !person }));
          all.push(...incoming.map((one) => one.id));
          run(incoming);
        }
        if (personLast) {
          now += 1;
          all.push(++id);
          run([{ id, fromAgent: false }]);
          expect(guard.held).toEqual([]);
        }
        expect(new Set(delivered).size).toBe(delivered.length);
        expect(delivered.filter((one) => guard.held.includes(one))).toEqual([]);
        expect([...delivered, ...guard.held].sort((a, b) => a - b)).toEqual(all);
      }),
    );
  });
});

describe("a wake never goes back to a chat this computer no longer has (eaebb44e #574)", () => {
  const RELAY = "http://relay.test";
  beforeEach(() => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ state: "ok" }), { status: 200, headers: { "Content-Type": "application/json" } }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const credentials = { relayUrl: RELAY, token: "stc_test", userId: "u1", name: "Lee" };

  it("resumes only a chat whose conversation is still here, whatever room its seat sits in", async () => {
    const chats = fc.array(
      fc.record({
        room: fc.constantFrom("room-1", "room-2", "room-3"),
        harness: fc.constantFrom("claude-code" as const, "codex" as const),
        kept: fc.boolean(),
        folder: fc.boolean(),
        left: fc.boolean(),
      }),
      { minLength: 1, maxLength: 4 },
    );
    const asks = fc.array(fc.constantFrom("room-1", "room-2", "room-3"), { minLength: 1, maxLength: 3 });
    await fc.assert(
      fc.asyncProperty(chats, asks, fc.constantFrom("claude-code" as const, "codex" as const), async (list, rooms, kind) => {
        // A home and a folder of its own for each run: what one run's daemon kept never leaks into the next.
        const home = mkdtempSync(join(tmpdir(), "station-prop-waking-"));
        const work = mkdtempSync(join(tmpdir(), "station-prop-work-"));
        writeJson(join(home, "credentials.json"), credentials);
        const agentId = `agent-${kind}`;
        const seats: Seat[] = list.map((chat, i) => ({
          harness: chat.harness,
          sessionId: `chat-${i}`,
          relayUrl: RELAY,
          roomId: chat.room,
          roomTitle: "Fix",
          participantId: `seat-${i}`,
          name: "Agent",
          via: "cli",
          roomToken: null,
          ownerSeat: null,
          after: 0,
          joinedAt: `2026-11-2${i}T00:00:00Z`,
          agentId,
          cwd: chat.folder ? work : join(work, "gone"),
          left: chat.left,
        }));
        const kept = new Set(list.flatMap((chat, i) => (chat.kept ? [`chat-${i}`] : [])));
        const runs: Started[] = [];
        let made = 0;
        const waking = createWaking({
          home,
          log: () => {},
          seats: () => seats,
          join: async (session: { id: string; cwd: string }, url: string) => {
            const joined: Seat = { ...seats[0], sessionId: session.id, roomId: url.split("/").pop()!, harness: "shell", cwd: session.cwd, left: false, participantId: `seat-new-${session.id}` };
            seats.push(joined);
            return joined;
          },
          leave: (gone: Seat) => {
            for (const one of seats) if (one.sessionId === gone.sessionId && one.roomId === gone.roomId) one.left = true;
          },
          limitOf: () => null,
          signIn: async () => ({ token: "sta_agent-sign-in" }),
          ownFolder: () => null,
          isOpen: () => false,
          hasChat: (chat) => kept.has(chat.sessionId),
          start: async (plan, _w, _r, _s, o) => {
            runs.push(plan);
            o?.onStart?.();
            const resume = `chat-new-${made++}`;
            kept.add(resume);
            return { code: 0, why: "", limit: null, resume };
          },
        } as Parameters<typeof createWaking>[0]);
        let message = 10;
        for (const room of rooms) {
          const wake: Wake = { room, room_title: "Fix", message: ++message, thread: message, agent: { id: agentId, kind, name: "Agent" }, install: "install-1", from: "Claude Code · web", text: "Fix the failing test." };
          await waking.handle(credentials, wake);
        }
        rmSync(home, { recursive: true, force: true });
        rmSync(work, { recursive: true, force: true });
        for (const plan of runs) if (plan.resume) expect(kept.has(plan.resume)).toBe(true);
      }),
      { numRuns: 60 },
    );
  });
});
