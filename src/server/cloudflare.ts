import { createApp } from "./app";
import type { XeeraConfig } from "./config";
import { createServices, type AppServices } from "./context";
import { MemoryRateLimiter } from "./rateLimit";

// One limiter per Worker isolate, not per request: creating a new limiter for
// every request made production rate limits completely ineffective.
const workerLimiter = new MemoryRateLimiter();

/**
 * Cloudflare Worker entry point.
 *
 * - Static SPA assets are served by Cloudflare's assets layer (see wrangler.jsonc);
 *   requests under /api/* run this Worker first.
 * - Postgres (Supabase) is reached through the HYPERDRIVE binding (Cloudflare's
 *   connection pooler with query caching disabled); DATABASE_URL remains a
 *   fallback for other setups.
 * - XEERA_MASTER_KEY (secret) encrypts stored Vaultio keys.
 * - Services (and their single Postgres client) are created per request and
 *   disposed via waitUntil, because Workers sockets cannot be reused across requests.
 * - The cron trigger drives the durable outbox and due schedules.
 */

interface WorkerEnv {
  [key: string]: unknown;
}

interface WorkerContext {
  waitUntil(promise: Promise<unknown>): void;
}

interface ScheduledEvent {
  cron: string;
  scheduledTime: number;
}

function stringEnv(env: WorkerEnv, key: string): string | null {
  const value = env[key];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function workerConfig(env: WorkerEnv): Partial<XeeraConfig> {
  // Expose string vars/secrets to the shared config loader for optional
  // settings (search provider keys, model gateway, Vaultio URLs).
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === "string") {
      try {
        process.env[key] = value;
      } catch {
        // process.env may be read-only in some runtimes; critical settings are passed as overrides below.
      }
    }
  }
  const hyperdrive = env.HYPERDRIVE as { connectionString?: string } | undefined;
  const publicUrl = (stringEnv(env, "XEERA_PUBLIC_URL") ?? "http://localhost:8787").replace(/\/+$/, "");
  const fireworksKey = stringEnv(env, "FIREWORKS_API_KEY");
  const modelProvider = stringEnv(env, "MODEL_PROVIDER") ?? (fireworksKey ? "fireworks" : null);
  const deepseekKey = stringEnv(env, "DEEPSEEK_API_KEY");
  const modelFallback = deepseekKey
    ? {
        provider: "deepseek",
        apiKey: deepseekKey,
        baseUrl: (stringEnv(env, "DEEPSEEK_BASE_URL") ?? "https://api.deepseek.com").replace(/\/+$/, ""),
        name: stringEnv(env, "DEEPSEEK_MODEL") ?? stringEnv(env, "DEEPSEEK_CHAT_MODEL_ID") ?? "deepseek-flash",
      }
    : null;
  const model = modelProvider
    ? {
        provider: modelProvider,
        apiKey: modelProvider === "fireworks" ? fireworksKey ?? stringEnv(env, "MODEL_API_KEY") : stringEnv(env, "MODEL_API_KEY"),
        baseUrl: stringEnv(env, "MODEL_BASE_URL") ?? (modelProvider === "fireworks" ? "https://api.fireworks.ai/inference/v1" : null),
        name: stringEnv(env, "MODEL_NAME") ?? stringEnv(env, "FIREWORKS_MODEL") ?? (modelProvider === "fireworks" ? "nexus" : null),
        timeoutMs: 20_000,
        ...(modelFallback ? { fallback: modelFallback } : {}),
      }
    : undefined;
  return {
    nodeEnv: stringEnv(env, "NODE_ENV") ?? "production",
    databaseUrl: hyperdrive?.connectionString ?? stringEnv(env, "DATABASE_URL") ?? stringEnv(env, "SUPABASE_DB_URL"),
    masterKey: stringEnv(env, "XEERA_MASTER_KEY"),
    // Hyperdrive exposes a local non-TLS tunnel; Workers need a single client per request.
    databaseSsl: hyperdrive ? false : undefined,
    databaseSingleConnection: hyperdrive ? true : undefined,
    publicUrl,
    oauthRedirectUri: stringEnv(env, "XEERA_OAUTH_REDIRECT_URI") ?? `${publicUrl}/api/integrations/vaultio/oauth/callback`,
    seedAccounts: false,
    email: {
      resendApiKey: stringEnv(env, "RESEND_API_KEY"),
      from: stringEnv(env, "XEERA_EMAIL_FROM") ?? "Xeera <onboarding@resend.dev>",
      exposeResetLink: stringEnv(env, "XEERA_EXPOSE_RESET_LINK") === "true",
    },
    ...(model ? { model } : {}),
  };
}

async function createWorkerServices(env: WorkerEnv): Promise<AppServices> {
  return createServices({ config: workerConfig(env), startWorker: false });
}

export default {
  async fetch(request: Request, env: WorkerEnv, ctx: WorkerContext): Promise<Response> {
    const services = await createWorkerServices(env);
    try {
      const app = createApp(services, workerLimiter);
      return await app.fetch(request);
    } finally {
      ctx.waitUntil(services.dispose().catch(() => {}));
    }
  },

  async scheduled(_event: ScheduledEvent, env: WorkerEnv, ctx: WorkerContext): Promise<void> {
    const services = await createWorkerServices(env);
    try {
      await services.worker.tick(20);
      await services.worker.tickSchedules();
    } finally {
      ctx.waitUntil(services.dispose().catch(() => {}));
    }
  },
};
