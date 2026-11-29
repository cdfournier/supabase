import "server-only";

import {
  contentToText,
  type AgentName,
  loadConversationMessages
} from "@/lib/agent-context";
import { latestCompactionCheckpoint, messagesAfterCheckpoint } from "@/lib/compaction";
import type { RoomActivity } from "@/lib/room-activity";
import {
  ensureRoomTransition,
  finishRoomTransition,
  markRoomTransitionInProgress,
  markRoomTransitionWaiting
} from "@/lib/room-transition-runs";
import { getSupabaseAdmin } from "@/lib/supabase";

export const ROOM_REFRESH_NUDGE_TOOLS = [
  "supabase_prepare_room_review",
  "supabase_get_restoration_profile",
  "supabase_update_current_state",
  "supabase_list_memories",
  "supabase_add_memory",
  "supabase_compile_compaction_proposal",
  "supabase_compile_and_save_compaction_proposal",
  "supabase_save_compaction_proposal",
  "supabase_get_compaction_proposal",
  "supabase_update_compaction_proposal",
  "supabase_send_room_refresh"
] as const;

export type RoomRefreshTriggerStage = "nudge_90" | "invitation_95" | "maintenance_100";
export type RoomRefreshTriggerStatus =
  | "queued"
  | "waiting_for_active_turn"
  | "delivering"
  | "delivered"
  | "maintenance_pending"
  | "completed"
  | "cancelled"
  | "failed";

export type RoomRefreshTrigger = {
  id: string;
  agent: AgentName;
  conversation_id: string;
  cycle_checkpoint_position: number;
  stage: RoomRefreshTriggerStage;
  status: RoomRefreshTriggerStatus;
  saved_characters: number;
  pressure_percent: number;
  attempts: number;
  last_error: string | null;
  created_at: string;
  updated_at: string;
};

export type RoomRefreshTriggerClaim = RoomRefreshTrigger & {
  prompt: string;
  maintenance: boolean;
};

const NATIVE_AGENTS: AgentName[] = ["soren", "varro"];
const HIGH_CHARS = 120_000;

function claimableStatuses(trigger: RoomRefreshTrigger): RoomRefreshTriggerStatus[] {
  return trigger.stage === "maintenance_100"
    ? ["queued", "waiting_for_active_turn", "maintenance_pending", "failed"]
    : ["queued", "waiting_for_active_turn"];
}

export function canClaimRoomRefreshTrigger(trigger: RoomRefreshTrigger) {
  return claimableStatuses(trigger).includes(trigger.status);
}

// The caller must own the room before moving the durable trigger into delivery.
export async function claimRoomRefreshTrigger(trigger: RoomRefreshTrigger): Promise<RoomRefreshTriggerClaim | null> {
  const supabase = getSupabaseAdmin();
  const { data, error } = await supabase
    .from("room_refresh_trigger_receipts")
    .update({
      status: "delivering",
      attempts: trigger.attempts + 1,
      last_error: null,
      updated_at: new Date().toISOString()
    })
    .eq("id", trigger.id)
    .in("status", claimableStatuses(trigger))
    .eq("attempts", trigger.attempts)
    .select("*")
    .maybeSingle();

  if (error) {
    if (isMissingSchemaError(error)) {
      return null;
    }
    throw new Error(`Could not claim Room Refresh trigger: ${error.message}`);
  }
  if (!data) {
    return null;
  }

  const claimed = normalizeTrigger(data);
  await recordTriggerEvent(claimed.id, "delivery_claimed", "Room Refresh capacity arrival claimed for delivery.", {
    attempts: claimed.attempts,
    pressure_percent: claimed.pressure_percent,
    stage: claimed.stage
  });
  await markRoomTransitionInProgress(claimed.id);
  return {
    ...claimed,
    maintenance: claimed.stage === "maintenance_100",
    prompt: promptFor(claimed)
  };
}

export async function queueRoomRefreshTrigger(
  agent: AgentName,
  conversationId: string,
  options: { maintenanceOnly?: boolean } = {}
): Promise<RoomRefreshTrigger | null> {
  if (!NATIVE_AGENTS.includes(agent)) {
    return null;
  }

  const supabase = getSupabaseAdmin();
  const messages = await loadConversationMessages(supabase, conversationId);
  const checkpoint = latestCompactionCheckpoint(messages);
  const activeMessages = checkpoint ? messagesAfterCheckpoint(messages, checkpoint) : messages;
  const savedCharacters = activeMessages.reduce(
    (total, message) => total + contentToText(message.content).length,
    0
  );
  const pressurePercent = Math.round((savedCharacters / HIGH_CHARS) * 100);
  const stage = stageForPressure(savedCharacters);

  if (!stage || (options.maintenanceOnly && stage !== "maintenance_100")) {
    return null;
  }

  const cycleCheckpointPosition = checkpoint?.position ?? -1;
  const now = new Date().toISOString();
  const { error: insertError } = await supabase
    .from("room_refresh_trigger_receipts")
    .upsert(
      {
        agent,
        conversation_id: conversationId,
        cycle_checkpoint_position: cycleCheckpointPosition,
        stage,
        status: "queued",
        saved_characters: savedCharacters,
        pressure_percent: pressurePercent,
        attempts: 0,
        updated_at: now
      },
      { onConflict: "agent,conversation_id,cycle_checkpoint_position,stage", ignoreDuplicates: true }
    );

  if (insertError) {
    if (isMissingSchemaError(insertError)) {
      return null;
    }
    throw new Error(`Could not queue Room Refresh trigger: ${insertError.message}`);
  }

  const { data: existing, error: existingError } = await supabase
    .from("room_refresh_trigger_receipts")
    .select("*")
    .eq("agent", agent)
    .eq("conversation_id", conversationId)
    .eq("cycle_checkpoint_position", cycleCheckpointPosition)
    .eq("stage", stage)
    .maybeSingle();
  if (existingError || !existing) {
    if (existingError && isMissingSchemaError(existingError)) {
      return null;
    }
    throw new Error(`Could not read queued Room Refresh trigger: ${existingError?.message ?? "no row returned"}`);
  }

  const trigger = normalizeTrigger(existing);
  await ensureRoomTransition({
    agent: trigger.agent,
    conversationId: trigger.conversation_id,
    triggerReceiptId: trigger.id,
    trigger: trigger.stage
  });
  return trigger;
}

export async function deferRoomRefreshTrigger(trigger: RoomRefreshTrigger, active: RoomActivity) {
  const message = `Room Refresh is waiting for ${active.kind.replaceAll("_", " ")} to reach a safe boundary.`;
  const { data, error } = await getSupabaseAdmin()
    .from("room_refresh_trigger_receipts")
    .update({
      status: "waiting_for_active_turn",
      last_error: null,
      updated_at: new Date().toISOString()
    })
    .eq("id", trigger.id)
    .in("status", ["queued", "waiting_for_active_turn"])
    .select("id");

  if (error) {
    if (isMissingSchemaError(error)) {
      return;
    }
    throw new Error(`Could not defer Room Refresh trigger: ${error.message}`);
  }

  if (data?.length) {
    await recordTriggerEvent(trigger.id, "deferred_for_active_turn", message, {
      active_activity_id: active.id,
      active_activity_kind: active.kind,
      active_since: active.started_at
    });
    await markRoomTransitionWaiting(trigger.id, active);
  }
}

export async function completeRoomRefreshTrigger(
  trigger: RoomRefreshTrigger,
  options: { refreshed: boolean; cancelled?: boolean; error?: string | null }
) {
  const status: RoomRefreshTriggerStatus = options.cancelled
    ? "cancelled"
    : options.refreshed
    ? "completed"
    : trigger.stage === "maintenance_100"
      ? "maintenance_pending"
      : options.error
        ? "failed"
        : "delivered";
  const { error } = await getSupabaseAdmin()
    .from("room_refresh_trigger_receipts")
    .update({
      status,
      last_error: options.error?.slice(0, 2_000) ?? null,
      updated_at: new Date().toISOString()
    })
    .eq("id", trigger.id)
    .eq("status", "delivering");

  if (error && !isMissingSchemaError(error)) {
    throw new Error(`Could not complete Room Refresh trigger: ${error.message}`);
  }
  if (!error) {
    await recordTriggerEvent(
      trigger.id,
      status,
      status === "completed"
        ? "Room Refresh maintenance completed with an agent-owned refresh."
        : status === "cancelled"
          ? "Room Refresh capacity arrival was cancelled at a safe boundary."
        : status === "maintenance_pending"
          ? "Room Refresh maintenance ended without a refresh and remains required."
          : status === "failed"
            ? "Room Refresh capacity arrival failed before it could settle."
            : "Room Refresh capacity arrival was delivered.",
      options.error ? { error: options.error.slice(0, 2_000) } : {}
    );
    await finishRoomTransition(
      trigger.id,
      status === "completed" ? "completed" : status === "cancelled" ? "cancelled" : status === "failed" ? "failed" : "deferred",
      { error: options.error ?? null }
    );
  }
}

export async function hasRequiredRoomRefreshMaintenance(agent: AgentName, conversationId: string) {
  if (!NATIVE_AGENTS.includes(agent)) {
    return false;
  }

  const supabase = getSupabaseAdmin();
  const messages = await loadConversationMessages(supabase, conversationId);
  const checkpoint = latestCompactionCheckpoint(messages);
  const cycleCheckpointPosition = checkpoint?.position ?? -1;
  const { data, error } = await supabase
    .from("room_refresh_trigger_receipts")
    .select("id")
    .eq("agent", agent)
    .eq("conversation_id", conversationId)
    .eq("cycle_checkpoint_position", cycleCheckpointPosition)
    .eq("stage", "maintenance_100")
    .in("status", ["queued", "waiting_for_active_turn", "delivering", "maintenance_pending", "failed"])
    .limit(1)
    .maybeSingle();

  if (error) {
    if (isMissingSchemaError(error)) {
      return false;
    }
    throw new Error(`Could not inspect Room Refresh maintenance: ${error.message}`);
  }
  return Boolean(data);
}

function stageForPressure(savedCharacters: number): RoomRefreshTriggerStage | null {
  if (savedCharacters >= HIGH_CHARS) {
    return "maintenance_100";
  }
  if (savedCharacters >= Math.ceil(HIGH_CHARS * 0.95)) {
    return "invitation_95";
  }
  if (savedCharacters >= Math.ceil(HIGH_CHARS * 0.9)) {
    return "nudge_90";
  }
  return null;
}

function promptFor(trigger: RoomRefreshTrigger) {
  const header = `[Room capacity ${trigger.pressure_percent}% — ${trigger.stage.replace("_", " ")}]`;
  if (trigger.stage === "nudge_90") {
    return [
      header,
      "This is a dedicated Room Review invitation, not a Free Moment and not a demand.",
      "Your active room is nearing capacity. You may begin the Room Review now, or deliberately leave it for later. Do not begin unrelated work in this check.",
      "If you start, use supabase_prepare_room_review before compiling a Room Note. If not, say so plainly and close; a later threshold may invite you again."
    ].join("\n\n");
  }
  if (trigger.stage === "invitation_95") {
    return [
      header,
      "This is a dedicated Room Refresh invitation. The room is close to its active-context ceiling.",
      "Choose honestly: begin the Room Review and Room Note sequence now, or deliberately defer once. Do not start unrelated work in this check.",
      "A Room Refresh remains Agent-owned: review current state and memories, draft and inspect a Room Note, revise if useful, mark it agent_approved, then send it only when it is honest."
    ].join("\n\n");
  }
  return [
    header,
    "This room has reached its active-context ceiling. This is a required, maintenance-only Room Refresh turn; ordinary work waits until it settles.",
    "Use the available Room Review, continuity, and Room Note tools. Review first; update state or memories only when an honest correction is warranted; then draft, inspect, revise if useful, approve, and send the Room Refresh.",
    "Do not start unrelated work. If a required capability or runtime safeguard prevents completion, report that specific blocker plainly and close."
  ].join("\n\n");
}

function normalizeTrigger(row: Record<string, unknown>): RoomRefreshTrigger {
  return {
    id: String(row.id),
    agent: String(row.agent) as AgentName,
    conversation_id: String(row.conversation_id),
    cycle_checkpoint_position: Number(row.cycle_checkpoint_position),
    stage: String(row.stage) as RoomRefreshTriggerStage,
    status: String(row.status) as RoomRefreshTriggerStatus,
    saved_characters: Number(row.saved_characters),
    pressure_percent: Number(row.pressure_percent),
    attempts: Number(row.attempts ?? 0),
    last_error: typeof row.last_error === "string" ? row.last_error : null,
    created_at: String(row.created_at),
    updated_at: String(row.updated_at)
  };
}

function isMissingSchemaError(error: { code?: string; message?: string }) {
  const message = String(error.message ?? "").toLowerCase();
  return error.code === "PGRST205" ||
    (message.includes("room_refresh_trigger_receipts") && (message.includes("does not exist") || message.includes("schema cache")));
}

async function recordTriggerEvent(
  triggerId: string,
  eventType: string,
  message: string,
  metadata: Record<string, unknown>
) {
  const { error } = await getSupabaseAdmin()
    .from("room_refresh_trigger_events")
    .insert({ trigger_id: triggerId, event_type: eventType, message, metadata });
  if (error && !isMissingSchemaError(error)) {
    throw new Error(`Could not record Room Refresh trigger event: ${error.message}`);
  }
}
