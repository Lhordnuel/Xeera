-- Xeera 0005: anonymous discovery chat (pre-account onboarding).
--
-- Visitors talk to Xeera before they have an account. Sessions are keyed by a
-- hashed device cookie and a hashed IP; the rolling message limit is enforced
-- from discovery_messages. OAuth states bind a Vaultio consent handshake to the
-- anonymous session so the callback can provision the Xeera account and import
-- the conversation. All three tables are server-only.

create table if not exists public.discovery_sessions (
  id uuid primary key default gen_random_uuid(),
  device_hash text not null unique,
  ip_hash text not null,
  intent jsonb not null default '{}'::jsonb,
  converted_user_id uuid references public.users(id) on delete set null,
  converted_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  seq bigserial
);
create index if not exists discovery_sessions_ip_idx on public.discovery_sessions(ip_hash);

create table if not exists public.discovery_messages (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references public.discovery_sessions(id) on delete cascade,
  role text not null check (role in ('user', 'assistant')),
  content text not null,
  metadata jsonb not null default '{}'::jsonb,
  ip_hash text not null default '',
  created_at timestamptz not null default now(),
  seq bigserial
);
create index if not exists discovery_messages_session_created_idx on public.discovery_messages(session_id, created_at);
create index if not exists discovery_messages_created_idx on public.discovery_messages(created_at);

create table if not exists public.discovery_oauth_states (
  state_hash text primary key,
  discovery_session_id uuid not null references public.discovery_sessions(id) on delete cascade,
  verifier_ciphertext text not null,
  redirect_uri text not null,
  scopes jsonb not null default '[]'::jsonb,
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  seq bigserial
);

alter table public.discovery_sessions enable row level security;
alter table public.discovery_messages enable row level security;
alter table public.discovery_oauth_states enable row level security;

do $$
declare
  role_name text;
begin
  foreach role_name in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = role_name) then
      execute format('revoke all on public.discovery_sessions, public.discovery_messages, public.discovery_oauth_states from %I', role_name);
    end if;
  end loop;
end
$$;
