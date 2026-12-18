-- Xeera 0007: "Continue with Vaultio" sign-in OAuth states.
--
-- The sign-in screen starts a Vaultio OAuth handshake so returning users can
-- sign in (or create their Xeera workspace) without a separate Xeera password.
-- Unlike discovery onboarding, these states are not tied to an anonymous
-- conversation and do not import one. Server-only table.

create table if not exists public.signin_oauth_states (
  state_hash text primary key,
  verifier_ciphertext text not null,
  redirect_uri text not null,
  scopes jsonb not null default '[]'::jsonb,
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  seq bigserial
);

alter table public.signin_oauth_states enable row level security;

do $$
declare
  role_name text;
begin
  foreach role_name in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = role_name) then
      execute format('revoke all on public.signin_oauth_states from %I', role_name);
    end if;
  end loop;
end
$$;
