-- Xeera 0004: password reset tokens (hashed, one-time, short-lived).
create table if not exists public.password_reset_tokens (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users(id) on delete cascade,
  token_hash text not null unique,
  expires_at timestamptz not null,
  used_at timestamptz,
  created_at timestamptz not null default now(),
  seq bigserial
);
create index if not exists password_reset_tokens_user_idx on public.password_reset_tokens(user_id);

alter table public.password_reset_tokens enable row level security;
-- No policies and no client grants: server-only table (tokens are never exposed).
do $$
declare
  role_name text;
begin
  foreach role_name in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = role_name) then
      execute format('revoke all on public.password_reset_tokens from %I', role_name);
    end if;
  end loop;
end
$$;
