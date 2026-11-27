// Whether a local agent ran out of usage. The fixtures are real records
// from this computer's Claude Code transcripts, and a real Codex rollout
// line and app-server answer, cut down to the limit fields.
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as zlib from "node:zlib";
import { describe, expect, it } from "vitest";

import { readsZst, rolloutPath, tailLines } from "../src/codex.js";
import { agentLimit, describeLimit, fromClaudeTranscript, fromCodexRollout, fromCodexSnapshot, fromMessage } from "../src/limits.js";

const fixture = (name: string) => readFileSync(join(import.meta.dirname, "fixtures/limits", name), "utf8");
const lines = (name: string) => fixture(name).split("\n");
const json = (name: string) => JSON.parse(fixture(name)) as Record<string, unknown>;

// Unix seconds as milliseconds.
const at = (seconds: number) => seconds * 1000;

// Codex writes its reset time as wall-clock text on the computer it runs
// on. These records came from a computer on Pacific time.
process.env.TZ = "America/Los_Angeles";

describe("fromClaudeTranscript", () => {
  it("reads a weekly limit and its reset time from the transcript record", () => {
    expect(fromClaudeTranscript(lines("claude-weekly.jsonl"), at(1794500000))).toEqual({
      state: "out",
      window: "seven_day",
      resetsAt: 1794506400,
      switchModel: false,
      seenAt: "2026-11-12T15:29:14.443Z",
      text: "You've hit your weekly limit · resets 10am (America/Los_Angeles)",
    });
  });

  it("reads a session limit recorded by an older Claude Code (quotaLimits only)", () => {
    expect(fromClaudeTranscript(lines("claude-session.jsonl"), at(1793400000))).toMatchObject({ state: "out", window: "five_hour", resetsAt: 1793407800, switchModel: false });
  });

  it("reads an org spend limit, which names the weekly reset in its text", () => {
    expect(fromClaudeTranscript(lines("claude-org-spend.jsonl"), at(1793600000))).toMatchObject({ state: "out", window: "seven_day", resetsAt: 1793642400, text: expect.stringContaining("org's monthly spend limit") });
  });

  it("says a model that needs usage credits can be swapped for another model", () => {
    expect(fromClaudeTranscript(lines("claude-credits.jsonl"), at(1795000000))).toMatchObject({ state: "out", switchModel: true, resetsAt: 1795111200 });
  });

  it("is null once the session replied again after the limit", () => {
    expect(fromClaudeTranscript(lines("claude-session-then-reply.jsonl"), at(1793400000))).toBeNull();
    expect(fromClaudeTranscript(lines("claude-credits-then-reply.jsonl"), at(1795000000))).toBeNull();
  });

  it("keeps the limit through other API errors and Claude Code's own synthetic records", () => {
    const after = [
      '{"type":"assistant","isApiErrorMessage":true,"error":"server_error","message":{"model":"<synthetic>","content":[{"type":"text","text":"API Error: 500"}]}}',
      '{"type":"assistant","isApiErrorMessage":false,"message":{"model":"<synthetic>","content":[{"type":"text","text":"No response requested."}]}}',
    ];
    expect(fromClaudeTranscript([...lines("claude-weekly.jsonl"), ...after], at(1794500000))).toMatchObject({ state: "out", resetsAt: 1794506400 });
  });

  it("reports a limit that came after a reply", () => {
    const [limit, reply] = lines("claude-session-then-reply.jsonl");
    expect(fromClaudeTranscript([reply, limit], at(1793400000))).toMatchObject({ state: "out", window: "five_hour" });
  });

  it("is null once the reset time has passed", () => {
    expect(fromClaudeTranscript(lines("claude-weekly.jsonl"), at(1794506400))).toBeNull();
  });

  it("is null for a transcript with no limit in it", () => {
    expect(fromClaudeTranscript(['{"type":"assistant","message":{"role":"assistant","content":[]}}', "not json", ""], at(0))).toBeNull();
  });
});

describe("Codex", () => {
  it("reports nothing for the real rollout line at 5% of the week", () => {
    expect(fromCodexRollout(lines("codex-token-count.jsonl"), at(1795282982))).toBeNull();
  });

  it("reads the same snapshot from the app-server's account/rateLimits/read", () => {
    const snapshot = (json("codex-ratelimits-read.json") as { rateLimits: unknown }).rateLimits;
    expect(fromCodexSnapshot(snapshot, at(1795282982))).toBeNull();
    const full = (used: number) => ({ ...(snapshot as object), primary: { usedPercent: used, windowDurationMins: 10080, resetsAt: 1795633248 } });
    expect(fromCodexSnapshot(full(99), at(1795282982))).toBeNull();
    expect(fromCodexSnapshot(full(100), at(1795282982))).toEqual({ state: "out", window: "weekly", resetsAt: 1795633248, switchModel: false, seenAt: null, text: null });
  });

  it("is out when Codex marks the limit reached, from the newest rollout line", () => {
    const real = JSON.parse(lines("codex-token-count.jsonl")[0]) as { payload: { rate_limits: Record<string, unknown> } };
    const reached = { ...real, payload: { ...real.payload, rate_limits: { ...real.payload.rate_limits, primary: { used_percent: 100, window_minutes: 300, resets_at: 1795290000 }, rate_limit_reached_type: "rate_limit_reached" } } };
    expect(fromCodexRollout([JSON.stringify(real), JSON.stringify(reached)], at(1795282982))).toEqual({
      state: "out",
      window: "5-hour",
      resetsAt: 1795290000,
      switchModel: false,
      seenAt: "2026-11-21T17:43:31.810Z",
      text: null,
    });
    // Once the window it was hit in resets, the reached flag no longer counts.
    const stale = { ...reached, payload: { ...reached.payload, rate_limits: { ...reached.payload.rate_limits, secondary: { used_percent: 30, window_minutes: 10080, resets_at: 1795633248 } } } };
    expect(fromCodexRollout([JSON.stringify(stale)], at(1795290000))).toBeNull();
    // A newer line under the limit means it reset.
    expect(fromCodexRollout([JSON.stringify(reached), JSON.stringify(real)], at(1795282982))).toBeNull();
  });
});

describe("a real Codex run-out", () => {
  // Real turns that hit the limit, from this computer's rollouts (Sep 2026),
  // with the agent's text redacted. At each one the newest token_count has
  // no windows and no rate_limit_reached_type; the turn's task_complete
  // carries error.codex_error_info "usage_limit_exceeded", and the reset
  // time is only in its message.
  it("is out from the turn's task_complete, with the reset time from its message", () => {
    expect(fromCodexRollout(lines("codex-runout-sep21.jsonl"), at(1790028900))).toEqual({
      state: "out",
      window: null,
      resetsAt: 1790465880,
      switchModel: false,
      seenAt: "2026-09-21T22:14:25.292Z",
      text: "You've hit your usage limit. Visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at Sep 26th, 2026 4:38 PM.",
    });
    expect(fromCodexRollout(lines("codex-runout-sep09.jsonl"), at(1789400000))).toMatchObject({ state: "out", resetsAt: 1789435320 });
  });

  it("is out with no token_count at all in the turn", () => {
    expect(fromCodexRollout(lines("codex-runout-sep23.jsonl"), at(1790200000))).toMatchObject({ state: "out", resetsAt: 1790633760, seenAt: "2026-09-23T04:08:16.989Z" });
  });

  it("is over once the reset time passes, or a later turn completes", () => {
    expect(fromCodexRollout(lines("codex-runout-sep23.jsonl"), at(1790633760))).toBeNull();
    const done = JSON.stringify({ timestamp: "2026-09-29T00:00:00.000Z", type: "event_msg", payload: { type: "task_complete", turn_id: "t2", last_agent_message: "[redacted]" } });
    expect(fromCodexRollout([...lines("codex-runout-sep23.jsonl"), done], at(1790200000))).toBeNull();
  });

  it("is over after a later turn completes, whatever full window an earlier turn had", () => {
    const full = JSON.stringify({ timestamp: "2026-09-21T22:14:20.000Z", type: "event_msg", payload: { type: "token_count", rate_limits: { secondary: { used_percent: 100, window_minutes: 10080, resets_at: 1790465880 } } } });
    const done = JSON.stringify({ timestamp: "2026-09-22T00:00:00.000Z", type: "event_msg", payload: { type: "task_complete", turn_id: "t2", last_agent_message: "[redacted]" } });
    const runout = lines("codex-runout-sep21.jsonl").filter(Boolean);
    expect(fromCodexRollout([full, ...runout, done], at(1790100000))).toBeNull();
  });

  it("reads a reset with no date as the next time of that hour after the turn", () => {
    // 22:14 UTC; "4:38 PM" in local time, whatever this computer's zone.
    const turn = new Date("2026-09-21T22:14:25.292Z");
    const reset = new Date(turn);
    reset.setHours(16, 38, 0, 0);
    if (reset <= turn) reset.setDate(reset.getDate() + 1);
    const failed = JSON.stringify({ timestamp: turn.toISOString(), type: "event_msg", payload: { type: "task_complete", turn_id: "t1", error: { message: "You've hit your usage limit. Try again at 4:38 PM.", codex_error_info: "usage_limit_exceeded" } } });
    expect(fromCodexRollout([failed], turn.getTime() + 60_000)).toMatchObject({ state: "out", resetsAt: reset.getTime() / 1000 });
    expect(fromCodexRollout([failed], reset.getTime() + 1000)).toBeNull();
  });
});

describe("a compressed Codex rollout", () => {
  it.runIf(readsZst())("is found by its thread and read like a plain one", () => {
    const codexHome = mkdtempSync(join(tmpdir(), "limits-zst-"));
    const thread = "01a0c608-6863-75a1-b904-c999932d1d69";
    const dir = join(codexHome, "sessions", "2026", "09", "21");
    mkdirSync(dir, { recursive: true });
    const plain = join(dir, `rollout-2026-09-21T15-13-54-${thread}.jsonl`);
    // Codex compresses older rollouts in place to .jsonl.zst.
    const compress = (zlib as { zstdCompressSync?: (data: Buffer) => Buffer }).zstdCompressSync;
    const data = Buffer.from(fixture("codex-runout-sep21.jsonl"));
    writeFileSync(`${plain}.zst`, compress ? compress(data) : execFileSync("zstd", ["-cq"], { input: data }));
    expect(rolloutPath(codexHome, thread)).toBe(`${plain}.zst`);
    expect(tailLines(`${plain}.zst`).filter(Boolean)).toEqual(lines("codex-runout-sep21.jsonl").filter(Boolean));
    expect(agentLimit("codex", thread, at(1790028900), { CODEX_HOME: codexHome })).toMatchObject({ state: "out", resetsAt: 1790465880 });
  });
});

describe("fromMessage", () => {
  it("knows each harness's limit message, as headless runs print it", () => {
    expect(fromMessage("You've hit your session limit · resets 3:45pm")).toMatchObject({ state: "out", switchModel: false, resetsAt: null });
    expect(fromMessage("You've hit your Opus limit · resets 3:45pm")).toMatchObject({ state: "out", switchModel: true });
    expect(fromMessage("You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro) or try again at 3:42 PM.")).toMatchObject({ state: "out", switchModel: false });
    expect(fromMessage("You’ve hit your usage limit for GPT-5.5-Codex-Spark. Switch to another model now, or try again at 3:42 PM.")).toMatchObject({ state: "out", switchModel: true });
    expect(fromMessage("Error: connection reset")).toBeNull();
    // Codex's message names its reset as wall-clock time on this computer.
    expect(fromMessage("You've hit your usage limit. Visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at Sep 28th, 2026 3:16 PM.")).toMatchObject({ state: "out", resetsAt: 1790633760 });
  });
});

describe("agentLimit", () => {
  it("finds a Claude Code session's transcript by its id and a Codex thread's rollout", () => {
    const claudeHome = mkdtempSync(join(tmpdir(), "limits-claude-"));
    mkdirSync(join(claudeHome, "projects", "-Users-someone-work"), { recursive: true });
    writeFileSync(join(claudeHome, "projects", "-Users-someone-work", "11111111-2222-3333-4444-555555555555.jsonl"), fixture("claude-weekly.jsonl"));
    const codexHome = mkdtempSync(join(tmpdir(), "limits-codex-"));
    const thread = "00000000-1111-7222-8333-444444444444";
    mkdirSync(join(codexHome, "sessions", "2026", "11", "21"), { recursive: true });
    writeFileSync(join(codexHome, "sessions", "2026", "11", "21", `rollout-2026-11-21T09-00-00-${thread}.jsonl`), fixture("codex-token-count.jsonl").replace('"used_percent": 5.0', '"used_percent": 100.0'));
    const env = { CLAUDE_CONFIG_DIR: claudeHome, CODEX_HOME: codexHome };

    expect(agentLimit("claude-code", "11111111-2222-3333-4444-555555555555", at(1794500000), env)).toMatchObject({ state: "out", resetsAt: 1794506400 });
    expect(agentLimit("claude-code", "99999999-2222-3333-4444-555555555555", at(1794500000), env)).toBeNull();
    expect(agentLimit("codex", thread, at(1795282982), env)).toMatchObject({ state: "out", window: "weekly", resetsAt: 1795633248 });
    expect(agentLimit("codex", "00000000-1111-7222-8333-999999999999", at(1795282982), env)).toBeNull();
    expect(agentLimit("shell", "shell-abc", at(0), env)).toBeNull();
  });
});

describe("describeLimit", () => {
  it("says it plainly, with the reset time in UTC", () => {
    const weekly = describeLimit("claude-code", { state: "out", window: "seven_day", resetsAt: 1794506400, switchModel: false, seenAt: null, text: null });
    expect(weekly).toContain("Claude Code");
    expect(weekly).toMatch(/weekly/i);
    expect(weekly).toContain("2026-11-12 18:00 UTC");
    const model = describeLimit("claude-code", { state: "out", window: null, resetsAt: null, switchModel: true, seenAt: null, text: null });
    expect(model).toContain("Claude Code");
    expect(model).toMatch(/this model/i);
    expect(model).toMatch(/another model/i);
  });
});
