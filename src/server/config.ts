import fs from "node:fs";
import path from "node:path";

export interface XeeraConfig {
  port: number;
  nodeEnv: string;
  dataDir: string;
  dbPath: string;
  /** Postgres connection string (e.g. Supabase). When set, Postgres is used instead of SQLite. */
  databaseUrl: string | null;
  cookieSecure: boolean;
  masterKey: string | null;
  publicUrl: string;
  vaultioApiBaseUrl: string;
  vaultioAppBaseUrl: string;
  vaultioOAuthAuthorizeUrl: string;
  oauthRedirectUri: string;
  search: {
    provider: string;
    apiKey: string | null;
    baseUrl: string | null;
    timeoutMs: number;
    maxResults: number;
    /** Tests may point the fetcher at a local server; never true in production defaults. */
    allowPrivateHosts: boolean;
    maxPageChars: number;
  };
  schedulePollMs: number;
  model: {
    provider: string;
    apiKey: string | null;
    baseUrl: string | null;
    name: string | null;
    timeoutMs: number;
  };
  seedPassword: string;
  seedAccounts: boolean;
  screening: {
    maxApplicants: number;
    batchSize: number;
    maxPages: number;
  };
  worker: {
    enabled: boolean;
    pollMs: number;
    maxAttempts: number;
    baseBackoffMs: number;
  };
  sessionTtlDays: number;
}

/** Minimal .env loader so the API has no dotenv dependency. Existing env wins. */
export function loadDotEnv(file = path.resolve(process.cwd(), ".env")): void {
  if (!fs.existsSync(file)) return;
  const text = fs.readFileSync(file, "utf8");
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const index = line.indexOf("=");
    if (index <= 0) continue;
    const key = line.slice(0, index).trim();
    let value = line.slice(index + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

function intFromEnv(name: string, fallback: number, min = 1, max = 100_000): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(parsed)));
}

function detectSearchProvider(env: NodeJS.ProcessEnv): { provider: string; apiKey: string | null; baseUrl: string | null } {
  const explicit = (env.XEERA_SEARCH_PROVIDER ?? "").trim().toLowerCase();
  const provider = explicit || (env.TAVILY_API_KEY ? "tavily" : env.BRAVE_API_KEY ? "brave" : env.SERPER_API_KEY ? "serper" : "none");
  const apiKey = provider === "tavily"
    ? env.XEERA_SEARCH_API_KEY ?? env.TAVILY_API_KEY ?? null
    : provider === "brave"
      ? env.XEERA_SEARCH_API_KEY ?? env.BRAVE_API_KEY ?? null
      : provider === "serper"
        ? env.XEERA_SEARCH_API_KEY ?? env.SERPER_API_KEY ?? null
        : env.XEERA_SEARCH_API_KEY ?? null;
  const defaultBase = provider === "tavily"
    ? "https://api.tavily.com"
    : provider === "brave"
      ? "https://api.search.brave.com"
      : provider === "serper"
        ? "https://google.serper.dev"
        : null;
  return { provider, apiKey, baseUrl: env.XEERA_SEARCH_BASE_URL ?? defaultBase };
}

export function loadConfig(overrides: Partial<XeeraConfig> = {}): XeeraConfig {
  loadDotEnv();
  const nodeEnv = overrides.nodeEnv ?? process.env.NODE_ENV ?? "development";
  const dataDir = overrides.dataDir ?? path.resolve(process.cwd(), process.env.XEERA_DATA_DIR ?? "data");
  const port = overrides.port ?? intFromEnv("PORT", 8787, 1, 65535);
  const publicUrl = (overrides.publicUrl ?? process.env.XEERA_PUBLIC_URL ?? `http://localhost:${port}`).replace(/\/+$/, "");
  const vaultioAppBaseUrl = (overrides.vaultioAppBaseUrl ?? process.env.VAULTIO_APP_BASE_URL ?? "https://vaultio.tech").replace(/\/+$/, "");
  const base: XeeraConfig = {
    port,
    nodeEnv,
    dataDir,
    dbPath: overrides.dbPath ?? process.env.XEERA_DB_PATH ?? path.join(dataDir, "xeera.db"),
    databaseUrl: overrides.databaseUrl ?? process.env.DATABASE_URL ?? process.env.SUPABASE_DB_URL ?? null,
    cookieSecure: overrides.cookieSecure ?? nodeEnv === "production",
    masterKey: overrides.masterKey ?? process.env.XEERA_MASTER_KEY ?? null,
    publicUrl,
    vaultioApiBaseUrl: overrides.vaultioApiBaseUrl ??
      (process.env.VAULTIO_API_BASE_URL ?? "https://qnlvdeozmdoarhmkudwa.supabase.co/functions/v1/vaultio-api/api/v1"),
    vaultioAppBaseUrl,
    vaultioOAuthAuthorizeUrl: overrides.vaultioOAuthAuthorizeUrl ??
      (process.env.VAULTIO_OAUTH_AUTHORIZE_URL ?? `${vaultioAppBaseUrl}/connect/xeera`),
    oauthRedirectUri: overrides.oauthRedirectUri ??
      (process.env.XEERA_OAUTH_REDIRECT_URI ?? `${publicUrl}/api/integrations/vaultio/oauth/callback`),
    search: overrides.search ?? {
      ...detectSearchProvider(process.env),
      timeoutMs: intFromEnv("XEERA_SEARCH_TIMEOUT_MS", 12_000, 1000, 60_000),
      maxResults: intFromEnv("XEERA_SEARCH_MAX_RESULTS", 6, 1, 10),
      allowPrivateHosts: process.env.XEERA_SEARCH_ALLOW_PRIVATE_HOSTS === "true" || nodeEnv === "test",
      maxPageChars: intFromEnv("XEERA_SEARCH_MAX_PAGE_CHARS", 12_000, 500, 100_000),
    },
    schedulePollMs: overrides.schedulePollMs ?? intFromEnv("SCHEDULE_POLL_MS", 30_000, 1000, 600_000),
    model: overrides.model ?? {
      provider: process.env.MODEL_PROVIDER ?? "deterministic",
      apiKey: process.env.MODEL_API_KEY ?? null,
      baseUrl: process.env.MODEL_BASE_URL ?? null,
      name: process.env.MODEL_NAME ?? null,
      timeoutMs: intFromEnv("MODEL_TIMEOUT_MS", 20_000, 1000, 120_000),
    },
    seedPassword: overrides.seedPassword ?? process.env.XEERA_SEED_PASSWORD ?? "xeera-local-dev",
    // Local development seed accounts are opt-in only. Tests set this explicitly.
    seedAccounts: overrides.seedAccounts ?? process.env.XEERA_SEED_ACCOUNTS === "true",
    screening: overrides.screening ?? {
      maxApplicants: intFromEnv("SCREENING_MAX_APPLICANTS", 100, 1, 500),
      batchSize: intFromEnv("SCREENING_BATCH_SIZE", 4, 1, 16),
      maxPages: intFromEnv("SCREENING_MAX_PAGES", 40, 1, 500),
    },
    worker: overrides.worker ?? {
      enabled: process.env.XEERA_WORKER_ENABLED !== "false",
      pollMs: intFromEnv("OUTBOX_POLL_MS", 400, 25, 60_000),
      maxAttempts: intFromEnv("OUTBOX_MAX_ATTEMPTS", 5, 1, 20),
      baseBackoffMs: intFromEnv("OUTBOX_BASE_BACKOFF_MS", 500, 10, 60_000),
    },
    sessionTtlDays: intFromEnv("SESSION_TTL_DAYS", 7, 1, 90),
  };
  return base;
}
