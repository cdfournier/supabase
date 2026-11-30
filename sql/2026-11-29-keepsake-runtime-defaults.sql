-- Apply after the Keepsake media migration. Grant standing access to the
-- native agents in this runtime. Roll back per Agent in Operator settings.
insert into public.agent_capabilities as capability
  (agent, surface, access_level, requires_operator_approval, notes)
select name, 'keepsakes', 'write', false,
  'Private Agent-owned keepsake assets. Operator manages access per Agent.'
from public.agents
where name in ('soren', 'varro')
on conflict (agent, surface) do update
set access_level = excluded.access_level,
    notes = excluded.notes,
    updated_at = now()
-- Only replace rows that still match the original seed.
where capability.access_level = 'off'
  and capability.requires_operator_approval = false
  and capability.notes = 'Private Agent-owned keepsake assets. Explicitly enabled per Agent.'
  and capability.created_at = capability.updated_at
  and capability.default_bias is null
  and capability.notify_operator = 'audit_only'
  and capability.max_actions_per_moment is null
  and capability.quiet_mode = false
  and capability.metadata = '{}'::jsonb;
