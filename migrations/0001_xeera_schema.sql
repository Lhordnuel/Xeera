-- Xeera production PostgreSQL schema + RLS.
--
-- This mirrors the local SQLite store in src/server/db.ts (the local MVP runs
-- without Docker) with Postgres-native types. JSON columns that SQLite stores
-- as TEXT are jsonb here; ids are uuid; timestamps are timestamptz.
--
-- Access model
-- ------------
-- * The Xeera API server is the only writer. In a hosted deployment it connects
--   with a server-side role that bypasses RLS (for example Supabase
--   `service_role`), after authenticating the user and resolving organisation
--   scope from membership in server code. The browser never receives that
--   credential or talks to PostgREST directly.
-- * RLS below is defence in depth for any direct client connection. Members
--   may SELECT rows in their own organisation (conversations/messages only
--   their own). There are intentionally NO insert/update/delete policies for
--   client roles on approvals, missions, tool_executions, action_ledger,
--   outbox_events, integrations or screening tables: writes must go through the
--   policy layer and approval gate in the server, never around them.
-- * integration_secrets, sessions, outbox_events and webhook_events have RLS
--   enabled with no policies at all, so they are server-only.
--
-- The helper reads the standard Supabase JWT subject claim without depending
-- on the auth schema being installed; in a non-Supabase deployment set
-- `request.jwt.claim.sub` (or `request.jwt.claims`) per request.

create extension if not exists pgcrypto;

-- ---------------------------------------------------------------------------
-- Identity and tenancy
-- ---------------------------------------------------------------------------

create table if not exists organizations (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  created_at timestamptz not null default now()
);

create table if not exists users (
  id uuid primary key default gen_random_uuid(),
  auth_subject text not null unique,
  email text not null unique,
  display_name text,
  -- Used by the local password login. Production deployments may use an
  -- external identity provider and leave this null.
  password_hash text,
  created_at timestamptz not null default now()
);

create table if not exists organization_members (
  organization_id uuid not null references organizations(id) on delete cascade,
  user_id uuid not null references users(id) on delete cascade,
  role text not null check (role in ('owner','admin','recruiter','talent','viewer')),
  created_at timestamptz not null default now(),
  primary key (organization_id, user_id)
);
create index if not exists organization_members_user_idx on organization_members(user_id);

-- Local cookie sessions (opaque token hash only). Hosted deployments normally
-- verify the identity provider's JWT instead; the table is still provided so
-- the server schema is complete.
create table if not exists sessions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users(id) on delete cascade,
  organization_id uuid not null references organizations(id) on delete cascade,
  token_hash text not null unique,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);
create index if not exists sessions_user_idx on sessions(user_id);

-- ---------------------------------------------------------------------------
-- Vaultio connection: metadata in `integrations`, ciphertext in a separate
-- server-only table. The plaintext API key is never stored or returned.
-- ---------------------------------------------------------------------------

create table if not exists integrations (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  provider text not null,
  external_account_id text,
  external_account_name text,
  base_url text,
  credential_ref text not null,
  scopes jsonb not null default '[]'::jsonb,
  status text not null default 'active'
    check (status in ('active','reauthorization_required','revoked','error')),
  key_fingerprint text,
  last_verified_at timestamptz,
  last_error text,
  last_error_code text,
  connected_by uuid references users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, provider)
);

create table if not exists integration_secrets (
  id uuid primary key default gen_random_uuid(),
  integration_id uuid not null unique references integrations(id) on delete cascade,
  -- AES-256-GCM envelope: v1.<iv>.<tag>.<ciphertext> (base64url). In production
  -- the wrapping key belongs in KMS / a secret manager, not in this database.
  ciphertext text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- Conversations and missions
-- ---------------------------------------------------------------------------

create table if not exists conversations (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  user_id uuid not null references users(id),
  channel text not null default 'web' check (channel in ('web','whatsapp','api')),
  title text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists conversations_org_updated_idx on conversations(organization_id, updated_at desc);

create table if not exists messages (
  id uuid primary key default gen_random_uuid(),
  conversation_id uuid not null references conversations(id) on delete cascade,
  role text not null check (role in ('user','assistant','tool','system')),
  content text not null,
  metadata jsonb not null default '{}'::jsonb,
  dedupe_key text unique,
  created_at timestamptz not null default now()
);
create index if not exists messages_conversation_created_idx on messages(conversation_id, created_at);

create table if not exists missions (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  requested_by uuid not null references users(id),
  conversation_id uuid references conversations(id) on delete set null,
  mission_type text not null,
  objective text not null,
  status text not null default 'queued'
    check (status in ('queued','running','awaiting_approval','completed','blocked','failed','cancelled')),
  external_role_id text,
  role_title text,
  input jsonb not null default '{}'::jsonb,
  progress jsonb not null default '{}'::jsonb,
  checkpoint jsonb not null default '{}'::jsonb,
  result jsonb,
  error jsonb,
  idempotency_key text,
  started_at timestamptz,
  finished_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, idempotency_key)
);
create index if not exists missions_org_created_idx on missions(organization_id, created_at desc);
create index if not exists missions_org_status_idx on missions(organization_id, status);

-- Minimal organisation-owned snapshots of external candidate evidence. These
-- are references/metadata, not a second candidate database; Vaultio remains
-- the source of truth for profiles, roles, applicants, assessments and evidence.
create table if not exists candidate_refs (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  mission_id uuid references missions(id) on delete cascade,
  provider text not null default 'vaultio',
  external_candidate_id text not null,
  external_role_id text,
  display_name text,
  evidence_snapshot jsonb not null default '{}'::jsonb,
  source_updated_at timestamptz,
  retrieved_at timestamptz not null default now(),
  unique (organization_id, mission_id, provider, external_candidate_id, external_role_id)
);
create index if not exists candidate_refs_mission_idx on candidate_refs(mission_id);

-- ---------------------------------------------------------------------------
-- Screening reports
-- ---------------------------------------------------------------------------

create table if not exists screening_reports (
  id uuid primary key default gen_random_uuid(),
  mission_id uuid not null unique references missions(id) on delete cascade,
  organization_id uuid not null references organizations(id) on delete cascade,
  external_role_id text not null,
  criteria jsonb not null default '{}'::jsonb,
  summary jsonb not null default '{}'::jsonb,
  methodology_version text not null,
  generated_at timestamptz not null default now()
);
create index if not exists screening_reports_org_idx on screening_reports(organization_id, generated_at desc);

create table if not exists screening_findings (
  id uuid primary key default gen_random_uuid(),
  report_id uuid not null references screening_reports(id) on delete cascade,
  organization_id uuid not null references organizations(id) on delete cascade,
  external_candidate_id text not null,
  candidate_name text,
  evidence_status text not null check (evidence_status in ('proven','partial','not_shown','not_assessed')),
  strengths jsonb not null default '[]'::jsonb,
  gaps jsonb not null default '[]'::jsonb,
  evidence_refs jsonb not null default '[]'::jsonb,
  skills jsonb not null default '[]'::jsonb,
  profile_summary jsonb not null default '{}'::jsonb,
  assessment_attempts jsonb not null default '[]'::jsonb,
  confidence numeric(4,3) check (confidence is null or (confidence >= 0 and confidence <= 1)),
  confidence_label text not null default '',
  human_review_required boolean not null default true,
  review_priority numeric(5,1) not null default 0,
  priority_explanation text not null default '',
  uncertainty_notes jsonb not null default '[]'::jsonb,
  untrusted_content_flags jsonb not null default '[]'::jsonb,
  suggested_next_step text,
  created_at timestamptz not null default now()
);
create index if not exists screening_findings_report_idx on screening_findings(report_id, review_priority desc);
create index if not exists screening_findings_org_idx on screening_findings(organization_id);

-- ---------------------------------------------------------------------------
-- Approvals: human decision + candidate-consent attestation required before any
-- external action. `idempotency_key` is sent to Vaultio on create and reused on
-- every retry. `execution_status` is only `succeeded` after an independent GET
-- verifies the created invitation.
-- ---------------------------------------------------------------------------

create table if not exists approvals (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  mission_id uuid not null references missions(id) on delete cascade,
  requested_from uuid not null references users(id),
  action_type text not null,
  action_payload jsonb not null,
  status text not null default 'pending' check (status in ('pending','approved','rejected','expired','executed')),
  execution_status text not null default 'not_started'
    check (execution_status in ('not_started','queued','started','retrying','succeeded','failed','blocked')),
  decided_by uuid references users(id),
  decided_at timestamptz,
  consent jsonb,
  result jsonb,
  last_error jsonb,
  idempotency_key text unique,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists approvals_org_status_idx on approvals(organization_id, status, created_at desc);
create index if not exists approvals_mission_idx on approvals(mission_id);

-- ---------------------------------------------------------------------------
-- Durable tool execution and append-only audit trail
-- ---------------------------------------------------------------------------

create table if not exists tool_executions (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  mission_id uuid references missions(id) on delete cascade,
  tool_name text not null,
  idempotency_key text not null unique,
  input_hash text not null,
  input jsonb not null default '{}'::jsonb,
  status text not null default 'started' check (status in ('started','succeeded','failed','retrying','blocked')),
  result jsonb,
  error jsonb,
  attempt_count integer not null default 0,
  actor_type text not null default 'agent',
  actor_id uuid,
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  updated_at timestamptz not null default now()
);
create index if not exists tool_executions_mission_idx on tool_executions(mission_id, started_at);
create index if not exists tool_executions_org_idx on tool_executions(organization_id);

create table if not exists action_ledger (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  mission_id uuid references missions(id) on delete set null,
  actor_type text not null check (actor_type in ('user','agent','system','integration')),
  actor_id uuid,
  action text not null,
  target_type text,
  target_id text,
  status text not null,
  explanation text,
  evidence jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists action_ledger_org_created_idx on action_ledger(organization_id, created_at desc);
create index if not exists action_ledger_mission_idx on action_ledger(mission_id, created_at desc);

-- ---------------------------------------------------------------------------
-- Durable outbox and webhook inbox
-- ---------------------------------------------------------------------------

create table if not exists outbox_events (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  aggregate_type text not null,
  aggregate_id text not null,
  event_type text not null,
  payload jsonb not null default '{}'::jsonb,
  status text not null default 'pending' check (status in ('pending','processing','published','failed')),
  attempts integer not null default 0,
  max_attempts integer not null default 5,
  available_at timestamptz not null default now(),
  locked_at timestamptz,
  last_error text,
  dedupe_key text unique,
  created_at timestamptz not null default now(),
  published_at timestamptz
);
create index if not exists outbox_pending_idx on outbox_events(status, available_at) where status = 'pending';

-- Inbox for future Vaultio webhook delivery (out of MVP scope). Events are
-- deduplicated on (provider, provider_event_id) after signature verification.
create table if not exists webhook_events (
  id uuid primary key default gen_random_uuid(),
  provider text not null,
  provider_event_id text not null,
  received_at timestamptz not null default now(),
  payload_hash text not null,
  unique (provider, provider_event_id)
);

create table if not exists incidents (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  mission_id uuid references missions(id) on delete set null,
  severity text not null check (severity in ('low','medium','high','critical')),
  category text not null,
  description text not null,
  recovery_plan text,
  status text not null default 'open' check (status in ('open','contained','resolved','waived')),
  created_at timestamptz not null default now(),
  resolved_at timestamptz
);
create index if not exists incidents_org_idx on incidents(organization_id, created_at desc);

-- ---------------------------------------------------------------------------
-- Row level security
-- ---------------------------------------------------------------------------

create or replace function xeera_current_user_id() returns uuid
language sql stable
as $$
  select coalesce(
    nullif(current_setting('request.jwt.claim.sub', true), ''),
    nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub'
  )::uuid;
$$;

create or replace function xeera_is_org_member(target_org uuid) returns boolean
language sql stable security definer
set search_path = public, pg_temp
as $$
  select exists (
    select 1
    from public.organization_members m
    where m.organization_id = target_org
      and m.user_id = public.xeera_current_user_id()
  );
$$;

alter table organizations enable row level security;
alter table users enable row level security;
alter table organization_members enable row level security;
alter table sessions enable row level security;
alter table integrations enable row level security;
alter table integration_secrets enable row level security;
alter table conversations enable row level security;
alter table messages enable row level security;
alter table missions enable row level security;
alter table candidate_refs enable row level security;
alter table screening_reports enable row level security;
alter table screening_findings enable row level security;
alter table approvals enable row level security;
alter table tool_executions enable row level security;
alter table action_ledger enable row level security;
alter table outbox_events enable row level security;
alter table webhook_events enable row level security;
alter table incidents enable row level security;

-- Read-only, tenant-scoped policies for members. Policies are idempotent across
-- re-runs. No client write policies are created anywhere.

drop policy if exists organizations_select_member on organizations;
create policy organizations_select_member on organizations
  for select using (xeera_is_org_member(id));

drop policy if exists users_select_self on users;
create policy users_select_self on users
  for select using (id = xeera_current_user_id());

drop policy if exists organization_members_select_member on organization_members;
create policy organization_members_select_member on organization_members
  for select using (user_id = xeera_current_user_id() or xeera_is_org_member(organization_id));

drop policy if exists integrations_select_member on integrations;
create policy integrations_select_member on integrations
  for select using (xeera_is_org_member(organization_id));

drop policy if exists conversations_select_own on conversations;
create policy conversations_select_own on conversations
  for select using (user_id = xeera_current_user_id() and xeera_is_org_member(organization_id));

drop policy if exists messages_select_own on messages;
create policy messages_select_own on messages
  for select using (
    exists (
      select 1 from conversations c
      where c.id = messages.conversation_id
        and c.user_id = xeera_current_user_id()
        and xeera_is_org_member(c.organization_id)
    )
  );

drop policy if exists missions_select_member on missions;
create policy missions_select_member on missions
  for select using (xeera_is_org_member(organization_id));

drop policy if exists candidate_refs_select_member on candidate_refs;
create policy candidate_refs_select_member on candidate_refs
  for select using (xeera_is_org_member(organization_id));

drop policy if exists screening_reports_select_member on screening_reports;
create policy screening_reports_select_member on screening_reports
  for select using (xeera_is_org_member(organization_id));

drop policy if exists screening_findings_select_member on screening_findings;
create policy screening_findings_select_member on screening_findings
  for select using (xeera_is_org_member(organization_id));

drop policy if exists approvals_select_member on approvals;
create policy approvals_select_member on approvals
  for select using (xeera_is_org_member(organization_id));

drop policy if exists tool_executions_select_member on tool_executions;
create policy tool_executions_select_member on tool_executions
  for select using (xeera_is_org_member(organization_id));

drop policy if exists action_ledger_select_member on action_ledger;
create policy action_ledger_select_member on action_ledger
  for select using (xeera_is_org_member(organization_id));

drop policy if exists incidents_select_member on incidents;
create policy incidents_select_member on incidents
  for select using (xeera_is_org_member(organization_id));

-- RLS enabled with no policies: server-only tables.
--   sessions, integration_secrets, outbox_events, webhook_events
-- Service-role/server connections bypass RLS; `anon`/`authenticated` clients
-- have no access path to these tables, so credentials, outbox payloads and the
-- webhook inbox cannot leak through PostgREST.

-- Least-privilege defaults for Supabase-style client roles. Guarded so the
-- migration can also be applied to a plain PostgreSQL database.
do $$
declare
  role_name text;
begin
  foreach role_name in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = role_name) then
      execute format(
        'revoke all on organizations, users, organization_members, sessions, integrations, integration_secrets, conversations, messages, missions, candidate_refs, screening_reports, screening_findings, approvals, tool_executions, action_ledger, outbox_events, webhook_events, incidents from %I',
        role_name
      );
      execute format(
        'grant select on organizations, users, organization_members, integrations, conversations, messages, missions, candidate_refs, screening_reports, screening_findings, approvals, tool_executions, action_ledger, incidents to %I',
        role_name
      );
      execute format('grant execute on function xeera_current_user_id() to %I', role_name);
      execute format('grant execute on function xeera_is_org_member(uuid) to %I', role_name);
    end if;
  end loop;
end
$$;
