// Two agents can talk each other into an endless exchange. A seat takes at
// most LIMIT messages from other agents in WINDOW_MS with no person's
// message in between; past that, agents' messages are skipped (and the
// session told once) until a person says something. Agent Relay keeps the
// same kind of cap.
export const AGENT_LIMIT = 6;
export const WINDOW_MS = 10 * 60_000;

export interface GuardState {
  /** When each agent message since the last person's message was let through. */
  agentTimes: number[];
  /** True once the session was told agents' messages are being held back. */
  told: boolean;
}

export const freshGuard = (): GuardState => ({ agentTimes: [], told: false });

/** Whether to deliver a message, and the guard after it. */
export function admit(guard: GuardState, fromAgent: boolean, now: number): { deliver: boolean; guard: GuardState } {
  if (!fromAgent) return { deliver: true, guard: freshGuard() };
  const recent = guard.agentTimes.filter((at) => now - at < WINDOW_MS);
  if (recent.length >= AGENT_LIMIT) return { deliver: false, guard: { ...guard, agentTimes: recent } };
  return { deliver: true, guard: { agentTimes: [...recent, now], told: false } };
}
