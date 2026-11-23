// Whether a local agent has run out of usage, so its work can move to
// another agent. Each harness says so in its own files:
//
// - Claude Code writes a turn that a limit stopped into the session's
//   transcript (`<claude home>/projects/<folder>/<session>.jsonl`) as an
//   assistant record with `error: "rate_limit"`, `isApiErrorMessage`, and
//   `quotaLimits` (or `apiErrorParams.rate_limit_info`) holding
//   `rateLimitType` and `resetsAt` in Unix seconds. Successful turns carry
//   no usage, so the transcript shows a limit only after it is hit.
// - Codex ends a turn that a limit stopped with a `task_complete` event in
//   the thread's rollout: `error.codex_error_info: "usage_limit_exceeded"`,
//   and `error.message` ending "try again at Sep 26th, 2026 4:38 PM", the
//   reset as wall-clock time on the computer Codex runs on. That is the
//   signal: at all 26 run-outs in this computer's rollouts (Sep 2026) the
//   newest `token_count` had no windows and no `rate_limit_reached_type`.
//   (The app's `thread_history_1.sqlite` has the same failure as a
//   `thread_turns` row with status failed and `error_json.codexErrorInfo:
//   "usageLimitExceeded"`; Station reads the rollout.)
// - Codex also writes a `token_count` event with `rate_limits` after each
//   model response: `primary` and `secondary` windows with `used_percent`,
//   `window_minutes` and `resets_at`. A window at 100%, or a
//   `rate_limit_reached_type`, is a run-out. A snapshot with no windows
//   says nothing. The app-server's `account/rateLimits/read` answers it in
//   camelCase.
// - `claude -p` and `codex exec` print the limit message and exit 1.
//   `fromMessage` knows those messages, and reads Codex's reset time.
import { claudeHome, transcriptPath } from "./claude.js";
import { codexHome, rolloutPath, tailLines } from "./codex.js";
import { HARNESS_NAMES, type Harness } from "./sessions.js";

/** The agent cannot take another turn until `resetsAt` (Unix seconds,
 * null when not known). `switchModel`: the limit is on one model, so the
 * same agent on another model may still work. */
export type Limit = { state: "out"; window: string | null; resetsAt: number | null; switchModel: boolean; seenAt: string | null; text: string | null };

const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
const num = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);
const str = (value: unknown): string | null => (typeof value === "string" ? value : null);
const parse = (line: string): Record<string, unknown> | null => {
  try {
    return record(JSON.parse(line));
  } catch {
    return null;
  }
};
const passed = (resetsAt: number | null, now: number) => resetsAt !== null && resetsAt * 1000 <= now;

// Claude Code's message for a limit on one model family, and Codex's.
const MODEL_LIMIT = /hit your (Opus|Sonnet) limit|hit your usage limit for .+Switch to another model|\/model to switch models/i;
const LIMIT_MESSAGE = /You[’']ve hit your .*limit|You[’']re out of usage credits/i;

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const CODEX_RESET = /try again at (?:([A-Z][a-z]{2})[a-z]* (\d{1,2})(?:st|nd|rd|th)?,? (\d{4}),? )?(\d{1,2}):(\d{2}) ?([AP]M)/i;

/** The reset in Codex's "try again at Sep 26th, 2026 4:38 PM": wall-clock
 * time on this computer, the one Codex ran on. A bare "try again at 3:42
 * PM" is the next 3:42 PM after `after` (when the turn ended). Null for
 * any other text, or a bare time with nothing to count from. */
export function codexResetAt(text: string, after: number | null = null): number | null {
  const m = CODEX_RESET.exec(text);
  if (!m) return null;
  const hour = (Number(m[4]) % 12) + (m[6].toUpperCase() === "PM" ? 12 : 0);
  if (m[1]) {
    const month = MONTHS.indexOf(m[1].toLowerCase());
    if (month < 0) return null;
    return Math.floor(new Date(Number(m[3]), month, Number(m[2]), hour, Number(m[5])).getTime() / 1000);
  }
  if (after === null || !Number.isFinite(after)) return null;
  const reset = new Date(after);
  reset.setHours(hour, Number(m[5]), 0, 0);
  if (reset.getTime() <= after) reset.setDate(reset.getDate() + 1);
  return Math.floor(reset.getTime() / 1000);
}

/** A limit from the text a headless run printed (`claude -p` result,
 * `codex exec` stderr or its `turn.failed` message). Null when the text is
 * not a usage limit. `now`: when the run printed it. */
export function fromMessage(text: string, now: number = Date.now()): Limit | null {
  if (!LIMIT_MESSAGE.test(text)) return null;
  return { state: "out", window: null, resetsAt: codexResetAt(text, now), switchModel: MODEL_LIMIT.test(text), seenAt: null, text };
}

/** The limit a Claude Code transcript ends on: its newest limit error,
 * unless the session replied again after it or the reset time passed. */
export function fromClaudeTranscript(lines: string[], now: number = Date.now()): Limit | null {
  let found: Limit | null = null;
  for (const line of lines) {
    if (!line.includes('"assistant"')) continue;
    const entry = parse(line);
    if (entry?.type !== "assistant") continue;
    if (entry.error !== "rate_limit" || entry.isApiErrorMessage !== true) {
      // A real reply means the session got going again. Claude Code also
      // writes `<synthetic>` records of its own ("No response requested."),
      // which are not a reply.
      if (!entry.isApiErrorMessage && record(entry.message)?.model !== "<synthetic>") found = null;
      continue;
    }
    const info = record(entry.quotaLimits) ?? record(record(entry.apiErrorParams)?.rate_limit_info);
    const content = record(entry.message)?.content;
    const text = Array.isArray(content) ? (content.map((part) => str(record(part)?.text)).find((t) => t) ?? null) : null;
    found = {
      state: "out",
      window: str(info?.rateLimitType),
      resetsAt: num(info?.resetsAt),
      switchModel: entry.apiError === "model_requires_usage_credits" || (text !== null && MODEL_LIMIT.test(text)),
      seenAt: str(entry.timestamp),
      text,
    };
  }
  return found && !passed(found.resetsAt, now) ? found : null;
}

/** The fullest window in a set of `{ used, resetsAt }`, skipping any whose
 * reset passed; out at 100%. `reached`: the harness says a limit was hit,
 * which counts only while the window it was hit in (the one at 100%, else
 * the fullest) has not reset. */
function fullest(windows: { window: string; used: number; resetsAt: number | null }[], now: number, reached: boolean): Limit | null {
  const sorted = [...windows].sort((a, b) => b.used - a.used);
  if (reached && sorted[0] && passed(sorted[0].resetsAt, now)) reached = false;
  const top = sorted.filter((w) => !passed(w.resetsAt, now))[0];
  if (!top) return null;
  if (reached || top.used >= 100) return { state: "out", window: top.window, resetsAt: top.resetsAt, switchModel: false, seenAt: null, text: null };
  return null;
}

const WINDOW_NAMES: Record<number, string> = { 300: "5-hour", 10080: "weekly" };

/** The limit in a Codex rate limit snapshot: a rollout's `rate_limits`
 * (snake_case) or the app-server's `rateLimits` (camelCase). */
export function fromCodexSnapshot(snapshot: unknown, now: number = Date.now()): Limit | null {
  const s = record(snapshot);
  if (!s) return null;
  const windows = ["primary", "secondary"].flatMap((key) => {
    const w = record(s[key]);
    const used = num(w?.used_percent ?? w?.usedPercent);
    if (!w || used === null) return [];
    const minutes = num(w.window_minutes ?? w.windowDurationMins);
    return [{ window: (minutes !== null && WINDOW_NAMES[minutes]) || key, used, resetsAt: num(w.resets_at ?? w.resetsAt) }];
  });
  return fullest(windows, now, (s.rate_limit_reached_type ?? s.rateLimitReachedType ?? null) !== null);
}

const CODEX_RUN_OUT = new Set(["usage_limit_exceeded", "usageLimitExceeded"]);

/** The limit in a Codex rollout, newest record first. A turn that ended on
 * `usage_limit_exceeded` is out until the reset its message names; a turn
 * that ended without it means Codex got going again. Otherwise the newest
 * `token_count` snapshot that has windows says whether it is out. */
export function fromCodexRollout(lines: string[], now: number = Date.now()): Limit | null {
  let turnEnded = false;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line.includes('"task_complete"') && !line.includes('"rate_limits"')) continue;
    const entry = parse(line);
    const payload = record(entry?.payload);
    if (entry?.type !== "event_msg" || !payload) continue;
    if (payload.type === "task_complete") {
      // Only the newest turn counts: an earlier one's snapshots are from before it.
      if (turnEnded) return null;
      turnEnded = true;
      const error = record(payload.error);
      if (!CODEX_RUN_OUT.has(str(error?.codex_error_info) ?? "")) continue;
      const text = str(error?.message);
      const resetsAt = text ? codexResetAt(text, Date.parse(str(entry.timestamp) ?? "")) : null;
      if (passed(resetsAt, now)) return null;
      return { state: "out", window: null, resetsAt, switchModel: text !== null && MODEL_LIMIT.test(text), seenAt: str(entry.timestamp), text };
    }
    if (payload.type !== "token_count") continue;
    const snapshot = record(payload.rate_limits);
    if (!snapshot || (!record(snapshot.primary) && !record(snapshot.secondary))) continue;
    const limit = fromCodexSnapshot(snapshot, now);
    return limit && { ...limit, seenAt: str(entry.timestamp) };
  }
  return null;
}

/** Whether the agent session with this id ran out of usage, from the
 * files its harness writes. Null when it did not, or when Station
 * cannot tell (any other agent, or no file yet). */
export function agentLimit(harness: Harness, id: string, now: number = Date.now(), env: NodeJS.ProcessEnv = process.env): Limit | null {
  try {
    if (harness === "claude-code") {
      const path = transcriptPath(claudeHome(env), id);
      return path ? fromClaudeTranscript(tailLines(path), now) : null;
    }
    if (harness === "codex") {
      const path = rolloutPath(codexHome(env), id);
      return path ? fromCodexRollout(tailLines(path), now) : null;
    }
  } catch {
    // a file that went away or cannot be read says nothing
  }
  return null;
}

const CLAUDE_WINDOWS: Record<string, string> = { five_hour: "session", seven_day: "weekly" };

const utc = (seconds: number) => `${new Date(seconds * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC`;

/** One or two plain sentences for a person or an agent. */
export function describeLimit(harness: Harness, limit: Limit): string {
  const who = HARNESS_NAMES[harness];
  const window = limit.window ? (CLAUDE_WINDOWS[limit.window] ?? limit.window.replace(/_/g, " ")) : null;
  const resets = limit.resetsAt !== null ? ` It resets at ${utc(limit.resetsAt)}.` : "";
  if (limit.switchModel) return `${who} ran out of its limit for this model. Another model may still work.${resets}`;
  return `${who} ran out of its ${window ? `${window} ` : ""}limit.${resets}`;
}
