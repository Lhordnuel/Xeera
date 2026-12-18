-- Xeera 0008: durable per-user memory.
--
-- Xeera keeps short, explicit notes a user has shared across conversations
-- (preferences, communication style, facts, opinions and goals) so it knows
-- each person rather than starting cold every chat. Notes are scoped to
-- (organization_id, user_id), deduplicated by `normalized`, bounded per user in
-- server code, and can be listed, added, deleted or cleared by the user.
-- Server-only table: RLS enabled, no client policies or grants.

create table if not exists public.user_memories (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  user_id uuid not null references public.users(id) on delete cascade,
  kind text not null check (kind in ('preference', 'fact', 'opinion', 'goal', 'style')),
  content text not null,
  normalized text not null,
  salience integer not null default 2,
  source text not null default 'chat' check (source in ('chat', 'user', 'intake')),
  source_conversation_id uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  seq bigserial,
  unique (organization_id, user_id, normalized)
);
create index if not exists user_memories_user_idx on public.user_memories(organization_id, user_id, updated_at desc);

alter table public.user_memories enable row level security;

do $$
declare
  role_name text;
begin
  foreach role_name in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = role_name) then
      execute format('revoke all on public.user_memories from %I', role_name);
    end if;
  end loop;
end
$$;
