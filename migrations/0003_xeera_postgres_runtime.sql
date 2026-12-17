-- Xeera 0003: Postgres runtime tiebreaker column.
--
-- SQLite tables have an implicit `rowid` used for stable ordering of rows with
-- equal timestamps. Postgres has no such column, so each Xeera table gets a
-- monotonic `seq bigserial`. The Postgres driver (src/server/pgDb.ts) rewrites
-- `rowid` to `seq`, keeping the service SQL portable across both drivers.

do $$
declare
  t text;
begin
  foreach t in array array[
    'organizations', 'users', 'organization_members', 'sessions', 'integrations', 'integration_secrets',
    'integration_oauth_states', 'conversations', 'messages', 'missions', 'candidate_refs',
    'screening_reports', 'screening_findings', 'approvals', 'tool_executions', 'action_ledger',
    'outbox_events', 'webhook_events', 'incidents', 'talent_profiles', 'talent_reports',
    'job_sourcing_runs', 'sourced_jobs', 'research_reports', 'pitch_drafts', 'schedules',
    'activity_events'
  ] loop
    execute format('alter table public.%I add column if not exists seq bigserial', t);
  end loop;
end
$$;
