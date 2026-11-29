import "server-only";

import {
  DEFAULT_HOUSEKEEPING_CHAT_WINDOW_MINUTES,
  latestCompletedOperatorExchange,
  shouldHoldForOperatorExchange
} from "@/lib/room-refresh-chat-policy";
import { getSupabaseAdmin } from "@/lib/supabase";

type ChatHold = {
  housekeeping_hold_position: number | null;
  housekeeping_resumed_through_position: number;
};

export async function readHousekeepingChatHold(conversationId: string): Promise<ChatHold | null> {
  const { data, error } = await getSupabaseAdmin()
    .from("conversations")
    .select("housekeeping_hold_position, housekeeping_resumed_through_position")
    .eq("id", conversationId)
    .maybeSingle();
  if (error && error.code !== "42703" && error.code !== "PGRST204") {
    throw new Error(`Could not read the housekeeping hold: ${error.message}`);
  }
  return data;
}

export async function keepHousekeepingOnHold(conversationId: string, checkpointPosition: number) {
  const hold = await readHousekeepingChatHold(conversationId);
  if (!hold) {
    return false;
  }
  if (hold.housekeeping_hold_position !== null) {
    return true;
  }

  const exchange = await readLatestOperatorExchange(conversationId, checkpointPosition);
  const window = Number(process.env.HOUSEKEEPING_CHAT_WINDOW_MINUTES);
  const windowMinutes = Number.isSafeInteger(window) && window > 0
    ? window
    : DEFAULT_HOUSEKEEPING_CHAT_WINDOW_MINUTES;
  if (!exchange || !shouldHoldForOperatorExchange(
    exchange, hold.housekeeping_resumed_through_position, Date.now(), windowMinutes
  )) {
    return false;
  }

  const { data, error } = await getSupabaseAdmin()
    .from("conversations")
    .update({ housekeeping_hold_position: exchange.position })
    .eq("id", conversationId)
    .is("housekeeping_hold_position", null)
    .eq("housekeeping_resumed_through_position", hold.housekeeping_resumed_through_position)
    .select("id")
    .maybeSingle();
  if (error) {
    throw new Error(`Could not hold housekeeping: ${error.message}`);
  }

  if (data) {
    return true;
  }
  const current = await readHousekeepingChatHold(conversationId);
  return current?.housekeeping_hold_position != null;
}

export async function releaseHousekeepingChatHold(conversationId: string, holdPosition: number) {
  const exchange = await readLatestOperatorExchange(conversationId);
  const { data, error } = await getSupabaseAdmin()
    .from("conversations")
    .update({
      housekeeping_hold_position: null,
      housekeeping_resumed_through_position: Math.max(holdPosition, exchange?.position ?? -1)
    })
    .eq("id", conversationId)
    .eq("housekeeping_hold_position", holdPosition)
    .select("id")
    .maybeSingle();
  if (error) {
    throw new Error(`Could not resume housekeeping: ${error.message}`);
  }
  return Boolean(data);
}

async function readLatestOperatorExchange(conversationId: string, checkpointPosition = -1) {
  const { data, error } = await getSupabaseAdmin()
    .from("conversation_messages")
    .select("position, role, turn_id, created_at")
    .eq("conversation_id", conversationId)
    .eq("source", "chat_api")
    .gt("position", checkpointPosition)
    .order("position", { ascending: false })
    .limit(2);
  if (error) {
    throw new Error(`Could not check recent Operator chat: ${error.message}`);
  }
  return latestCompletedOperatorExchange(data ?? []);
}
