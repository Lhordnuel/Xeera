import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

/**
 * Local durable store for Xeera. It mirrors the Xeera-owned tables in
 * migrations/0001_xeera_schema.sql (PostgreSQL + RLS for hosted deployments).
 * SQLite is used locally so the MVP runs without Docker or a hosted database.
 * Tenant scoping is enforced in every query through organization_id and
 * verified again at the route layer.
 */
export const SCHEMA_SQL = `
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS organizations (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  account_type TEXT NOT NULL DEFAULT 'company' CHECK (account_type IN ('company','talent')),
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  auth_subject TEXT NOT NULL UNIQUE,
  email TEXT NOT NULL UNIQUE,
  display_name TEXT,
  password_hash TEXT NOT NULL,
  timezone_offset_minutes INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS organization_members (
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('owner','admin','recruiter','talent','viewer')),
  created_at TEXT NOT NULL,
  PRIMARY KEY (organization_id, user_id)
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS integrations (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  account_type TEXT NOT NULL DEFAULT 'company' CHECK (account_type IN ('company','talent')),
  external_account_id TEXT,
  external_account_name TEXT,
  base_url TEXT,
  credential_ref TEXT NOT NULL,
  scopes TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','reauthorization_required','revoked','error')),
  key_fingerprint TEXT,
  last_verified_at TEXT,
  last_error TEXT,
  last_error_code TEXT,
  connected_by TEXT REFERENCES users(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (organization_id, provider)
);

CREATE TABLE IF NOT EXISTS integration_secrets (
  id TEXT PRIMARY KEY,
  integration_id TEXT NOT NULL UNIQUE REFERENCES integrations(id) ON DELETE CASCADE,
  ciphertext TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id),
  channel TEXT NOT NULL DEFAULT 'web' CHECK (channel IN ('web','whatsapp','api')),
  title TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS conversations_org_updated_idx ON conversations(organization_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('user','assistant','tool','system')),
  content TEXT NOT NULL,
  metadata TEXT NOT NULL DEFAULT '{}',
  dedupe_key TEXT UNIQUE,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_conversation_created_idx ON messages(conversation_id, created_at);

CREATE TABLE IF NOT EXISTS missions (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  requested_by TEXT NOT NULL REFERENCES users(id),
  conversation_id TEXT REFERENCES conversations(id) ON DELETE SET NULL,
  mission_type TEXT NOT NULL,
  objective TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued','running','awaiting_approval','completed','blocked','failed','cancelled')),
  external_role_id TEXT,
  role_title TEXT,
  input TEXT NOT NULL DEFAULT '{}',
  progress TEXT NOT NULL DEFAULT '{}',
  checkpoint TEXT NOT NULL DEFAULT '{}',
  result TEXT,
  error TEXT,
  idempotency_key TEXT,
  started_at TEXT,
  finished_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (organization_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS missions_org_created_idx ON missions(organization_id, created_at DESC);

CREATE TABLE IF NOT EXISTS candidate_refs (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  mission_id TEXT REFERENCES missions(id) ON DELETE CASCADE,
  provider TEXT NOT NULL DEFAULT 'vaultio',
  external_candidate_id TEXT NOT NULL,
  external_role_id TEXT,
  display_name TEXT,
  evidence_snapshot TEXT NOT NULL DEFAULT '{}',
  source_updated_at TEXT,
  retrieved_at TEXT NOT NULL,
  UNIQUE (organization_id, mission_id, provider, external_candidate_id, external_role_id)
);

CREATE TABLE IF NOT EXISTS screening_reports (
  id TEXT PRIMARY KEY,
  mission_id TEXT NOT NULL UNIQUE REFERENCES missions(id) ON DELETE CASCADE,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  external_role_id TEXT NOT NULL,
  criteria TEXT NOT NULL DEFAULT '{}',
  summary TEXT NOT NULL DEFAULT '{}',
  methodology_version TEXT NOT NULL,
  generated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS screening_reports_org_idx ON screening_reports(organization_id, generated_at DESC);

CREATE TABLE IF NOT EXISTS screening_findings (
  id TEXT PRIMARY KEY,
  report_id TEXT NOT NULL REFERENCES screening_reports(id) ON DELETE CASCADE,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  external_candidate_id TEXT NOT NULL,
  candidate_name TEXT,
  evidence_status TEXT NOT NULL CHECK (evidence_status IN ('proven','partial','not_shown','not_assessed')),
  strengths TEXT NOT NULL DEFAULT '[]',
  gaps TEXT NOT NULL DEFAULT '[]',
  evidence_refs TEXT NOT NULL DEFAULT '[]',
  skills TEXT NOT NULL DEFAULT '[]',
  profile_summary TEXT NOT NULL DEFAULT '{}',
  assessment_attempts TEXT NOT NULL DEFAULT '[]',
  confidence REAL,
  confidence_label TEXT NOT NULL DEFAULT '',
  human_review_required INTEGER NOT NULL DEFAULT 1,
  review_priority REAL NOT NULL DEFAULT 0,
  priority_explanation TEXT NOT NULL DEFAULT '',
  uncertainty_notes TEXT NOT NULL DEFAULT '[]',
  untrusted_content_flags TEXT NOT NULL DEFAULT '[]',
  suggested_next_step TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS screening_findings_report_idx ON screening_findings(report_id, review_priority DESC);

CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
  requested_from TEXT NOT NULL REFERENCES users(id),
  action_type TEXT NOT NULL,
  action_payload TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','expired','executed')),
  execution_status TEXT NOT NULL DEFAULT 'not_started' CHECK (execution_status IN ('not_started','queued','started','retrying','succeeded','failed','blocked')),
  decided_by TEXT REFERENCES users(id),
  decided_at TEXT,
  consent TEXT,
  result TEXT,
  last_error TEXT,
  idempotency_key TEXT UNIQUE,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS approvals_org_status_idx ON approvals(organization_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS tool_executions (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  mission_id TEXT REFERENCES missions(id) ON DELETE CASCADE,
  tool_name TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  input_hash TEXT NOT NULL,
  input TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'started' CHECK (status IN ('started','succeeded','failed','retrying','blocked')),
  result TEXT,
  error TEXT,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  actor_type TEXT NOT NULL DEFAULT 'agent',
  actor_id TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS tool_executions_mission_idx ON tool_executions(mission_id, started_at);

CREATE TABLE IF NOT EXISTS action_ledger (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  mission_id TEXT REFERENCES missions(id) ON DELETE SET NULL,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('user','agent','system','integration')),
  actor_id TEXT,
  action TEXT NOT NULL,
  target_type TEXT,
  target_id TEXT,
  status TEXT NOT NULL,
  explanation TEXT,
  evidence TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS action_ledger_org_created_idx ON action_ledger(organization_id, created_at DESC);

CREATE TABLE IF NOT EXISTS incidents (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  mission_id TEXT REFERENCES missions(id) ON DELETE SET NULL,
  severity TEXT NOT NULL CHECK (severity IN ('low','medium','high','critical')),
  category TEXT NOT NULL,
  description TEXT NOT NULL,
  recovery_plan TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','contained','resolved','waived')),
  created_at TEXT NOT NULL,
  resolved_at TEXT
);

CREATE TABLE IF NOT EXISTS outbox_events (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  aggregate_type TEXT NOT NULL,
  aggregate_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  payload TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','processing','published','failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 5,
  available_at TEXT NOT NULL,
  locked_at TEXT,
  last_error TEXT,
  dedupe_key TEXT UNIQUE,
  created_at TEXT NOT NULL,
  published_at TEXT
);
CREATE INDEX IF NOT EXISTS outbox_pending_idx ON outbox_events(status, available_at);

CREATE TABLE IF NOT EXISTS webhook_events (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  provider_event_id TEXT NOT NULL,
  received_at TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  UNIQUE (provider, provider_event_id)
);

-- Pending OAuth (PKCE) handshakes for "Connect Vaultio". The verifier is
-- encrypted with the server master key and the state is stored hashed.
CREATE TABLE IF NOT EXISTS integration_oauth_states (
  state_hash TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  account_type TEXT NOT NULL CHECK (account_type IN ('company','talent')),
  verifier_ciphertext TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  scopes TEXT NOT NULL DEFAULT '[]',
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- Talent workspace: conversational intake, verified report snapshots, job
-- sourcing, cited company research, pitch drafts, schedules and activity.
CREATE TABLE IF NOT EXISTS talent_profiles (
  organization_id TEXT PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id),
  step TEXT NOT NULL DEFAULT 'intake',
  intake TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS talent_reports (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  provider TEXT NOT NULL DEFAULT 'vaultio',
  report TEXT NOT NULL,
  generated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS talent_reports_org_idx ON talent_reports(organization_id, generated_at DESC);

CREATE TABLE IF NOT EXISTS job_sourcing_runs (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  meta TEXT NOT NULL DEFAULT '{}',
  notes TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS job_sourcing_runs_org_idx ON job_sourcing_runs(organization_id, created_at DESC);

CREATE TABLE IF NOT EXISTS sourced_jobs (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES job_sourcing_runs(id) ON DELETE CASCADE,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  position INTEGER NOT NULL DEFAULT 0,
  job TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS sourced_jobs_org_idx ON sourced_jobs(organization_id, created_at DESC);

CREATE TABLE IF NOT EXISTS research_reports (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  sourced_job_id TEXT,
  company TEXT,
  role_title TEXT NOT NULL,
  report TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS research_reports_org_idx ON research_reports(organization_id, created_at DESC);

CREATE TABLE IF NOT EXISTS pitch_drafts (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  research_report_id TEXT,
  sourced_job_id TEXT,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','approved','changes_requested')),
  draft TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS pitch_drafts_org_idx ON pitch_drafts(organization_id, created_at DESC);

CREATE TABLE IF NOT EXISTS schedules (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  prompt TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('job_scan','evidence_check','reminder','morning_brief')),
  cadence TEXT NOT NULL CHECK (cadence IN ('daily','weekly','monthly','once')),
  time_of_day TEXT NOT NULL DEFAULT '09:00',
  day_of_week INTEGER,
  day_of_month INTEGER,
  timezone_offset_minutes INTEGER NOT NULL DEFAULT 0,
  next_run_at TEXT NOT NULL,
  last_run_at TEXT,
  last_status TEXT,
  last_result TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS schedules_due_idx ON schedules(status, next_run_at);

CREATE TABLE IF NOT EXISTS activity_events (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id TEXT,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  detail TEXT,
  status TEXT NOT NULL DEFAULT 'info' CHECK (status IN ('ok','info','warning','error')),
  refs TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS activity_events_org_idx ON activity_events(organization_id, created_at DESC);

CREATE TABLE IF NOT EXISTS password_reset_tokens (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS password_reset_tokens_user_idx ON password_reset_tokens(user_id);

CREATE TABLE IF NOT EXISTS discovery_sessions (
  id TEXT PRIMARY KEY,
  device_hash TEXT NOT NULL UNIQUE,
  ip_hash TEXT NOT NULL,
  intent TEXT NOT NULL DEFAULT '{}',
  converted_user_id TEXT,
  converted_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS discovery_sessions_ip_idx ON discovery_sessions(ip_hash);

CREATE TABLE IF NOT EXISTS discovery_messages (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES discovery_sessions(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('user','assistant')),
  content TEXT NOT NULL,
  metadata TEXT NOT NULL DEFAULT '{}',
  ip_hash TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS discovery_messages_session_created_idx ON discovery_messages(session_id, created_at);
CREATE INDEX IF NOT EXISTS discovery_messages_created_idx ON discovery_messages(created_at);

CREATE TABLE IF NOT EXISTS discovery_oauth_states (
  state_hash TEXT PRIMARY KEY,
  discovery_session_id TEXT NOT NULL REFERENCES discovery_sessions(id) ON DELETE CASCADE,
  verifier_ciphertext TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  scopes TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- "Continue with Vaultio" from the sign-in screen: provisions/links the account
-- and starts a session without creating or importing a discovery conversation.
CREATE TABLE IF NOT EXISTS signin_oauth_states (
  state_hash TEXT PRIMARY KEY,
  verifier_ciphertext TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  scopes TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS invitation_deliveries (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  mission_id TEXT NOT NULL,
  approval_id TEXT NOT NULL,
  role_id TEXT NOT NULL,
  role_title TEXT,
  candidate_id TEXT NOT NULL,
  candidate_name TEXT,
  invitation_id TEXT,
  invite_url TEXT,
  delivery_status TEXT NOT NULL DEFAULT 'sent' CHECK (delivery_status IN ('sent','failed')),
  recipient_masked TEXT,
  message_id TEXT,
  sent_at TEXT,
  follow_up_count INTEGER NOT NULL DEFAULT 0,
  last_follow_up_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (organization_id, role_id, candidate_id)
);
CREATE INDEX IF NOT EXISTS invitation_deliveries_org_mission_idx ON invitation_deliveries(organization_id, mission_id);

-- Durable notes Xeera remembers about each user across conversations
-- (preferences, style, facts, opinions and goals). Scoped per user + workspace
-- and editable/deletable by that user.
CREATE TABLE IF NOT EXISTS user_memories (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('preference','fact','opinion','goal','style')),
  content TEXT NOT NULL,
  normalized TEXT NOT NULL,
  salience INTEGER NOT NULL DEFAULT 2,
  source TEXT NOT NULL DEFAULT 'chat' CHECK (source IN ('chat','user','intake')),
  source_conversation_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (organization_id, user_id, normalized)
);
CREATE INDEX IF NOT EXISTS user_memories_user_idx ON user_memories(organization_id, user_id, updated_at DESC);

-- Shared public job opportunity pool. Contains ONLY public listing data —
-- no tenant, user, evidence, pitch or conversation fields — so a job found in
-- one talent's search can be matched to another talent without moving private
-- data between workspaces.
CREATE TABLE IF NOT EXISTS opportunity_pool (
  id TEXT PRIMARY KEY,
  fingerprint TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  company TEXT,
  location TEXT,
  url TEXT,
  snippet TEXT,
  description TEXT,
  salary TEXT,
  job_type TEXT,
  required_skills TEXT NOT NULL DEFAULT '[]',
  source_label TEXT NOT NULL,
  board TEXT,
  source_kind TEXT NOT NULL,
  confidence TEXT NOT NULL,
  posted_at TEXT,
  retrieved_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- Per-talent inbox of matched public opportunities. match_reasons are computed
-- from the recipient's own brief/evidence only.
CREATE TABLE IF NOT EXISTS talent_opportunities (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  opportunity_id TEXT NOT NULL REFERENCES opportunity_pool(id) ON DELETE CASCADE,
  match_score INTEGER NOT NULL DEFAULT 0,
  match_reasons TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new','saved','dismissed','researched')),
  shared_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (organization_id, opportunity_id)
);
CREATE INDEX IF NOT EXISTS talent_opportunities_org_idx ON talent_opportunities(organization_id, status, match_score DESC, created_at DESC);

-- Weekly focus: Xeera proposes 3 companies each week; the talent confirms them.
CREATE TABLE IF NOT EXISTS talent_weekly_focus (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  week_start TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed','confirmed')),
  confirmed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (organization_id, week_start)
);

CREATE TABLE IF NOT EXISTS talent_focus_companies (
  id TEXT PRIMARY KEY,
  focus_id TEXT NOT NULL REFERENCES talent_weekly_focus(id) ON DELETE CASCADE,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed','confirmed','replaced')),
  sourced_job_id TEXT,
  research_report_id TEXT,
  opportunity_id TEXT,
  company TEXT,
  role_title TEXT NOT NULL,
  location TEXT,
  job_url TEXT,
  solution_plan TEXT,
  pitch_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (focus_id, position)
);
CREATE INDEX IF NOT EXISTS talent_focus_companies_focus_idx ON talent_focus_companies(focus_id, position);

-- Daily in-app + emailed morning brief, one per user per local day.
CREATE TABLE IF NOT EXISTS morning_briefs (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  account_type TEXT NOT NULL CHECK (account_type IN ('company','talent')),
  brief_date TEXT NOT NULL,
  timezone_offset_minutes INTEGER NOT NULL DEFAULT 0,
  content TEXT NOT NULL,
  data TEXT NOT NULL DEFAULT '{}',
  conversation_id TEXT,
  message_id TEXT,
  email_to TEXT,
  email_status TEXT NOT NULL DEFAULT 'not_configured' CHECK (email_status IN ('sent','failed','skipped','not_configured')),
  email_reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (organization_id, user_id, brief_date)
);
CREATE INDEX IF NOT EXISTS morning_briefs_user_idx ON morning_briefs(organization_id, user_id, created_at DESC);
`;

export interface RunResult {
  changes: number;
  lastInsertRowid: number;
}

export type DbParam = string | number | null | boolean | undefined;

/**
 * Async database contract. Two drivers implement it:
 * - `SqliteXeeraDb` (node:sqlite) for local development and the in-memory test harness;
 * - `PostgresDb` (src/server/pgDb.ts, `pg`) for the hosted Supabase Postgres database.
 */
export interface XeeraDb {
  readonly dialect: "sqlite" | "postgres";
  run(sql: string, ...params: DbParam[]): Promise<RunResult>;
  get<T = Record<string, unknown>>(sql: string, ...params: DbParam[]): Promise<T | undefined>;
  all<T = Record<string, unknown>>(sql: string, ...params: DbParam[]): Promise<T[]>;
  /** Run a function inside a transaction. Nested calls are flattened. */
  transaction<T>(fn: () => T | Promise<T>): Promise<T>;
  close(): Promise<void> | void;
}

function sqliteParam(value: DbParam): string | number | null {
  if (value === undefined || value === null) return null;
  if (typeof value === "boolean") return value ? 1 : 0;
  return value;
}

export class SqliteXeeraDb implements XeeraDb {
  readonly dialect = "sqlite" as const;
  readonly sqlite: DatabaseSync;
  readonly filePath: string;
  private txDepth = 0;

  constructor(filePath: string) {
    this.filePath = filePath;
    if (filePath !== ":memory:") {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
    }
    this.sqlite = new DatabaseSync(filePath);
    if (filePath !== ":memory:") this.sqlite.exec("PRAGMA journal_mode = WAL;");
    this.sqlite.exec("PRAGMA busy_timeout = 5000;");
    this.sqlite.exec(SCHEMA_SQL);
    // Lightweight additive migration for local databases created before
    // account types existed. CREATE TABLE IF NOT EXISTS does not add columns.
    this.ensureColumn("organizations", "account_type", "TEXT NOT NULL DEFAULT 'company'");
    this.ensureColumn("integrations", "account_type", "TEXT NOT NULL DEFAULT 'company'");
    this.ensureColumn("users", "timezone_offset_minutes", "INTEGER NOT NULL DEFAULT 0");
    // Local databases created before morning briefs have a CHECK constraint on
    // schedules.kind that rejects 'morning_brief'. Rebuild the table once.
    const scheduleSql = (this.sqlite.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'schedules'").get() as { sql?: string } | undefined)?.sql ?? "";
    if (scheduleSql && !scheduleSql.includes("morning_brief")) {
      this.sqlite.exec(`
        PRAGMA foreign_keys = OFF;
        BEGIN;
        ALTER TABLE schedules RENAME TO schedules_legacy;
        CREATE TABLE schedules (
          id TEXT PRIMARY KEY,
          organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          title TEXT NOT NULL,
          prompt TEXT NOT NULL,
          kind TEXT NOT NULL CHECK (kind IN ('job_scan','evidence_check','reminder','morning_brief')),
          cadence TEXT NOT NULL CHECK (cadence IN ('daily','weekly','monthly','once')),
          time_of_day TEXT NOT NULL DEFAULT '09:00',
          day_of_week INTEGER,
          day_of_month INTEGER,
          timezone_offset_minutes INTEGER NOT NULL DEFAULT 0,
          next_run_at TEXT NOT NULL,
          last_run_at TEXT,
          last_status TEXT,
          last_result TEXT,
          status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused')),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        INSERT INTO schedules (id, organization_id, user_id, title, prompt, kind, cadence, time_of_day, day_of_week, day_of_month,
          timezone_offset_minutes, next_run_at, last_run_at, last_status, last_result, status, created_at, updated_at)
          SELECT id, organization_id, user_id, title, prompt, kind, cadence, time_of_day, day_of_week, day_of_month,
            timezone_offset_minutes, next_run_at, last_run_at, last_status, last_result, status, created_at, updated_at FROM schedules_legacy;
        DROP TABLE schedules_legacy;
        CREATE INDEX IF NOT EXISTS schedules_due_idx ON schedules(status, next_run_at);
        COMMIT;
        PRAGMA foreign_keys = ON;
      `);
    }
  }

  private ensureColumn(table: string, column: string, ddl: string): void {
    const columns = this.sqlite.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!columns.some((item) => item.name === column)) {
      this.sqlite.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
    }
  }

  async run(sql: string, ...params: DbParam[]): Promise<RunResult> {
    const result = this.sqlite.prepare(sql).run(...params.map(sqliteParam));
    return { changes: Number(result.changes), lastInsertRowid: Number(result.lastInsertRowid) };
  }

  async get<T = Record<string, unknown>>(sql: string, ...params: DbParam[]): Promise<T | undefined> {
    return this.sqlite.prepare(sql).get(...params.map(sqliteParam)) as T | undefined;
  }

  async all<T = Record<string, unknown>>(sql: string, ...params: DbParam[]): Promise<T[]> {
    return this.sqlite.prepare(sql).all(...params.map(sqliteParam)) as T[];
  }

  /** Run a function inside a write transaction. Nested calls are flattened. */
  async transaction<T>(fn: () => T | Promise<T>): Promise<T> {
    if (this.txDepth > 0) return await fn();
    this.sqlite.exec("BEGIN IMMEDIATE");
    this.txDepth += 1;
    try {
      const result = await fn();
      this.sqlite.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        this.sqlite.exec("ROLLBACK");
      } catch {
        // ignore rollback failures
      }
      throw error;
    } finally {
      this.txDepth -= 1;
    }
  }

  close(): void {
    this.sqlite.close();
  }
}

export function parseJson<T>(value: unknown, fallback: T): T {
  if (value === null || value === undefined) return fallback;
  // Postgres jsonb columns arrive already parsed; SQLite stores JSON as text.
  if (typeof value !== "string") return value as T;
  if (value.length === 0) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}
