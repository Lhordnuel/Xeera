-- Xeera 0002: account types + talent workspace tables.
--
-- organisations.account_type separates company (recruiter) workspaces from
-- personal talent workspaces. Every talent table is organisation-scoped and
-- tenant-isolated in server code; RLS below is defence in depth and only
-- grants member SELECT on non-credential tables. integration_oauth_states is
-- server-only (RLS enabled, no policies, no client grants).

alter table public.organizations
  add column if not exists account_type text not null default 'company'
    check (account_type in ('company', 'talent'));

alter table public.integrations
  add column if not exists account_type text not null default 'company'
    check (account_type in ('company', 'talent'));

create table if not exists public.integration_oauth_states (
  state_hash text primary key,
  organization_id uuid not null references public.organizations(id) on delete cascade,
  user_id uuid not null references public.users(id) on delete cascade,
  account_type text not null check (account_type in ('company', 'talent')),
  verifier_ciphertext text not null,
  redirect_uri text not null,
  scopes jsonb not null default '[]'::jsonb,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);
create index if not exists integration_oauth_states_expiry_idx on public.integration_oauth_states(expires_at);

create table if not exists public.talent_profiles (
  organization_id uuid primary key references public.organizations(id) on delete cascade,
  user_id uuid not null references public.users(id),
  step text not null default 'intake'
    check (step in ('intake', 'connect', 'verify', 'jobs', 'research', 'pitch', 'ready')),
  intake jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.talent_reports (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  user_id uuid not null references public.users(id),
  provider text not null default 'vaultio',
  report jsonb not null,
  generated_at timestamptz not null default now()
);
create index if not exists talent_reports_org_idx on public.talent_reports(organization_id, generated_at desc);

create table if not exists public.job_sourcing_runs (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  user_id uuid not null references public.users(id),
  provider text not null,
  meta jsonb not null default '{}'::jsonb,
  notes jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists job_sourcing_runs_org_idx on public.job_sourcing_runs(organization_id, created_at desc);

create table if not exists public.sourced_jobs (
  id uuid primary key default gen_random_uuid(),
  run_id uuid not null references public.job_sourcing_runs(id) on delete cascade,
  organization_id uuid not null references public.organizations(id) on delete cascade,
  position integer not null default 0,
  job jsonb not null,
  created_at timestamptz not null default now()
);
create index if not exists sourced_jobs_org_idx on public.sourced_jobs(organization_id, created_at desc);

create table if not exists public.research_reports (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  user_id uuid not null references public.users(id),
  sourced_job_id uuid,
  company text,
  role_title text not null,
  report jsonb not null,
  created_at timestamptz not null default now()
);
create index if not exists research_reports_org_idx on public.research_reports(organization_id, created_at desc);

create table if not exists public.pitch_drafts (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  user_id uuid not null references public.users(id),
  research_report_id uuid references public.research_reports(id) on delete set null,
  sourced_job_id uuid,
  status text not null default 'draft' check (status in ('draft', 'approved', 'changes_requested')),
  draft jsonb not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists pitch_drafts_org_idx on public.pitch_drafts(organization_id, created_at desc);

create table if not exists public.schedules (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  user_id uuid not null references public.users(id) on delete cascade,
  title text not null,
  prompt text not null,
  kind text not null check (kind in ('job_scan', 'evidence_check', 'reminder')),
  cadence text not null check (cadence in ('daily', 'weekly', 'monthly', 'once')),
  time_of_day text not null default '09:00',
  day_of_week integer,
  day_of_month integer,
  timezone_offset_minutes integer not null default 0,
  next_run_at timestamptz not null,
  last_run_at timestamptz,
  last_status text,
  last_result text,
  status text not null default 'active' check (status in ('active', 'paused')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint schedules_time_check check (time_of_day ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  constraint schedules_day_check check (
    (cadence = 'weekly' and day_of_week between 0 and 6)
    or (cadence = 'monthly' and day_of_month between 1 and 28)
    or (cadence in ('daily', 'once'))
  )
);
create index if not exists schedules_due_idx on public.schedules(status, next_run_at);

create table if not exists public.activity_events (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  user_id uuid,
  kind text not null,
  title text not null,
  detail text,
  status text not null default 'info' check (status in ('ok', 'info', 'warning', 'error')),
  refs jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists activity_events_org_idx on public.activity_events(organization_id, created_at desc);

-- Row level security (defence in depth; the API server is the only writer).
alter table public.integration_oauth_states enable row level security;
alter table public.talent_profiles enable row level security;
alter table public.talent_reports enable row level security;
alter table public.job_sourcing_runs enable row level security;
alter table public.sourced_jobs enable row level security;
alter table public.research_reports enable row level security;
alter table public.pitch_drafts enable row level security;
alter table public.schedules enable row level security;
alter table public.activity_events enable row level security;

drop policy if exists talent_profiles_select_member on public.talent_profiles;
create policy talent_profiles_select_member on public.talent_profiles
  for select using (xeera_is_org_member(organization_id));

drop policy if exists talent_reports_select_member on public.talent_reports;
create policy talent_reports_select_member on public.talent_reports
  for select using (xeera_is_org_member(organization_id));

drop policy if exists job_sourcing_runs_select_member on public.job_sourcing_runs;
create policy job_sourcing_runs_select_member on public.job_sourcing_runs
  for select using (xeera_is_org_member(organization_id));

drop policy if exists sourced_jobs_select_member on public.sourced_jobs;
create policy sourced_jobs_select_member on public.sourced_jobs
  for select using (xeera_is_org_member(organization_id));

drop policy if exists research_reports_select_member on public.research_reports;
create policy research_reports_select_member on public.research_reports
  for select using (xeera_is_org_member(organization_id));

drop policy if exists pitch_drafts_select_member on public.pitch_drafts;
create policy pitch_drafts_select_member on public.pitch_drafts
  for select using (xeera_is_org_member(organization_id));

drop policy if exists schedules_select_member on public.schedules;
create policy schedules_select_member on public.schedules
  for select using (xeera_is_org_member(organization_id));

drop policy if exists activity_events_select_member on public.activity_events;
create policy activity_events_select_member on public.activity_events
  for select using (xeera_is_org_member(organization_id));

do $$
declare
  role_name text;
begin
  foreach role_name in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = role_name) then
      execute format(
        'revoke all on public.integration_oauth_states, public.talent_profiles, public.talent_reports, public.job_sourcing_runs, public.sourced_jobs, public.research_reports, public.pitch_drafts, public.schedules, public.activity_events from %I',
        role_name
      );
      execute format(
        'grant select on public.talent_profiles, public.talent_reports, public.job_sourcing_runs, public.sourced_jobs, public.research_reports, public.pitch_drafts, public.schedules, public.activity_events to %I',
        role_name
      );
    end if;
  end loop;
end
$$;
