import { Hono, type Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { ZodError } from "zod";
import type { ApprovalView, LedgerEntryView, MessageAction } from "../shared/domain";
import { PolicyError } from "./agent/policy";
import { ToolExecutor, toolExecutionView } from "./agent/executor";
import { ApprovalError } from "./approvals/service";
import {
  AuthError,
  changePassword,
  createPasswordReset,
  login,
  logout,
  readSession,
  register,
  resetPassword,
  SESSION_COOKIE,
  switchOrganization,
  updateDisplayName,
  updateTimezoneOffset,
  type AuthSession,
} from "./auth";
import { passwordResetEmail, sendEmail } from "./email";
import { ChatError } from "./chat/service";
import type { AppServices } from "./context";
import { newId } from "./crypto";
import { parseJson } from "./db";
import { DISCOVERY_COOKIE_MAX_AGE_SECONDS, DISCOVERY_COOKIE, DiscoveryError } from "./discovery/service";
import { IntegrationError } from "./integrations/store";
import { MemoryError } from "./memory/service";
import { MissionError } from "./missions/service";
import { ModelUnavailableError } from "./model/endpoints";
import { AUTH_RATE_LIMIT, CHAT_RATE_LIMIT, DISCOVERY_BURST_RATE_LIMIT, MemoryRateLimiter, OAUTH_RATE_LIMIT } from "./rateLimit";
import { ScheduleError } from "./schedules/service";
import { TalentError } from "./talent/service";
import { VaultioApiError, VaultioSchemaError } from "./vaultio/client";

type AppEnv = { Variables: { auth: AuthSession } };

class HttpError extends Error {
  status: number;
  code: string;
  details?: unknown;
  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

async function readJson(c: Context): Promise<Record<string, unknown>> {
  try {
    const body = await c.req.json();
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new HttpError(400, "validation_error", "Request body must be a JSON object.");
    }
    return body as Record<string, unknown>;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, "validation_error", "Request body must be valid JSON.");
  }
}

function errorPayload(error: unknown): { status: number; body: { error: { code: string; message: string; details?: unknown } } } {
  if (error instanceof AuthError) return { status: error.status, body: { error: { code: error.code, message: error.message } } };
  if (error instanceof IntegrationError) {
    return { status: error.status, body: { error: { code: error.code, message: error.message, ...(error.details !== undefined ? { details: error.details } : {}) } } };
  }
  if (error instanceof MissionError) return { status: error.status, body: { error: { code: error.code, message: error.message } } };
  if (error instanceof ApprovalError) {
    return { status: error.status, body: { error: { code: error.code, message: error.message, ...(error.details !== undefined ? { details: error.details } : {}) } } };
  }
  if (error instanceof ChatError) return { status: error.status, body: { error: { code: error.code, message: error.message } } };
  if (error instanceof MemoryError) return { status: error.status, body: { error: { code: error.code, message: error.message } } };
  if (error instanceof ModelUnavailableError) {
    // Safety net: a route that let the model error escape still gets an honest,
    // retryable 503 instead of a generic failure or a scripted reply.
    return { status: error.status, body: { error: { code: error.code, message: error.message } } };
  }
  if (error instanceof DiscoveryError) {
    return {
      status: error.status,
      body: { error: { code: error.code, message: error.message, ...(error.details !== undefined ? { details: error.details } : {}) } },
    };
  }
  if (error instanceof TalentError) {
    return { status: error.status, body: { error: { code: error.code, message: error.message, ...(error.details !== undefined ? { details: error.details } : {}) } } };
  }
  if (error instanceof ScheduleError) {
    return { status: error.status, body: { error: { code: error.code, message: error.message, ...(error.details !== undefined ? { details: error.details } : {}) } } };
  }
  if (error instanceof HttpError) {
    return { status: error.status, body: { error: { code: error.code, message: error.message, ...(error.details !== undefined ? { details: error.details } : {}) } } };
  }
  if (error instanceof PolicyError) {
    return { status: 403, body: { error: { code: error.code, message: error.message, details: { decision: error.decision } } } };
  }
  if (error instanceof ZodError) {
    return {
      status: 400,
      body: { error: { code: "validation_error", message: "Request validation failed.", details: error.issues } },
    };
  }
  if (error instanceof VaultioSchemaError) {
    return { status: 502, body: { error: { code: "provider_schema", message: "Vaultio returned a response Xeera did not recognise. No state was written." } } };
  }
  if (error instanceof VaultioApiError) {
    return {
      status: error.isTransient ? 503 : 502,
      body: {
        error: {
          code: `vaultio_${error.code}`,
          message: error.message,
          details: { provider_status: error.status, provider_request_id: error.requestId },
        },
      },
    };
  }
  console.error("[xeera] unhandled route error", error instanceof Error ? `${error.message}\n${error.stack ?? ""}` : error);
  return { status: 500, body: { error: { code: "internal_error", message: "The request could not be completed." } } };
}

function setSessionCookie(c: Context, token: string, config: AppServices["config"]): void {
  setCookie(c, SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: "Lax",
    secure: config.cookieSecure,
    path: "/",
    maxAge: config.sessionTtlDays * 24 * 60 * 60,
  });
}

function setDiscoveryCookie(c: Context, token: string, config: AppServices["config"]): void {
  setCookie(c, DISCOVERY_COOKIE, token, {
    httpOnly: true,
    sameSite: "Lax",
    secure: config.cookieSecure,
    path: "/",
    maxAge: DISCOVERY_COOKIE_MAX_AGE_SECONDS,
  });
}

function clearDiscoveryCookie(c: Context): void {
  deleteCookie(c, DISCOVERY_COOKIE, { path: "/" });
}

function sessionPayload(session: AuthSession) {
  return {
    user: session.user,
    organization: session.organization,
    account_type: session.accountType,
    memberships: session.memberships.map((m) => ({ id: m.id, name: m.name, role: m.role, account_type: m.account_type })),
  };
}

export function createApp(services: AppServices, sharedLimiter?: MemoryRateLimiter): Hono<AppEnv> {
  const { db, config } = services;
  const app = new Hono<AppEnv>();
  const limiter = sharedLimiter ?? new MemoryRateLimiter();

  const clientKey = (c: Context<AppEnv>): string => {
    const forwarded = c.req.header("x-forwarded-for");
    const ip = forwarded ? forwarded.split(",")[0].trim() : "";
    return ip || "local";
  };
  const enforceRateLimit = (c: Context<AppEnv>, key: string, rule: { windowMs: number; max: number }): Response | null => {
    const result = limiter.check(key, rule);
    c.header("X-RateLimit-Limit", String(rule.max));
    c.header("X-RateLimit-Remaining", String(result.remaining));
    if (result.allowed) return null;
    c.header("Retry-After", String(result.retryAfterSeconds));
    return c.json(
      { error: { code: "rate_limited", message: "Too many requests. Try again shortly." } },
      429,
    );
  };

  const discoveryIp = (c: Context<AppEnv>): string => {
    const direct = c.req.header("cf-connecting-ip");
    if (direct && direct.trim()) return direct.trim();
    return clientKey(c);
  };
  const discoveryInput = (c: Context<AppEnv>) => ({
    deviceToken: getCookie(c, DISCOVERY_COOKIE) ?? null,
    ip: discoveryIp(c),
  });

  // Security headers on every response (API + static SPA).
  app.use("*", async (c, next) => {
    await next();
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Referrer-Policy", "strict-origin-when-cross-origin");
    c.header("X-Frame-Options", "DENY");
    c.header(
      "Content-Security-Policy",
      "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
    );
  });

  const requireTalent = (c: Context<AppEnv>): AuthSession => {
    const auth = c.get("auth");
    if (auth.accountType !== "talent") {
      throw new HttpError(403, "talent_account_required", "This is only available in a talent workspace.");
    }
    return auth;
  };
  const requireCompany = (c: Context<AppEnv>): AuthSession => {
    const auth = c.get("auth");
    if (auth.accountType !== "company") {
      throw new HttpError(403, "company_account_required", "This is only available in a company workspace.");
    }
    return auth;
  };

  // ---------------------------------------------------------------------------
  // Public endpoints
  // ---------------------------------------------------------------------------
  app.get("/api/health", (c) => c.json({ ok: true, service: "xeera", version: "0.1.0" }));

  app.post("/api/auth/login", async (c) => {
    const limited = enforceRateLimit(c, `auth:${clientKey(c)}`, AUTH_RATE_LIMIT);
    if (limited) return limited;
    const body = await readJson(c);
    const result = await login(db, body, config.sessionTtlDays);
    setSessionCookie(c, result.token, config);
    return c.json({ data: sessionPayload(result.session) });
  });

  app.post("/api/auth/register", async (c) => {
    const limited = enforceRateLimit(c, `auth:${clientKey(c)}`, AUTH_RATE_LIMIT);
    if (limited) return limited;
    const body = await readJson(c);
    const result = await register(db, body, config.sessionTtlDays);
    setSessionCookie(c, result.token, config);
    return c.json({ data: sessionPayload(result.session) }, 201);
  });

  // Password reset. The response is always the same generic message so the
  // endpoint cannot be used to discover which emails have accounts. Outside
  // production (or with XEERA_EXPOSE_RESET_LINK=true) the link is returned in
  // the response for local testing; in production it is emailed via Resend.
  app.post("/api/auth/forgot-password", async (c) => {
    const limited = enforceRateLimit(c, `auth:${clientKey(c)}`, AUTH_RATE_LIMIT);
    if (limited) return limited;
    const body = await readJson(c);
    const reset = await createPasswordReset(db, { email: body.email });
    let resetUrl: string | null = null;
    if (reset) {
      resetUrl = `${config.publicUrl.replace(/\/+$/, "")}/?reset_token=${encodeURIComponent(reset.token)}`;
      const mail = passwordResetEmail({ name: reset.display_name, resetUrl });
      const sent = await sendEmail(config, { to: reset.email, subject: mail.subject, text: mail.text, html: mail.html });
      if (!sent.sent) console.warn("[xeera] password reset email not sent:", sent.reason);
    }
    return c.json({
      data: {
        ok: true,
        message: "If an account exists for that email, a reset link is on its way. The link expires in 30 minutes.",
        email_configured: Boolean(config.email.resendApiKey),
        ...(reset && resetUrl && config.email.exposeResetLink ? { reset_url: resetUrl } : {}),
      },
    });
  });

  app.post("/api/auth/reset-password", async (c) => {
    const limited = enforceRateLimit(c, `auth:${clientKey(c)}`, AUTH_RATE_LIMIT);
    if (limited) return limited;
    const body = await readJson(c);
    const result = await resetPassword(db, { token: body.token, new_password: body.new_password });
    return c.json({ data: { ok: true, email: result.email } });
  });

  // ---------------------------------------------------------------------------
  // Conversational discovery (anonymous, pre-account)
  // ---------------------------------------------------------------------------
  app.get("/api/discovery/session", async (c) => {
    const result = await services.discovery.sessionView(discoveryInput(c));
    if (result.newDeviceToken) setDiscoveryCookie(c, result.newDeviceToken, config);
    return c.json({ data: result.view });
  });

  app.post("/api/discovery/messages", async (c) => {
    const limited = enforceRateLimit(c, `discovery:${discoveryIp(c)}`, DISCOVERY_BURST_RATE_LIMIT);
    if (limited) return limited;
    const body = await readJson(c);
    const result = await services.discovery.postMessage({
      ...discoveryInput(c),
      content: body.content,
      clientMessageId: body.client_message_id,
    });
    if (result.newDeviceToken) setDiscoveryCookie(c, result.newDeviceToken, config);
    return c.json({ data: result.view });
  });

  app.post("/api/discovery/oauth/start", async (c) => {
    const limited = enforceRateLimit(c, `discovery-oauth:${discoveryIp(c)}`, OAUTH_RATE_LIMIT);
    if (limited) return limited;
    const result = await services.discovery.startOAuth(discoveryInput(c));
    return c.json({ data: result });
  });

  // "Continue with Vaultio" from the sign-in screen. Public: the visitor has no
  // Xeera session yet. The callback provisions/links the account and signs in.
  app.post("/api/auth/vaultio/start", async (c) => {
    const limited = enforceRateLimit(c, `signin-oauth:${discoveryIp(c)}`, OAUTH_RATE_LIMIT);
    if (limited) return limited;
    const result = await services.discovery.startSignInOAuth();
    return c.json({ data: result });
  });

  // Vaultio redirects the browser here after OAuth consent. The request has no
  // Xeera session cookie; safety comes from the one-time server-side state row
  // (hashed state + encrypted PKCE verifier) created when the signed-in user
  // started the connection — or, during conversational onboarding, from a
  // discovery state that provisions the Xeera account from the grant.
  app.get("/api/integrations/vaultio/oauth/callback", async (c) => {
    const input = {
      code: c.req.query("code") ?? null,
      state: c.req.query("state") ?? null,
      error: c.req.query("error") ?? null,
      error_description: c.req.query("error_description") ?? null,
    };
    const discovery = await services.discovery.completeOAuth(input);
    if (discovery.handled) {
      // Keep the anonymous conversation when onboarding fails (denied consent,
      // expired state, provider error) so the visitor does not lose their chat.
      if (discovery.ok) clearDiscoveryCookie(c);
      if (discovery.session_token) setSessionCookie(c, discovery.session_token, config);
      return c.redirect(discovery.redirect_url, 302);
    }
    const signin = await services.discovery.completeSignInOAuth(input);
    if (signin.handled) {
      if (signin.session_token) setSessionCookie(c, signin.session_token, config);
      return c.redirect(signin.redirect_url, 302);
    }
    const result = await services.integrations.completeOAuth(input);
    return c.redirect(result.redirect_url, 302);
  });

  // ---------------------------------------------------------------------------
  // Session middleware for everything else under /api
  // ---------------------------------------------------------------------------
  app.use("/api/*", async (c, next) => {
    if (
      c.req.path === "/api/health" ||
      c.req.path === "/api/auth/login" ||
      c.req.path === "/api/auth/register" ||
      c.req.path === "/api/auth/forgot-password" ||
      c.req.path === "/api/auth/reset-password" ||
      c.req.path === "/api/discovery/session" ||
      c.req.path === "/api/discovery/messages" ||
      c.req.path === "/api/discovery/oauth/start" ||
      c.req.path === "/api/auth/vaultio/start" ||
      c.req.path === "/api/integrations/vaultio/oauth/callback"
    ) {
      return next();
    }
    const token = getCookie(c, SESSION_COOKIE);
    const auth = await readSession(db, token);
    if (!auth) {
      deleteCookie(c, SESSION_COOKIE, { path: "/" });
      return c.json({ error: { code: "unauthorized", message: "Sign in to continue." } }, 401);
    }
    c.set("auth", auth);
    return next();
  });

  app.get("/api/session", async (c) => {
    const auth = c.get("auth");
    return c.json({ data: sessionPayload(auth) });
  });

  app.post("/api/auth/logout", async (c) => {
    await logout(db, c.get("auth").sessionId);
    deleteCookie(c, SESSION_COOKIE, { path: "/" });
    return c.json({ data: { ok: true } });
  });

  app.patch("/api/auth/profile", async (c) => {
    const auth = c.get("auth");
    const body = await readJson(c);
    const displayName = await updateDisplayName(db, auth.user.id, body.display_name);
    await services.activity.record({
      organizationId: auth.organization.id,
      userId: auth.user.id,
      kind: "account.profile_updated",
      title: "Display name updated",
      status: "info",
    });
    return c.json({ data: sessionPayload({ ...auth, user: { ...auth.user, display_name: displayName } }) });
  });

  app.post("/api/auth/password", async (c) => {
    const auth = c.get("auth");
    const body = await readJson(c);
    await changePassword(db, auth.user.id, auth.sessionId, {
      current_password: body.current_password,
      new_password: body.new_password,
    });
    await services.activity.record({
      organizationId: auth.organization.id,
      userId: auth.user.id,
      kind: "account.password_changed",
      title: "Password changed",
      detail: "Other sessions for this account were signed out.",
      status: "info",
    });
    return c.json({ data: { ok: true } });
  });

  app.post("/api/session/organization", async (c) => {
    const auth = c.get("auth");
    const body = await readJson(c);
    const updated = await switchOrganization(db, auth, body.organization_id);
    return c.json({ data: sessionPayload(updated) });
  });

  // ---------------------------------------------------------------------------
  // Vaultio connection (company + talent workspaces)
  // ---------------------------------------------------------------------------
  app.get("/api/integrations/vaultio", async (c) => {
    const orgId = c.get("auth").organization.id;
    return c.json({ data: await services.integrations.get(orgId) });
  });

  app.post("/api/integrations/vaultio/connect", async (c) => {
    const auth = c.get("auth");
    const body = await readJson(c);
    const view = await services.integrations.connect(auth.organization.id, auth.user.id, {
      api_key: body.api_key,
      base_url: body.base_url,
    });
    return c.json({ data: view });
  });

  app.post("/api/integrations/vaultio/oauth/start", async (c) => {
    const auth = c.get("auth");
    const limited = enforceRateLimit(c, `oauth:${auth.user.id}`, OAUTH_RATE_LIMIT);
    if (limited) return limited;
    const body: Record<string, unknown> = await readJson(c).catch(() => ({}));
    const result = await services.integrations.startOAuth(auth.organization.id, auth.user.id, body);
    return c.json({ data: result });
  });

  app.post("/api/integrations/vaultio/verify", async (c) => {
    const auth = c.get("auth");
    const view = await services.integrations.verify(auth.organization.id, auth.user.id);
    return c.json({ data: view });
  });

  app.delete("/api/integrations/vaultio", async (c) => {
    const auth = c.get("auth");
    const view = await services.integrations.revoke(auth.organization.id, auth.user.id);
    return c.json({ data: view });
  });

  // Roles panel: a read through the typed registry so scopes, audit and
  // provider errors behave exactly like they do inside a mission.
  app.get("/api/integrations/vaultio/roles", async (c) => {
    const auth = requireCompany(c);
    const orgId = auth.organization.id;
    const { client, scopes, row } = await services.integrations.clientFor(orgId);
    const executor = new ToolExecutor(db, {
      organizationId: orgId,
      missionId: null,
      userId: auth.user.id,
      scopes,
      client,
    });
    try {
      const page = await executor.run<{ data: unknown[]; pagination: unknown }>(
        "vaultio.list_roles",
        { limit: 50 },
        { idempotencyKey: `roles:${orgId}:${newId()}`, input: { limit: 50 } },
      );
      return c.json({ data: page.data, pagination: page.pagination });
    } catch (error) {
      if (error instanceof VaultioApiError && error.status === 401) {
        await services.integrations.markReauthorizationRequired(row.id, "invalid_credentials", error.message);
        throw new IntegrationError("reauthorization_required", "Vaultio rejected the connected key. Reconnect to continue.", 409);
      }
      if (error instanceof VaultioApiError && error.status === 403) {
        throw new IntegrationError("missing_scope", error.message, 409);
      }
      throw error;
    }
  });

  // ---------------------------------------------------------------------------
  // Conversations & chat
  // ---------------------------------------------------------------------------
  app.get("/api/conversations", async (c) => {
    const auth = c.get("auth");
    return c.json({ data: await services.chat.listConversations(auth.organization.id, auth.user.id) });
  });

  app.post("/api/conversations", async (c) => {
    const auth = c.get("auth");
    const body = await readJson(c);
    return c.json({ data: await services.chat.createConversation(auth.organization.id, auth.user.id, body.title) }, 201);
  });

  app.get("/api/conversations/:id", async (c) => {
    const auth = c.get("auth");
    const detail = await services.chat.getConversation(auth.organization.id, auth.user.id, c.req.param("id"));
    return c.json({ data: detail });
  });

  app.delete("/api/conversations/:id/messages", async (c) => {
    const auth = c.get("auth");
    const detail = await services.chat.clearConversation(auth.organization.id, auth.user.id, c.req.param("id"));
    return c.json({ data: detail });
  });

  app.delete("/api/conversations/:id", async (c) => {
    const auth = c.get("auth");
    const result = await services.chat.deleteConversation(auth.organization.id, auth.user.id, c.req.param("id"));
    return c.json({ data: result });
  });

  app.post("/api/conversations/:id/messages", async (c) => {
    const auth = c.get("auth");
    const limited = enforceRateLimit(c, `chat:${auth.user.id}`, CHAT_RATE_LIMIT);
    if (limited) return limited;
    const body = await readJson(c);
    const result = await services.chat.postMessage(auth.organization.id, auth.user.id, c.req.param("id"), body);
    return c.json({ data: result });
  });

  // ---------------------------------------------------------------------------
  // User memory — what Xeera remembers about the signed-in user
  // ---------------------------------------------------------------------------
  app.get("/api/memories", async (c) => {
    const auth = c.get("auth");
    return c.json({ data: await services.memory.list(auth.organization.id, auth.user.id) });
  });

  app.post("/api/memories", async (c) => {
    const auth = c.get("auth");
    const body = await readJson(c);
    return c.json({ data: await services.memory.add(auth.organization.id, auth.user.id, body) }, 201);
  });

  app.delete("/api/memories/:id", async (c) => {
    const auth = c.get("auth");
    return c.json({ data: await services.memory.remove(auth.organization.id, auth.user.id, c.req.param("id")) });
  });

  app.delete("/api/memories", async (c) => {
    const auth = c.get("auth");
    return c.json({ data: await services.memory.clear(auth.organization.id, auth.user.id) });
  });

  // ---------------------------------------------------------------------------
  // Missions (company workspaces)
  // ---------------------------------------------------------------------------
  app.get("/api/missions", async (c) => {
    const auth = c.get("auth");
    const list = await services.missions.list(auth.organization.id, c.req.query("conversation_id") ?? null);
    return c.json({ data: list });
  });

  app.post("/api/missions", async (c) => {
    const auth = requireCompany(c);
    const orgId = auth.organization.id;
    const body = await readJson(c);
    const roleId = typeof body.role_id === "string" ? body.role_id : "";
    const conversationId = typeof body.conversation_id === "string" && body.conversation_id ? body.conversation_id : null;
    if (conversationId) {
      const owned = await db.get<{ id: string }>(
        `SELECT id FROM conversations WHERE id = ? AND organization_id = ? AND user_id = ?`,
        conversationId,
        orgId,
        auth.user.id,
      );
      if (!owned) throw new HttpError(404, "not_found", "Conversation not found.");
    }
    const idempotencyKey = c.req.header("idempotency-key") ?? null;
    const mission = await services.missions.create({
      organizationId: orgId,
      userId: auth.user.id,
      roleId,
      conversationId,
      idempotencyKey,
    });
    return c.json({ data: mission }, 201);
  });

  app.get("/api/missions/:id", async (c) => {
    const auth = c.get("auth");
    const orgId = auth.organization.id;
    const detail = await services.missions.detail(orgId, c.req.param("id"));
    if (!detail) throw new HttpError(404, "not_found", "Mission not found.");
    const approvals = (await services.approvals.list(orgId)).filter((approval) => approval.mission_id === detail.mission.id);
    return c.json({ data: { ...detail, approvals } });
  });

  app.post("/api/missions/:id/resume", async (c) => {
    const auth = c.get("auth");
    const mission = await services.missions.resume(auth.organization.id, c.req.param("id"), auth.user.id);
    return c.json({ data: mission });
  });

  app.post("/api/missions/:id/cancel", async (c) => {
    const auth = c.get("auth");
    const mission = await services.missions.cancel(auth.organization.id, c.req.param("id"), auth.user.id);
    return c.json({ data: mission });
  });

  app.post("/api/missions/:id/approvals", async (c) => {
    const auth = c.get("auth");
    const body = await readJson(c);
    const approval = await services.approvals.create(auth.organization.id, auth.user.id, c.req.param("id"), body);
    return c.json({ data: approval }, 201);
  });

  // Role management approvals: nothing is written to Vaultio until a recruiter
  // approves the exact payload prepared here.
  app.post("/api/roles/approvals", async (c) => {
    const auth = requireCompany(c);
    const body = await readJson(c);
    const approval = await services.approvals.prepareRoleApproval(auth.organization.id, auth.user.id, body);
    return c.json({ data: approval }, 201);
  });

  app.get("/api/missions/:id/tool-executions", async (c) => {
    const auth = c.get("auth");
    const orgId = auth.organization.id;
    const mission = await services.missions.get(orgId, c.req.param("id"));
    if (!mission) throw new HttpError(404, "not_found", "Mission not found.");
    const rows = await db.all<Record<string, any>>(
      `SELECT * FROM tool_executions WHERE organization_id = ? AND mission_id = ? ORDER BY started_at ASC, rowid ASC LIMIT 500`,
      orgId,
      mission.id,
    );
    return c.json({ data: rows.map((row) => toolExecutionView(row)) });
  });

  // ---------------------------------------------------------------------------
  // Approvals
  // ---------------------------------------------------------------------------
  app.get("/api/approvals", async (c) => {
    const auth = c.get("auth");
    return c.json({ data: await services.approvals.list(auth.organization.id, c.req.query("status") ?? null) });
  });

  app.post("/api/approvals/:id/approve", async (c) => {
    const auth = c.get("auth");
    const body = await readJson(c);
    const approval = await services.approvals.approve(auth.organization.id, auth.user.id, c.req.param("id"), body);
    return c.json({ data: approval });
  });

  app.post("/api/approvals/:id/reject", async (c) => {
    const auth = c.get("auth");
    const body: Record<string, unknown> = await readJson(c).catch(() => ({}));
    const approval = await services.approvals.reject(
      auth.organization.id,
      auth.user.id,
      c.req.param("id"),
      typeof body.reason === "string" ? body.reason : undefined,
    );
    return c.json({ data: approval });
  });

  app.post("/api/approvals/:id/retry", async (c) => {
    const auth = c.get("auth");
    const approval = await services.approvals.retryExecution(auth.organization.id, auth.user.id, c.req.param("id"));
    return c.json({ data: approval });
  });

  // ---------------------------------------------------------------------------
  // Talent workspace: intake, verification report, job sourcing, research, pitch
  // ---------------------------------------------------------------------------
  app.get("/api/talent/profile", async (c) => {
    const auth = requireTalent(c);
    return c.json({ data: await services.talent.profileView(auth.organization.id, auth.user.id) });
  });

  app.put("/api/talent/intake", async (c) => {
    const auth = requireTalent(c);
    const body = await readJson(c);
    const view = await services.talent.saveIntakeAnswer(auth.organization.id, auth.user.id, body.field, body.value);
    return c.json({ data: view });
  });

  app.get("/api/talent/report", async (c) => {
    const auth = requireTalent(c);
    return c.json({ data: await services.talent.latestReport(auth.organization.id) });
  });

  app.post("/api/talent/report", async (c) => {
    const auth = requireTalent(c);
    const report = await services.talent.generateVerificationReport(auth.organization.id, auth.user.id);
    return c.json({ data: report });
  });

  app.get("/api/talent/jobs", async (c) => {
    const auth = requireTalent(c);
    return c.json({ data: await services.talent.latestRun(auth.organization.id) });
  });

  app.post("/api/talent/jobs/source", async (c) => {
    const auth = requireTalent(c);
    const body: Record<string, unknown> = await readJson(c).catch(() => ({}));
    if (body.scope !== undefined && body.scope !== "vaultio" && body.scope !== "web") {
      throw new HttpError(400, "validation_error", "scope must be \"vaultio\" or \"web\".");
    }
    const scope = body.scope === "web" ? "web" : "vaultio";
    const run = await services.talent.sourceJobs(auth.organization.id, auth.user.id, scope);
    return c.json({ data: run });
  });

  app.get("/api/talent/jobs/:id", async (c) => {
    const auth = requireTalent(c);
    return c.json({ data: await services.talent.getJob(auth.organization.id, c.req.param("id")) });
  });

  app.get("/api/talent/research", async (c) => {
    const auth = requireTalent(c);
    return c.json({ data: await services.talent.listResearch(auth.organization.id) });
  });

  app.get("/api/talent/research/:id", async (c) => {
    const auth = requireTalent(c);
    return c.json({ data: await services.talent.getResearch(auth.organization.id, c.req.param("id")) });
  });

  app.post("/api/talent/research", async (c) => {
    const auth = requireTalent(c);
    const body = await readJson(c);
    const report = await services.talent.researchJob(auth.organization.id, auth.user.id, {
      sourced_job_id: body.sourced_job_id,
      job_id: body.job_id,
    });
    return c.json({ data: report }, 201);
  });

  app.post("/api/talent/research/:id/answers", async (c) => {
    const auth = requireTalent(c);
    const body: Record<string, unknown> = await readJson(c).catch(() => ({}));
    const report = await services.talent.saveResearchAnswers(auth.organization.id, auth.user.id, c.req.param("id"), {
      answers: body.answers,
      skipped: body.skipped,
    });
    return c.json({ data: report });
  });

  app.get("/api/talent/pitches", async (c) => {
    const auth = requireTalent(c);
    return c.json({ data: await services.talent.listPitches(auth.organization.id) });
  });

  app.get("/api/talent/pitches/:id", async (c) => {
    const auth = requireTalent(c);
    return c.json({ data: await services.talent.getPitch(auth.organization.id, c.req.param("id")) });
  });

  app.post("/api/talent/pitches", async (c) => {
    const auth = requireTalent(c);
    const body: Record<string, unknown> = await readJson(c).catch(() => ({}));
    const pitch = await services.talent.draftPitch(auth.organization.id, auth.user.id, {
      research_report_id: body.research_report_id,
      sourced_job_id: body.sourced_job_id,
      timezone_offset_minutes: body.timezone_offset_minutes,
    });
    return c.json({ data: pitch }, 201);
  });

  app.patch("/api/talent/pitches/:id", async (c) => {
    const auth = requireTalent(c);
    const body = await readJson(c);
    const pitch = await services.talent.updatePitch(auth.organization.id, auth.user.id, c.req.param("id"), body);
    return c.json({ data: pitch });
  });

  app.post("/api/talent/pitches/:id/approve", async (c) => {
    const auth = requireTalent(c);
    const pitch = await services.talent.approvePitch(auth.organization.id, auth.user.id, c.req.param("id"));
    return c.json({ data: pitch });
  });

  app.post("/api/talent/pitches/:id/request-changes", async (c) => {
    const auth = requireTalent(c);
    const body = await readJson(c);
    const pitch = await services.talent.requestPitchChanges(auth.organization.id, auth.user.id, c.req.param("id"), body.feedback);
    return c.json({ data: pitch });
  });

  app.get("/api/talent/pitches/:id/export", async (c) => {
    const auth = requireTalent(c);
    const exported = await services.talent.exportPitch(auth.organization.id, auth.user.id, c.req.param("id"), c.req.query("format") ?? "text");
    return c.json({ data: exported });
  });

  // ---------------------------------------------------------------------------
  // Autonomous work: shared opportunities, weekly focus, morning briefs
  // ---------------------------------------------------------------------------
  app.get("/api/talent/opportunities", async (c) => {
    const auth = requireTalent(c);
    return c.json({ data: await services.talent.listOpportunities(auth.organization.id) });
  });

  app.post("/api/talent/opportunities/:id/research", async (c) => {
    const auth = requireTalent(c);
    const report = await services.talent.researchOpportunity(auth.organization.id, auth.user.id, c.req.param("id"));
    return c.json({ data: report }, 201);
  });

  app.get("/api/talent/focus", async (c) => {
    const auth = requireTalent(c);
    const generate = c.req.query("generate") === "1" || c.req.query("generate") === "true";
    const offsetRaw = c.req.query("tz_offset");
    const offset = offsetRaw !== undefined ? Number(offsetRaw) : undefined;
    const focus = await services.talent.getWeeklyFocus(auth.organization.id, auth.user.id, {
      generate,
      ...(offset !== undefined && Number.isFinite(offset) ? { timezone_offset_minutes: offset } : {}),
    });
    return c.json({ data: focus });
  });

  app.post("/api/talent/focus/propose", async (c) => {
    const auth = requireTalent(c);
    const body: Record<string, unknown> = await readJson(c).catch(() => ({}));
    const focus = await services.talent.ensureWeeklyFocus(auth.organization.id, auth.user.id, {
      timezone_offset_minutes: body.timezone_offset_minutes,
    });
    return c.json({ data: focus });
  });

  app.post("/api/talent/focus/confirm", async (c) => {
    const auth = requireTalent(c);
    const body: Record<string, unknown> = await readJson(c).catch(() => ({}));
    const focus = await services.talent.confirmWeeklyFocus(auth.organization.id, auth.user.id, {
      timezone_offset_minutes: body.timezone_offset_minutes,
    });
    return c.json({ data: focus });
  });

  app.post("/api/talent/focus/replace", async (c) => {
    const auth = requireTalent(c);
    const body: Record<string, unknown> = await readJson(c).catch(() => ({}));
    const focus = await services.talent.replaceFocusCompany(
      auth.organization.id,
      auth.user.id,
      body.position,
      { sourced_job_id: body.sourced_job_id, job_id: body.job_id, opportunity_id: body.opportunity_id },
      { timezone_offset_minutes: body.timezone_offset_minutes },
    );
    return c.json({ data: focus });
  });

  app.get("/api/briefs", async (c) => {
    const auth = c.get("auth");
    return c.json({ data: await services.briefs.list(auth.organization.id, auth.user.id) });
  });

  app.post("/api/briefs/run", async (c) => {
    const auth = c.get("auth");
    const result = await services.briefs.runForUser({ organizationId: auth.organization.id, userId: auth.user.id });
    return c.json({ data: result });
  });

  app.put("/api/preferences/timezone", async (c) => {
    const auth = c.get("auth");
    const body = await readJson(c);
    const offset = await updateTimezoneOffset(db, auth.user.id, body.timezone_offset_minutes);
    await services.schedules.ensureMorningBrief(auth.organization.id, auth.user.id, offset);
    return c.json({ data: { timezone_offset_minutes: offset } });
  });

  // ---------------------------------------------------------------------------
  // Schedules, activity, and "Xeera's computer"
  // ---------------------------------------------------------------------------
  app.get("/api/schedules", async (c) => {
    const auth = c.get("auth");
    return c.json({ data: await services.schedules.list(auth.organization.id, auth.user.id) });
  });

  app.post("/api/schedules", async (c) => {
    const auth = c.get("auth");
    const body = await readJson(c);
    const schedule = await services.schedules.create(auth.organization.id, auth.user.id, body);
    return c.json({ data: schedule }, 201);
  });

  app.patch("/api/schedules/:id", async (c) => {
    const auth = c.get("auth");
    const body = await readJson(c);
    const schedule = await services.schedules.update(auth.organization.id, auth.user.id, c.req.param("id"), body);
    return c.json({ data: schedule });
  });

  app.delete("/api/schedules/:id", async (c) => {
    const auth = c.get("auth");
    return c.json({ data: await services.schedules.delete(auth.organization.id, auth.user.id, c.req.param("id")) });
  });

  app.post("/api/schedules/:id/run", async (c) => {
    const auth = c.get("auth");
    const schedule = await services.schedules.runNow(auth.organization.id, auth.user.id, c.req.param("id"));
    return c.json({ data: schedule });
  });

  app.get("/api/activity", async (c) => {
    const auth = c.get("auth");
    const limitRaw = Number(c.req.query("limit") ?? 50);
    const limit = Number.isFinite(limitRaw) ? Math.min(200, Math.max(1, Math.floor(limitRaw))) : 50;
    return c.json({ data: await services.activity.list(auth.organization.id, limit) });
  });

  app.get("/api/computer", async (c) => {
    const auth = c.get("auth");
    return c.json({ data: await services.talent.getComputerSnapshot(auth.organization.id, auth.accountType) });
  });

  // ---------------------------------------------------------------------------
  // Audit ledger
  // ---------------------------------------------------------------------------
  app.get("/api/ledger", async (c) => {
    const auth = c.get("auth");
    const orgId = auth.organization.id;
    const missionId = c.req.query("mission_id") || null;
    const limitRaw = Number(c.req.query("limit") ?? 100);
    const limit = Number.isFinite(limitRaw) ? Math.min(200, Math.max(1, Math.floor(limitRaw))) : 100;
    const rows = missionId
      ? await db.all<Record<string, any>>(
          `SELECT l.*, COALESCE(u.display_name, u.email) AS actor_name FROM action_ledger l
           LEFT JOIN users u ON u.id = l.actor_id
           WHERE l.organization_id = ? AND l.mission_id = ? ORDER BY l.created_at DESC, l.rowid DESC LIMIT ?`,
          orgId,
          missionId,
          limit,
        )
      : await db.all<Record<string, any>>(
          `SELECT l.*, COALESCE(u.display_name, u.email) AS actor_name FROM action_ledger l
           LEFT JOIN users u ON u.id = l.actor_id
           WHERE l.organization_id = ? ORDER BY l.created_at DESC, l.rowid DESC LIMIT ?`,
          orgId,
          limit,
        );
    const entries: LedgerEntryView[] = rows.map((row) => ({
      id: row.id,
      organization_id: row.organization_id,
      mission_id: row.mission_id,
      actor_type: row.actor_type,
      actor_id: row.actor_id,
      actor_name: row.actor_name ?? null,
      action: row.action,
      target_type: row.target_type,
      target_id: row.target_id,
      status: row.status,
      explanation: row.explanation,
      evidence: parseJson(row.evidence, {}),
      created_at: row.created_at,
    }));
    return c.json({ data: entries });
  });

  // ---------------------------------------------------------------------------
  // Errors and static SPA
  // ---------------------------------------------------------------------------
  app.onError((error) => {
    const { status, body } = errorPayload(error);
    return new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
    });
  });

  app.notFound((c) => {
    if (c.req.path.startsWith("/api/") || c.req.path === "/api") {
      return c.json({ error: { code: "not_found", message: "Endpoint not found." } }, 404);
    }
    // Static assets and the SPA are served by the Cloudflare Worker assets layer
    // in production and by src/server/index.ts on Node. createApp() is API-only.
    return c.text("Xeera API is running.", 200);
  });

  return app;
}

export type { ApprovalView, MessageAction };
