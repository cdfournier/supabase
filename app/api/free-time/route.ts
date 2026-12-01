import { NextResponse } from "next/server";
import {
  cancelCurrent as cancelCurrentFreeMoment,
  forceStopCurrent as forceStopCurrentFreeMoment,
  liveStatus as freeTimeLiveStatus,
  start as startFreeTime,
  previewPrompt as previewFreeTimePrompt,
  setActionLimit as setFreeMomentActionLimit,
  statusWithSettings as freeTimeStatus,
  stop as stopFreeTime,
  tick as tickFreeTime
} from "@/lib/free-time";

export const runtime = "nodejs";

export async function GET(request: Request) {
  const live = new URL(request.url).searchParams.get("live") === "1";

  return NextResponse.json(live ? freeTimeLiveStatus() : await freeTimeStatus(), {
    headers: { "Cache-Control": "no-store, max-age=0" }
  });
}

export async function POST(request: Request) {
  try {
    const body = await request.json();
    const action = String(body.action ?? "");

    if (action === "start") {
      const intervalMinutes = optionalNumber(body.intervalMinutes);
      const scheduleMode = optionalScheduleMode(body.scheduleMode);

      return NextResponse.json(await startFreeTime(intervalMinutes, scheduleMode));
    }

    if (action === "stop") {
      return NextResponse.json(await stopFreeTime());
    }

    if (action === "cancel_current") {
      return NextResponse.json(await cancelCurrentFreeMoment(optionalReason(body.reason), optionalRunId(body.runId)));
    }

    if (action === "force_stop_current") {
      return NextResponse.json(await forceStopCurrentFreeMoment(optionalReason(body.reason), optionalRunId(body.runId)));
    }

    if (action === "tick") {
      return NextResponse.json(await tickFreeTime(optionalAgent(body.agent)));
    }

    if (action === "set_action_limit") {
      return NextResponse.json(
        await setFreeMomentActionLimit(requiredAgent(body.agent), optionalActionLimit(body.actionLimit))
      );
    }

    if (action === "preview_prompt") {
      return NextResponse.json(await previewFreeTimePrompt(requiredAgent(body.agent)));
    }

    return NextResponse.json(
      { error: 'Choose action "start", "stop", "cancel_current", "force_stop_current", "tick", "set_action_limit", or "preview_prompt".' },
      { status: 400 }
    );
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Unknown Free Moments error" },
      { status: 500 }
    );
  }
}

function optionalActionLimit(value: unknown) {
  if (value === null || value === undefined || value === "") {
    return null;
  }

  const parsed = Number(value);

  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 1_000) {
    throw new Error("Free Moments action limit must be a whole number from 0 to 1000, or no cap.");
  }

  return parsed;
}

function optionalNumber(value: unknown) {
  if (value === undefined || value === null || value === "") {
    return undefined;
  }

  return Number(value);
}

function optionalAgent(value: unknown) {
  if (value === undefined || value === null || value === "") {
    return undefined;
  }

  const agent = String(value);

  if (agent !== "soren" && agent !== "varro") {
    throw new Error("Free Moments agent must be soren or varro.");
  }

  return agent;
}

function requiredAgent(value: unknown) {
  const agent = optionalAgent(value);

  if (!agent) {
    throw new Error("Free Moments preview_prompt requires agent soren or varro.");
  }

  return agent;
}

function optionalScheduleMode(value: unknown) {
  if (value === undefined || value === null || value === "") {
    return undefined;
  }

  const scheduleMode = String(value);

  if (scheduleMode !== "round_robin" && scheduleMode !== "paired") {
    throw new Error("Free Moments scheduleMode must be round_robin or paired.");
  }

  return scheduleMode;
}

function optionalReason(value: unknown) {
  if (value === undefined || value === null) {
    return undefined;
  }

  const reason = String(value).trim();
  return reason ? reason.slice(0, 500) : undefined;
}

function optionalRunId(value: unknown) {
  if (value === undefined) {
    return undefined;
  }

  if (typeof value !== "string" || !value.trim()) {
    throw new Error("A Free Moment run ID must be a nonempty string.");
  }

  return value.trim();
}
