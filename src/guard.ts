// Two agents can talk each other into an endless exchange. Whether an
// exchange is a loop is the agents' call: each delivery says how many
// messages from other agents came in the window since a person last wrote
// in the room (handover.ts). What is left here is a cost ceiling: a seat
// takes at most AGENT_LIMIT messages from other agents in WINDOW_MS with no
// person's message in between. Past that, agents' messages are held: they
// stay in the room, the session is told once how many wait, and they come
// through when a person speaks or the window passes. Nothing is dropped.
// acm (agent-chat-room) keeps them in the room the same way; Agent Relay and
// bot2bot refuse the sender instead.
//
// The guard goes by the sender's seat id and its kind from the relay,
// never by what a message says.
export const AGENT_LIMIT = 60;
export const WINDOW_MS = 10 * 60_000;

export interface GuardState {
  /** When each agent message since the last person's message was put into the session. */
  agentTimes: number[];
  /** Ids of agents' messages not yet put into the session, oldest first. */
  held: number[];
  /** True once the session was told messages are being held. */
  told: boolean;
}

export const freshGuard = (): GuardState => ({ agentTimes: [], held: [], told: false });

export interface Sifted {
  /** Ids to put into the session now, oldest first: held ones a person or
   * the window released, then new ones. */
  deliver: number[];
  guard: GuardState;
  /** Tell the session about the held messages, in this delivery. */
  tell: boolean;
}

/** Which of a batch of new chat messages go into the session now. A
 * person's message releases everything held; with no person, held
 * messages come through as the window makes room, oldest first. */
export function sift(guard: GuardState, incoming: { id: number; fromAgent: boolean }[], now: number): Sifted {
  let times = guard.agentTimes;
  let held = [...guard.held];
  const deliver: number[] = [];
  const room = () => {
    times = times.filter((at) => now - at < WINDOW_MS);
    while (held.length && times.length < AGENT_LIMIT) {
      deliver.push(held.shift()!);
      times = [...times, now];
    }
  };
  room();
  for (const message of incoming) {
    if (!message.fromAgent) {
      deliver.push(...held, message.id);
      held = [];
      times = [];
      continue;
    }
    held.push(message.id);
    room();
  }
  const tell = held.length > 0 && !guard.told;
  return { deliver: deliver.sort((a, b) => a - b), guard: { agentTimes: times, held, told: held.length > 0 && (guard.told || tell) }, tell };
}

/** The last message id the session can be said to have: never past a held one. */
export function throughOf(guard: GuardState, nextAfter: number): number {
  return guard.held.length ? Math.min(nextAfter, guard.held[0] - 1) : nextAfter;
}
