-- Xeera 0009: autonomous work — morning briefs, shared public opportunities,
-- weekly 3-company focus.
--
-- * morning_briefs: one daily digest per user (in-app message + email).
-- * opportunity_pool: PUBLIC job listing data only. No organisation, user,
--   evidence, pitch or conversation fields live here, so a job found in one
--   talent's search can be matched to another talent without moving private
--   data between workspaces.
-- * talent_opportunities: per-talent inbox of matched public opportunities,
--   with fit reasons computed from the recipient's own brief/evidence only.
-- * talent_weekly_focus / talent_focus_companies: Xeera proposes 3 companies
--   each week (with research + a grounded solution plan); the talent confirms
--   them. Pitch drafts are capped at 10 per week, one per company.
-- All tables are server-only: RLS enabled, no client policies or grants.

alter table public.users
  add column if not exists timezone_offset_minutes integer not null default 0;

alter table public.schedules drop constraint if exists schedules_kind_check;
alter table public.schedules
  add constraint schedules_kind_check
  check (kind in ('job_scan', 'evidence_check', 'reminder', 'morning_brief'));

create table if not exists public.opportunity_pool (
  id uuid primary key default gen_random_uuid(),
  fingerprint text not null unique,
  title text not null,
  company text,
  location text,
  url text,
  snippet text,
  description text,
  salary text,
  job_type text,
  required_skills jsonb not null default '[]'::jsonb,
  source_label text not null,
  board text,
  source_kind text not null,
  confidence text not null,
  posted_at text,
  retrieved_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  seq bigserial
);

create table if not exists public.talent_opportunities (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  user_id uuid not null references public.users(id) on delete cascade,
  opportunity_id uuid not null references public.opportunity_pool(id) on delete cascade,
  match_score integer not null default 0,
  match_reasons jsonb not null default '[]'::jsonb,
  status text not null default 'new' check (status in ('new', 'saved', 'dismissed', 'researched')),
  shared_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  seq bigserial,
  unique (organization_id, opportunity_id)
);
create index if not exists talent_opportunities_org_idx on public.talent_opportunities(organization_id, status, match_score desc, created_at desc);

create table if not exists public.talent_weekly_focus (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  user_id uuid not null references public.users(id) on delete cascade,
  week_start text not null,
  status text not null default 'proposed' check (status in ('proposed', 'confirmed')),
  confirmed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  seq bigserial,
  unique (organization_id, week_start)
);

create table if not exists public.talent_focus_companies (
  id uuid primary key default gen_random_uuid(),
  focus_id uuid not null references public.talent_weekly_focus(id) on delete cascade,
  organization_id uuid not null references public.organizations(id) on delete cascade,
  position integer not null,
  status text not null default 'proposed' check (status in ('proposed', 'confirmed', 'replaced')),
  sourced_job_id uuid,
  research_report_id uuid,
  opportunity_id uuid references public.opportunity_pool(id) on delete set null,
  company text,
  role_title text not null,
  location text,
  job_url text,
  solution_plan jsonb,
  pitch_id uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  seq bigserial,
  unique (focus_id, position)
);
create index if not exists talent_focus_companies_focus_idx on public.talent_focus_companies(focus_id, position);

create table if not exists public.morning_briefs (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  user_id uuid not null references public.users(id) on delete cascade,
  account_type text not null check (account_type in ('company', 'talent')),
  brief_date text not null,
  timezone_offset_minutes integer not null default 0,
  content text not null,
  data jsonb not null default '{}'::jsonb,
  conversation_id uuid,
  message_id uuid,
  email_to text,
  email_status text not null default 'not_configured' check (email_status in ('sent', 'failed', 'skipped', 'not_configured')),
  email_reason text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  seq bigserial,
  unique (organization_id, user_id, brief_date)
);
create index if not exists morning_briefs_user_idx on public.morning_briefs(organization_id, user_id, created_at desc);

alter table public.opportunity_pool enable row level security;
alter table public.talent_opportunities enable row level security;
alter table public.talent_weekly_focus enable row level security;
alter table public.talent_focus_companies enable row level security;
alter table public.morning_briefs enable row level security;

do $$
declare
  role_name text;
begin
  foreach role_name in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = role_name) then
      execute format(
        'revoke all on public.opportunity_pool, public.talent_opportunities, public.talent_weekly_focus, public.talent_focus_companies, public.morning_briefs from %I',
        role_name
      );
    end if;
  end loop;
end
$$;
