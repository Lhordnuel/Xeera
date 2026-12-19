import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Hono } from "hono";
import type { XeeraConfig } from "../../src/server/config";
import { createApp } from "../../src/server/app";
import { createServices, type AppServices } from "../../src/server/context";
import { startFakeVaultio, type FakeVaultio } from "./fakeVaultio";
import pg from "pg";

/** When set, the whole suite runs against this Postgres database instead of in-memory SQLite. */
const TEST_DATABASE_URL = process.env.XEERA_TEST_DATABASE_URL ?? null;
const XEERA_TABLES = [
  "activity_events", "action_ledger", "tool_executions", "outbox_events", "approvals", "screening_findings",
  "screening_reports", "candidate_refs", "missions", "messages", "conversations", "schedules", "pitch_drafts",
  "research_reports", "sourced_jobs", "job_sourcing_runs", "talent_reports", "talent_profiles",
  "integration_oauth_states", "integration_secrets", "integrations", "sessions", "organization_members", "users",
  "organizations", "webhook_events", "incidents", "password_reset_tokens",
  "discovery_oauth_states", "discovery_messages", "discovery_sessions", "signin_oauth_states", "invitation_deliveries",
  "user_memories", "morning_briefs", "talent_focus_companies", "talent_weekly_focus", "talent_opportunities", "opportunity_pool",
];

async function resetPostgres(connectionString: string): Promise<void> {
  const client = new pg.Client({ connectionString, ssl: /localhost|127\.0\.0\.1/.test(connectionString) ? undefined : { rejectUnauthorized: false } });
  await client.connect();
  try {
    await client.query(`TRUNCATE TABLE ${XEERA_TABLES.map((t) => `public.${t}`).join(", ")} RESTART IDENTITY CASCADE`);
  } finally {
    await client.end();
  }
}

export const ACME_ORG_ID = "a1b2c3d4-0001-4000-8000-000000000001";
export const BETA_ORG_ID = "a1b2c3d4-0002-4000-8000-000000000002";
export const TALENT_ORG_ID = "a1b2c3d4-0003-4000-8000-000000000003";
export const ACME_OWNER_ID = "b1b2c3d4-0001-4000-8000-000000000001";
export const ACME_RECRUITER_ID = "b1b2c3d4-0002-4000-8000-000000000002";
export const BETA_OWNER_ID = "b1b2c3d4-0003-4000-8000-000000000003";
export const BETA_RECRUITER_ID = "b1b2c3d4-0004-4000-8000-000000000004";
export const MAYA_ID = "b1b2c3d4-0005-4000-8000-000000000005";
export const TEST_PASSWORD = "xeera-test-password";

export interface TestEnv {
  services: AppServices;
  app: Hono<any>;
  fake: FakeVaultio;
  dataDir: string;
  login(email: string, password?: string, organizationId?: string): Promise<string>;
  request(path: string, init?: RequestInit & { cookie?: string | null }): Promise<Response>;
  json<T = any>(path: string, init?: Omit<RequestInit, "body"> & { cookie?: string | null; body?: unknown }): Promise<{ status: number; body: T; response: Response }>;
  cleanup(): Promise<void>;
}

export type TestConfigOverrides = Partial<Omit<XeeraConfig, "model" | "screening" | "worker" | "search" | "discovery" | "invitations" | "enrichment">> & {
  model?: Partial<XeeraConfig["model"]>;
  screening?: Partial<XeeraConfig["screening"]>;
  worker?: Partial<XeeraConfig["worker"]>;
  search?: Partial<XeeraConfig["search"]>;
  discovery?: Partial<XeeraConfig["discovery"]>;
  invitations?: Partial<XeeraConfig["invitations"]>;
  enrichment?: Partial<XeeraConfig["enrichment"]>;
};

export async function createTestEnv(options: {
  fake?: Parameters<typeof startFakeVaultio>[0];
  config?: TestConfigOverrides;
  apiKey?: string | null;
} = {}): Promise<TestEnv> {
  const fake = await startFakeVaultio(options.fake ?? {});
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "xeera-test-"));
  const defaults: XeeraConfig = {
    port: 8787,
    nodeEnv: "test",
    dataDir,
    dbPath: ":memory:",
    databaseUrl: null,
    databaseSsl: true,
    databaseSingleConnection: false,
    email: { resendApiKey: null, from: "Xeera <test@xeera.dev>", exposeResetLink: true },
    cookieSecure: false,
    masterKey: "xeera-test-master-key-not-for-production",
    publicUrl: "http://localhost:8787",
    vaultioApiBaseUrl: fake.baseUrl,
    vaultioAppBaseUrl: "https://vaultio.tech",
    vaultioOAuthAuthorizeUrl: fake.authorizeUrl,
    oauthRedirectUri: "http://localhost:8787/api/integrations/vaultio/oauth/callback",
    search: {
      provider: "none",
      apiKey: null,
      baseUrl: null,
      timeoutMs: 5000,
      maxResults: 6,
      allowPrivateHosts: true,
      maxPageChars: 12000,
    },
    schedulePollMs: 30_000,
    seedPassword: TEST_PASSWORD,
    seedAccounts: true,
    model: { provider: "deterministic", apiKey: null, baseUrl: null, name: null, timeoutMs: 2000 },
    screening: { maxApplicants: 100, batchSize: 8, maxPages: 40 },
    discovery: { messageLimit: 25, windowHours: 24, maxMessageChars: 2000 },
    invitations: { followUpMaxPerCandidate: 2, followUpCooldownHours: 20 },
    enrichment: {
      timeoutMs: 3000,
      maxContacts: 5,
      firecrawl: { apiKey: null, baseUrl: "https://api.firecrawl.dev" },
      hunter: { apiKey: null, baseUrl: "https://api.hunter.io/v2" },
      monid: { apiKey: null, baseUrl: "https://api.monid.ai" },
      sprouts: { apiKey: null, baseUrl: "https://api.sproutsdata.ai" },
    },
    worker: { enabled: false, pollMs: 25, maxAttempts: 5, baseBackoffMs: 10 },
    sessionTtlDays: 7,
  };
  const overrides = options.config ?? {};
  const config: XeeraConfig = {
    ...defaults,
    ...overrides,
    model: { ...defaults.model, ...(overrides.model ?? {}) },
    screening: { ...defaults.screening, ...(overrides.screening ?? {}) },
    discovery: { ...defaults.discovery, ...(overrides.discovery ?? {}) },
    invitations: { ...defaults.invitations, ...(overrides.invitations ?? {}) },
    enrichment: { ...defaults.enrichment, ...(overrides.enrichment ?? {}) },
    worker: { ...defaults.worker, ...(overrides.worker ?? {}) },
    search: { ...defaults.search, ...(overrides.search ?? {}) },
  };
  if (TEST_DATABASE_URL) await resetPostgres(TEST_DATABASE_URL);
  const services = await createServices({ config: { ...config, ...(TEST_DATABASE_URL ? { databaseUrl: TEST_DATABASE_URL } : {}) }, seed: true, startWorker: false });
  const app = createApp(services);

  async function login(email: string, password = TEST_PASSWORD, organizationId?: string): Promise<string> {
    const response = await app.request("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password, ...(organizationId ? { organization_id: organizationId } : {}) }),
    });
    if (!response.ok) throw new Error(`login failed: ${response.status} ${await response.text()}`);
    const setCookie = response.headers.get("set-cookie") ?? "";
    const match = setCookie.match(/xeera_session=[^;]+/);
    if (!match) throw new Error("login response did not set a session cookie");
    return match[0];
  }

  function buildHeaders(init?: Omit<RequestInit, "body"> & { cookie?: string | null; body?: unknown }): HeadersInit {
    const headers: Record<string, string> = { ...((init?.headers as Record<string, string> | undefined) ?? {}) };
    if (init?.cookie) headers.Cookie = init.cookie;
    if (init && "body" in init && typeof init.body === "string") headers["Content-Type"] = "application/json";
    return headers;
  }

  async function request(pathname: string, init: RequestInit & { cookie?: string | null } = {}): Promise<Response> {
    const { cookie, ...rest } = init;
    return app.request(pathname, { ...rest, headers: buildHeaders({ ...rest, cookie }) });
  }

  async function json<T = any>(
    pathname: string,
    init: Omit<RequestInit, "body"> & { cookie?: string | null; body?: unknown } = {},
  ): Promise<{ status: number; body: T; response: Response }> {
    const { body, cookie, ...rest } = init;
    const response = await request(pathname, {
      ...rest,
      cookie,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    let parsed: any = null;
    try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
    return { status: response.status, body: parsed as T, response };
  }

  async function cleanup(): Promise<void> {
    try { await services.dispose(); } catch { /* ignore */ }
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
    try { await fake.close(); } catch { /* ignore */ }
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  return { services, app: app as Hono<any>, fake, dataDir, login, request, json, cleanup };
}

export async function connectVaultio(env: TestEnv, organizationId = ACME_ORG_ID, userId = ACME_OWNER_ID, apiKey = "vltio_live_" + "ab".repeat(24)): Promise<void> {
  await env.services.integrations.connect(organizationId, userId, { api_key: apiKey, base_url: env.fake.baseUrl });
}

export async function connectTalentVaultio(env: TestEnv, organizationId = TALENT_ORG_ID, userId = MAYA_ID, apiKey = "vltio_live_" + "cd".repeat(24)): Promise<void> {
  await env.services.integrations.connect(organizationId, userId, { api_key: apiKey, base_url: env.fake.baseUrl });
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Force all pending outbox events due, then process one batch. */
export async function tickDue(env: TestEnv, limit = 20): Promise<number> {
  await env.services.db.run(
    `UPDATE outbox_events SET available_at = ? WHERE status = 'pending'`,
    new Date(0).toISOString(),
  );
  return env.services.worker.tick(limit);
}

/** Run the worker until no pending event remains (bounded). */
export async function drainWorker(env: TestEnv, maxRounds = 20): Promise<void> {
  for (let round = 0; round < maxRounds; round++) {
    const processed = await tickDue(env);
    if (processed === 0) return;
  }
  throw new Error("worker did not drain within the round bound");
}

export function cookieHeader(cookie: string): { Cookie: string } {
  return { Cookie: cookie };
}
