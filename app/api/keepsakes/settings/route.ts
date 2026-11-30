import { NextResponse } from "next/server";

import { getSupabaseAdmin } from "@/lib/supabase";

const agents = ["soren", "varro"] as const;
const settingsColumns = "agent, access_level, requires_operator_approval";

export async function GET() {
  const { data, error } = await getSupabaseAdmin()
    .from("agent_capabilities")
    .select(settingsColumns)
    .eq("surface", "keepsakes")
    .in("agent", agents);

  if (error) {
    return NextResponse.json({ error: "Could not load Keepsake settings." }, { status: 500 });
  }

  return NextResponse.json({
    settings: agents.map((agent) => {
      const row = data.find((setting) => setting.agent === agent);
      return {
        agent,
        // Keepsakes has no draft tools. Older approval-only rows remain blocked.
        access_level: row?.access_level === "write" ? "write"
          : row?.access_level === "read_only" || row?.access_level === "draft" ? "read_only"
          : "off",
        requires_operator_approval: row?.requires_operator_approval === true ||
          row?.access_level === "operator_approval_required"
      };
    })
  });
}

export async function PATCH(request: Request) {
  const body = await request.json().catch(() => null);
  const { agent, access_level, requires_operator_approval } = body ?? {};

  if (agent !== "soren" && agent !== "varro") {
    return NextResponse.json({ error: "Choose Soren or Varro." }, { status: 400 });
  }
  if (access_level !== "off" && access_level !== "read_only" && access_level !== "write") {
    return NextResponse.json({ error: "Choose a Keepsake access level." }, { status: 400 });
  }
  if (typeof requires_operator_approval !== "boolean") {
    return NextResponse.json({ error: "Choose whether to require Operator approval." }, { status: 400 });
  }

  const { data, error } = await getSupabaseAdmin()
    .from("agent_capabilities")
    .upsert({
      agent,
      surface: "keepsakes",
      access_level,
      requires_operator_approval,
      updated_at: new Date().toISOString()
    }, { onConflict: "agent,surface", defaultToNull: false })
    .select(settingsColumns)
    .single();

  if (error) {
    return NextResponse.json({ error: "Could not save Keepsake settings." }, { status: 500 });
  }

  return NextResponse.json({ setting: data });
}
