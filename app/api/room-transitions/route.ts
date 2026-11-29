import { NextResponse } from "next/server";

import { conversationIdFor, isAgentName } from "@/lib/agent-context";
import { resumeHeldRoomRefresh } from "@/lib/chat-runtime";
import { readHousekeepingChatHold } from "@/lib/room-refresh-chat-hold";
import { activeRoomTransitionForTrigger, recentRoomTransitionEvents } from "@/lib/room-transition-runs";
import { getSupabaseAdmin } from "@/lib/supabase";

const NO_STORE_HEADERS = { "Cache-Control": "no-store, max-age=0" };

export async function GET(request: Request) {
  const agent = new URL(request.url).searchParams.get("agent") ?? "";
  if (!isAgentName(agent)) {
    return NextResponse.json({ error: "Choose soren or varro." }, { status: 400, headers: NO_STORE_HEADERS });
  }

  try {
    const conversationId = conversationIdFor(agent);
    const hold = await readHousekeepingChatHold(conversationId);
    const holdPosition = hold?.housekeeping_hold_position ?? null;
    if (holdPosition !== null) {
      return NextResponse.json({ transition: null, hold_position: holdPosition }, { headers: NO_STORE_HEADERS });
    }

    const supabase = getSupabaseAdmin();
    const { data: trigger, error } = await supabase
      .from("room_refresh_trigger_receipts")
      .select("id, status, stage, created_at")
      .eq("agent", agent)
      .eq("conversation_id", conversationId)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (error && error.code !== "42P01" && error.code !== "PGRST205") {
      throw new Error(error.message);
    }
    if (!trigger) {
      return NextResponse.json({ transition: null }, { headers: NO_STORE_HEADERS });
    }

    // A hold can span multiple capacity thresholds. Show the newest trigger
    // so a queued invitation at an earlier threshold does not reappear.
    const transition = await activeRoomTransitionForTrigger(trigger.id);
    const maintenancePending = trigger.status === "maintenance_pending";
    if (maintenancePending || transition?.status === "queued" || transition?.status === "waiting_for_active_turn") {
      const { count, error: archiveError } = await supabase
        .from("compaction_archives")
        .select("id", { count: "exact", head: true })
        .eq("conversation_id", conversationId)
        .eq("archive_status", "completed")
        .gt("completed_at", trigger.created_at);
      if (archiveError) {
        throw new Error(archiveError.message);
      }
      if (count && count > 0) {
        return NextResponse.json({ transition: null }, { headers: NO_STORE_HEADERS });
      }
    }

    if (transition) {
      const timeline = await recentRoomTransitionEvents(transition.id);
      return NextResponse.json({
        transition: {
          id: transition.id,
          status: transition.status,
          stage: transition.stage,
          started_at: transition.started_at,
          last_activity: transition.last_activity,
          timeline
        }
      }, { headers: NO_STORE_HEADERS });
    }

    // A maintenance attempt can end without producing a Room Refresh.
    return NextResponse.json({
      transition: null,
      maintenance_pending: maintenancePending,
      legacy_activity: trigger.status === "delivering" ? trigger.stage : null
    }, { headers: NO_STORE_HEADERS });
  } catch (error) {
    return NextResponse.json({
      error: error instanceof Error ? error.message : "Could not load housekeeping activity."
    }, { status: 500, headers: NO_STORE_HEADERS });
  }
}

export async function POST(request: Request) {
  const body = await request.json().catch(() => null);
  const agent = typeof body?.agent === "string" ? body.agent : "";
  const holdPosition = body?.hold_position;
  if (!isAgentName(agent) || !Number.isSafeInteger(holdPosition) || holdPosition < 0) {
    return NextResponse.json({ error: "Choose an agent with a housekeeping hold." }, {
      status: 400, headers: NO_STORE_HEADERS
    });
  }

  try {
    const outcome = await resumeHeldRoomRefresh(agent, conversationIdFor(agent), holdPosition);
    return NextResponse.json(outcome, {
      status: outcome.resumed ? 202 : 409, headers: NO_STORE_HEADERS
    });
  } catch (error) {
    return NextResponse.json({
      error: error instanceof Error ? error.message : "Could not resume housekeeping."
    }, { status: 500, headers: NO_STORE_HEADERS });
  }
}
