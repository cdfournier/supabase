export const DEFAULT_HOUSEKEEPING_CHAT_WINDOW_MINUTES = 5;

type OperatorMessage = {
  position: number;
  role: string;
  turn_id: string | null;
  created_at: string;
};

/** Chat replies are persisted in pairs. The input is newest first. */
export function latestCompletedOperatorExchange(messages: OperatorMessage[]) {
  const [reply, prompt] = messages;
  if (reply?.role !== "assistant" || prompt?.role !== "user" ||
      !reply.turn_id || reply.turn_id !== prompt.turn_id) {
    return null;
  }
  return { position: reply.position, completedAt: Date.parse(reply.created_at) };
}

export function shouldHoldForOperatorExchange(
  exchange: ReturnType<typeof latestCompletedOperatorExchange>,
  resumedThroughPosition: number,
  now: number,
  windowMinutes = DEFAULT_HOUSEKEEPING_CHAT_WINDOW_MINUTES
) {
  if (!exchange || exchange.position <= resumedThroughPosition) {
    return false;
  }
  const age = now - exchange.completedAt;
  return age >= 0 && age <= windowMinutes * 60_000;
}
