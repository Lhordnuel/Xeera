-- Xeera 0006: invitation delivery + follow-up tracking.
--
-- One row per (organisation, role, candidate) recording that Vaultio emailed
-- an assessment invitation link after the recruiter approved it and candidate
-- consent was recorded. Follow-up reminders (also human-approved) increment
-- follow_up_count and set last_follow_up_at. Server-only table.

create table if not exists public.invitation_deliveries (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  mission_id uuid not null,
  approval_id uuid not null references public.approvals(id) on delete cascade,
  role_id uuid not null,
  role_title text,
  candidate_id uuid not null,
  candidate_name text,
  invitation_id uuid,
  invite_url text,
  delivery_status text not null default 'sent' check (delivery_status in ('sent', 'failed')),
  recipient_masked text,
  message_id text,
  sent_at timestamptz,
  follow_up_count integer not null default 0,
  last_follow_up_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, role_id, candidate_id),
  seq bigserial
);
create index if not exists invitation_deliveries_org_mission_idx on public.invitation_deliveries(organization_id, mission_id);

alter table public.invitation_deliveries enable row level security;

do $$
declare
  role_name text;
begin
  foreach role_name in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = role_name) then
      execute format('revoke all on public.invitation_deliveries from %I', role_name);
    end if;
  end loop;
end
$$;
