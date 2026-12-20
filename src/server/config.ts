export interface ModelEndpoint {
  provider: string;
  apiKey: string | null;
  baseUrl: string | null;
  name: string | null;
}

export interface XeeraConfig {
  port: number;
  nodeEnv: string;
  dataDir: string;
  dbPath: string;
  /** Postgres connection string (e.g. Supabase). When set, Postgres is used instead of SQLite. */
  databaseUrl: string | null;
  /** TLS for the Postgres connection. Disable for Cloudflare Hyperdrive's local tunnel. */
  databaseSsl: boolean;
  /** Use a single Postgres connection per instance (Cloudflare Workers / Hyperdrive). */
  databaseSingleConnection: boolean;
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
    /** Optional fetch implementation (tests route board-host URLs to a fixture). */
    fetchImpl?: typeof fetch;
  };
  schedulePollMs: number;
  model: {
    provider: string;
    apiKey: string | null;
    baseUrl: string | null;
    name: string | null;
    timeoutMs: number;
    /** Optional backup OpenAI-compatible endpoint (DeepSeek) tried when the primary model fails. */
    fallback?: ModelEndpoint | null;
  };
  seedPassword: string;
  seedAccounts: boolean;
  email: {
    /** Resend API key; when absent, reset emails are not sent (dev can expose the link). */
    resendApiKey: string | null;
    from: string;
    /** Return the reset link in the API response (never enable in production). */
    exposeResetLink: boolean;
  };
  screening: {
    maxApplicants: number;
    batchSize: number;
    maxPages: number;
  };
  discovery: {
    /** User messages allowed per rolling window before a Vaultio account is connected. */
    messageLimit: number;
    /** Rolling window length for the discovery limit. */
    windowHours: number;
    /** Maximum characters accepted in one discovery message. */
    maxMessageChars: number;
  };
  invitations: {
    /** Maximum follow-up reminders Xeera will send a candidate per role. */
    followUpMaxPerCandidate: number;
    /** Minimum hours between follow-up reminders to the same candidate. */
    followUpCooldownHours: number;
  };
  /** Optional enrichment providers for company research + outreach contacts. */
  enrichment: {
    timeoutMs: number;
    maxContacts: number;
    firecrawl: { apiKey: string | null; baseUrl: string };
    hunter: { apiKey: string | null; baseUrl: string };
    monid: { apiKey: string | null; baseUrl: string };
    sprouts: { apiKey: string | null; baseUrl: string };
  };
  worker: {
    enabled: boolean;
    pollMs: number;
    maxAttempts: number;
    baseBackoffMs: number;
  };
  sessionTtlDays: number;
}

function currentDir(): string {
  try {
    if (typeof process !== "undefined" && typeof process.cwd === "function") return process.cwd();
  } catch {
    // Cloudflare Workers and other non-Node runtimes have no working directory.
  }
  return "/";
}

function joinPath(base: string, ...parts: string[]): string {
  const separator = base.includes("\\") ? "\\" : "/";
  return [base.replace(/[\\/]+$/, ""), ...parts].join(separator);
}

function resolveFromCwd(value: string): string {
  return /^([A-Za-z]:[\\/]|[\\/])/.test(value) ? value : joinPath(currentDir(), value);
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
  const provider = explicit || (
    env.TAVILY_API_KEY ? "tavily"
      : env.BRAVE_API_KEY ? "brave"
        : env.SERPER_API_KEY ? "serper"
          : env.FIRECRAWL_API_KEY ? "firecrawl"
            : env.MONID_API_KEY ? "monid"
              : "none"
  );
  const apiKey = provider === "tavily"
    ? env.XEERA_SEARCH_API_KEY ?? env.TAVILY_API_KEY ?? null
    : provider === "brave"
      ? env.XEERA_SEARCH_API_KEY ?? env.BRAVE_API_KEY ?? null
      : provider === "serper"
        ? env.XEERA_SEARCH_API_KEY ?? env.SERPER_API_KEY ?? null
        : provider === "firecrawl"
          ? env.XEERA_SEARCH_API_KEY ?? env.FIRECRAWL_API_KEY ?? null
          : provider === "monid"
            ? env.XEERA_SEARCH_API_KEY ?? env.MONID_API_KEY ?? null
            : env.XEERA_SEARCH_API_KEY ?? null;
  const defaultBase = provider === "tavily"
    ? "https://api.tavily.com"
    : provider === "brave"
      ? "https://api.search.brave.com"
      : provider === "serper"
        ? "https://google.serper.dev"
        : provider === "firecrawl"
          ? "https://api.firecrawl.dev"
          : provider === "monid"
            ? "https://api.monid.ai"
            : null;
  return { provider, apiKey, baseUrl: env.XEERA_SEARCH_BASE_URL ?? defaultBase };
}

/**
 * Optional enrichment providers (all keys optional; each adapter degrades to
 * "not configured" without blocking the others):
 *   Firecrawl   FIRECRAWL_API_KEY   search + scrape fallback for research pages
 *   Hunter      HUNTER_API_KEY      domain search for public professional contacts
 *   Sprout Data SPROUTS_API_KEY     company records (firmographics)
 *   Monid.ai    MONID_API_KEY       free-tier gateway: web search/fetch + people/email enrichment
 */
export function detectEnrichment(env: NodeJS.ProcessEnv): XeeraConfig["enrichment"] {
  return {
    timeoutMs: intFromEnv("XEERA_ENRICHMENT_TIMEOUT_MS", 12_000, 1000, 60_000),
    maxContacts: intFromEnv("XEERA_ENRICHMENT_MAX_CONTACTS", 5, 1, 20),
    firecrawl: {
      apiKey: env.FIRECRAWL_API_KEY?.trim() || env.XEERA_FIRECRAWL_API_KEY?.trim() || null,
      baseUrl: (env.FIRECRAWL_BASE_URL ?? "https://api.firecrawl.dev").replace(/\/+$/, ""),
    },
    hunter: {
      apiKey: env.HUNTER_API_KEY?.trim() || env.XEERA_HUNTER_API_KEY?.trim() || null,
      baseUrl: (env.HUNTER_BASE_URL ?? "https://api.hunter.io/v2").replace(/\/+$/, ""),
    },
    monid: {
      apiKey: env.MONID_API_KEY?.trim() || env.XEERA_MONID_API_KEY?.trim() || null,
      baseUrl: (env.MONID_BASE_URL ?? "https://api.monid.ai").replace(/\/+$/, ""),
    },
    sprouts: {
      apiKey: env.SPROUTS_API_KEY?.trim() || env.SPROUTS_DATA_API_KEY?.trim() || env.XEERA_SPROUTS_API_KEY?.trim() || null,
      baseUrl: (env.SPROUTS_BASE_URL ?? "https://api.sproutsdata.ai").replace(/\/+$/, ""),
    },
  };
}

export const FIREWORKS_BASE_URL = "https://api.fireworks.ai/inference/v1";
/**
 * Fireworks' Nexus router ("nexus" / "auto") routes to an available model and is
 * what Fireworks' Nexus plan grants by default. Override with FIREWORKS_MODEL /
 * MODEL_NAME to pin a specific Fireworks model (e.g. accounts/fireworks/models/…).
 */
export const FIREWORKS_DEFAULT_MODEL = "nexus";

/**
 * Detect the optional narrative model gateway configuration.
 * Fireworks AI is OpenAI-compatible: set FIREWORKS_API_KEY (optionally
 * FIREWORKS_MODEL / MODEL_BASE_URL) or explicitly MODEL_PROVIDER=fireworks.
 * With no provider/key the gateway stays deterministic (no external call).
 */
export const DEEPSEEK_BASE_URL = "https://api.deepseek.com";
/**
 * Default DeepSeek chat model. Matches the model Vaultio's DeepSeek client uses
 * (DEEPSEEK_CHAT_MODEL_ID, default "deepseek-flash"). Override with
 * DEEPSEEK_MODEL / DEEPSEEK_CHAT_MODEL_ID (e.g. "deepseek-chat").
 */
export const DEEPSEEK_DEFAULT_MODEL = "deepseek-flash";

/**
 * Detect the optional DeepSeek fallback endpoint. It is only used when a
 * primary model (Fireworks/Nexus) is configured and fails; with no
 * DEEPSEEK_API_KEY there is no fallback and behavior is unchanged.
 */
export function detectModelFallback(env: NodeJS.ProcessEnv): ModelEndpoint | null {
  const apiKey = env.DEEPSEEK_API_KEY?.trim() || null;
  if (!apiKey) return null;
  return {
    provider: "deepseek",
    apiKey,
    baseUrl: (env.DEEPSEEK_BASE_URL?.trim() || DEEPSEEK_BASE_URL).replace(/\/+$/, ""),
    name: env.DEEPSEEK_MODEL?.trim() || env.DEEPSEEK_CHAT_MODEL_ID?.trim() || DEEPSEEK_DEFAULT_MODEL,
  };
}

export function detectModelProvider(env: NodeJS.ProcessEnv): {
  provider: string;
  apiKey: string | null;
  baseUrl: string | null;
  name: string | null;
} {
  const explicit = (env.MODEL_PROVIDER ?? "").trim().toLowerCase();
  const fireworksKey = env.FIREWORKS_API_KEY?.trim() || null;
  const provider = explicit || (fireworksKey ? "fireworks" : env.MODEL_API_KEY ? "openai-compatible" : "deterministic");
  if (provider === "deterministic") {
    return { provider, apiKey: null, baseUrl: null, name: null };
  }
  const isFireworks = provider === "fireworks";
  const apiKey = isFireworks ? fireworksKey ?? env.MODEL_API_KEY?.trim() ?? null : env.MODEL_API_KEY?.trim() ?? null;
  const baseUrl = env.MODEL_BASE_URL?.trim() || (isFireworks ? FIREWORKS_BASE_URL : null);
  const name = env.MODEL_NAME?.trim() || (isFireworks ? env.FIREWORKS_MODEL?.trim() || FIREWORKS_DEFAULT_MODEL : null);
  return { provider, apiKey, baseUrl, name };
}

function envTrim(env: NodeJS.ProcessEnv, name: string): string | null {
  const value = env[name]?.trim();
  return value ? value : null;
}

function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

export function loadConfig(overrides: Partial<XeeraConfig> = {}): XeeraConfig {
  const nodeEnv = overrides.nodeEnv ?? process.env.NODE_ENV ?? "development";
  const dataDir = overrides.dataDir ?? resolveFromCwd(process.env.XEERA_DATA_DIR ?? "data");
  const port = overrides.port ?? intFromEnv("PORT", 8787, 1, 65535);
  const publicUrl = (overrides.publicUrl ?? process.env.XEERA_PUBLIC_URL ?? `http://localhost:${port}`).replace(/\/+$/, "");
  const vaultioAppBaseUrl = (overrides.vaultioAppBaseUrl ?? process.env.VAULTIO_APP_BASE_URL ?? "https://vaultio.tech").replace(/\/+$/, "");
  const base: XeeraConfig = {
    port,
    nodeEnv,
    dataDir,
    dbPath: overrides.dbPath ?? (process.env.XEERA_DB_PATH ? resolveFromCwd(process.env.XEERA_DB_PATH) : joinPath(dataDir, "xeera.db")),
    databaseUrl: overrides.databaseUrl ?? process.env.DATABASE_URL ?? process.env.SUPABASE_DB_URL ?? null,
    databaseSsl: overrides.databaseSsl ?? process.env.XEERA_DB_SSL !== "false",
    databaseSingleConnection: overrides.databaseSingleConnection ?? process.env.XEERA_DB_SINGLE_CONNECTION === "true",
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
      ...detectModelProvider(process.env),
      timeoutMs: intFromEnv("MODEL_TIMEOUT_MS", 20_000, 1000, 120_000),
      fallback: detectModelFallback(process.env),
    },
    seedPassword: overrides.seedPassword ?? process.env.XEERA_SEED_PASSWORD ?? "xeera-local-dev",
    // Local development seed accounts are opt-in only. Tests set this explicitly.
    seedAccounts: overrides.seedAccounts ?? process.env.XEERA_SEED_ACCOUNTS === "true",
    email: overrides.email ?? {
      resendApiKey: process.env.RESEND_API_KEY ?? null,
      from: process.env.XEERA_EMAIL_FROM ?? "Xeera <onboarding@resend.dev>",
      exposeResetLink: process.env.XEERA_EXPOSE_RESET_LINK === "true" || nodeEnv !== "production",
    },
    screening: overrides.screening ?? {
      maxApplicants: intFromEnv("SCREENING_MAX_APPLICANTS", 100, 1, 500),
      batchSize: intFromEnv("SCREENING_BATCH_SIZE", 4, 1, 16),
      maxPages: intFromEnv("SCREENING_MAX_PAGES", 40, 1, 500),
    },
    discovery: overrides.discovery ?? {
      messageLimit: intFromEnv("XEERA_DISCOVERY_LIMIT", 25, 1, 500),
      windowHours: intFromEnv("XEERA_DISCOVERY_WINDOW_HOURS", 24, 1, 720),
      maxMessageChars: intFromEnv("XEERA_DISCOVERY_MAX_MESSAGE_CHARS", 2000, 100, 8000),
    },
    invitations: overrides.invitations ?? {
      followUpMaxPerCandidate: intFromEnv("XEERA_FOLLOW_UP_MAX", 2, 1, 10),
      followUpCooldownHours: intFromEnv("XEERA_FOLLOW_UP_COOLDOWN_HOURS", 20, 1, 720),
    },
    enrichment: overrides.enrichment ?? detectEnrichment(process.env),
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
