import crypto from "node:crypto";
import { ALL_SCOPES, TALENT_SCOPES, type AccountType } from "../../shared/domain";
import type { ActivityLog } from "../activity";
import { startSessionForUser } from "../auth";
import type { ChatService } from "../chat/service";
import type { XeeraConfig } from "../config";
import { decryptSecret, encryptSecret, hashPassword, newId, nowIso, randomToken, sha256Hex } from "../crypto";
import { parseJson, type XeeraDb } from "../db";
import { IntegrationError, type IntegrationStore } from "../integrations/store";
import {
  detectAudience,
  detectRole,
  generateDiscoveryReply,
  type DiscoveryIntent,
  type DiscoveryTurn,
} from "../model/discovery";
import { exchangeOAuthCode, VaultioApiError, VaultioSchemaError } from "../vaultio/client";

export const DISCOVERY_COOKIE = "xeera_discovery";
export const DISCOVERY_COOKIE_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;

const OAUTH_CLIENT_ID = "xeera";
const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export const DISCOVERY_GREETING =
  "Hey - I'm Xeera, your AI work partner from Vaultio. Before we set anything up: are you looking for your next role, or are you hiring for a team?";

export class DiscoveryError extends Error {
  code: string;
  status: number;
  details?: unknown;
  constructor(code: string, message: string, status = 400, details?: unknown) {
    super(message);
    this.name = "DiscoveryError";
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

interface DiscoverySessionRow {
  id: string;
  device_hash: string;
  ip_hash: string;
  intent: string | Record<string, unknown>;
  converted_user_id: string | null;
  converted_at: string | null;
  created_at: string;
  updated_at: string;
}

interface DiscoveryMessageRow {
  id: string;
  session_id: string;
  role: "user" | "assistant";
  content: string;
  metadata: string | Record<string, unknown>;
  ip_hash?: string;
  created_at: string;
}

interface DiscoveryOAuthStateRow {
  state_hash: string;
  discovery_session_id: string;
  verifier_ciphertext: string;
  redirect_uri: string;
  scopes: string | string[];
  expires_at: string;
  created_at: string;
}

interface UserRow {
  id: string;
  email: string;
  display_name: string | null;
}

export interface DiscoveryMessageView {
  id: string;
  role: "user" | "assistant";
  content: string;
  metadata: Record<string, unknown>;
  created_at: string;
}

export interface DiscoverySessionView {
  messages: DiscoveryMessageView[];
  remaining: number;
  limit: number;
  window_hours: number;
  limit_reached: boolean;
  resets_at: string | null;
  connect: { show: boolean; reason: "ready" | "limit" | null };
}

export interface DiscoveryOAuthStartResult {
  authorize_url: string;
  signup_url: string;
  signin_url: string;
  expires_at: string;
}

export type DiscoveryOAuthCallbackResult =
  | { handled: false }
  | { handled: true; redirect_url: string; session_token?: string };

interface UsageSnapshot {
  deviceCount: number;
  ipCount: number;
  remaining: number;
  resetsAt: string | null;
}

function toMessageView(row: DiscoveryMessageRow): DiscoveryMessageView {
  return {
    id: row.id,
    role: row.role,
    content: row.content,
    metadata: parseJson<Record<string, unknown>>(row.metadata, {}),
    created_at: row.created_at,
  };
}

function toIntent(row: DiscoverySessionRow): DiscoveryIntent {
  return parseJson<DiscoveryIntent>(row.intent, {});
}

/**
 * Anonymous discovery chat that runs before a Vaultio account is connected.
 *
 * - Sessions are keyed by a signed device cookie (only its hash is stored) and
 *   every message also records a hashed IP.
 * - The message allowance (default 25 user messages) is a rolling window
 *   enforced from stored user messages per device AND per IP, so clearing the
 *   cookie does not reset the limit.
 * - The conversation is conversation-only: no Vaultio data, tools or external
 *   side effects happen until the visitor connects Vaultio through OAuth, at
 *   which point the Xeera account is provisioned from the grant and the
 *   conversation is imported into the new workspace.
 */
export class DiscoveryService {
  constructor(
    private readonly db: XeeraDb,
    private readonly config: XeeraConfig,
    private readonly masterKey: Buffer,
    private readonly integrations: IntegrationStore,
    private readonly chat: ChatService,
    private readonly activity: ActivityLog,
  ) {}

  private get limit(): number {
    return this.config.discovery.messageLimit;
  }

  private get windowMs(): number {
    return this.config.discovery.windowHours * 60 * 60 * 1000;
  }

  private ipHash(ip: string): string {
    return sha256Hex(`ip:${ip || "unknown"}`);
  }

  private deviceHash(token: string): string {
    return sha256Hex(`device:${token}`);
  }

  private async resolveSession(input: { deviceToken: string | null; ip: string }): Promise<{ session: DiscoverySessionRow; newDeviceToken: string | null }> {
    const ipHash = this.ipHash(input.ip);
    if (input.deviceToken) {
      const existing = await this.db.get<DiscoverySessionRow>(
        `SELECT * FROM discovery_sessions WHERE device_hash = ?`,
        this.deviceHash(input.deviceToken),
      );
      if (existing) {
        if (existing.ip_hash !== ipHash) {
          await this.db.run(`UPDATE discovery_sessions SET ip_hash = ? WHERE id = ?`, ipHash, existing.id);
          existing.ip_hash = ipHash;
        }
        return { session: existing, newDeviceToken: null };
      }
    }
    const token = randomToken(32);
    const id = newId();
    const createdAt = nowIso();
    await this.db.transaction(async () => {
      await this.db.run(
        `INSERT INTO discovery_sessions (id, device_hash, ip_hash, intent, created_at, updated_at) VALUES (?, ?, ?, '{}', ?, ?)`,
        id,
        this.deviceHash(token),
        ipHash,
        createdAt,
        createdAt,
      );
      await this.db.run(
        `INSERT INTO discovery_messages (id, session_id, role, content, metadata, ip_hash, created_at) VALUES (?, ?, 'assistant', ?, ?, ?, ?)`,
        newId(),
        id,
        DISCOVERY_GREETING,
        JSON.stringify({ source: "system", greeting: true }),
        "",
        createdAt,
      );
    });
    const session: DiscoverySessionRow = {
      id,
      device_hash: this.deviceHash(token),
      ip_hash: ipHash,
      intent: "{}",
      converted_user_id: null,
      converted_at: null,
      created_at: createdAt,
      updated_at: createdAt,
    };
    return { session, newDeviceToken: token };
  }

  private async messagesFor(sessionId: string): Promise<DiscoveryMessageRow[]> {
    return this.db.all<DiscoveryMessageRow>(
      `SELECT * FROM discovery_messages WHERE session_id = ? ORDER BY created_at, rowid`,
      sessionId,
    );
  }

  private async usage(deviceHash: string, ipHash: string): Promise<UsageSnapshot> {
    const windowStart = new Date(Date.now() - this.windowMs).toISOString();
    const device = await this.db.get<{ count: number | string; oldest: string | null }>(
      `SELECT COUNT(*) AS count, MIN(m.created_at) AS oldest
       FROM discovery_messages m JOIN discovery_sessions s ON s.id = m.session_id
       WHERE m.role = 'user' AND m.created_at > ? AND s.device_hash = ?`,
      windowStart,
      deviceHash,
    );
    const ip = await this.db.get<{ count: number | string; oldest: string | null }>(
      `SELECT COUNT(*) AS count, MIN(created_at) AS oldest
       FROM discovery_messages
       WHERE role = 'user' AND created_at > ? AND ip_hash = ?`,
      windowStart,
      ipHash,
    );
    const deviceCount = Number(device?.count ?? 0);
    const ipCount = Number(ip?.count ?? 0);
    const used = Math.max(deviceCount, ipCount);
    const oldestCandidates = [device?.oldest, ip?.oldest].filter((value): value is string => typeof value === "string" && value.length > 0);
    const oldestMs = oldestCandidates.map((value) => Date.parse(value)).filter((value) => Number.isFinite(value));
    const resetsAt = oldestMs.length ? new Date(Math.min(...oldestMs) + this.windowMs).toISOString() : null;
    return {
      deviceCount,
      ipCount,
      remaining: Math.max(0, this.limit - used),
      resetsAt,
    };
  }

  private async buildView(session: DiscoverySessionRow, usage: UsageSnapshot): Promise<DiscoverySessionView> {
    const rows = await this.messagesFor(session.id);
    const userMessages = rows.filter((row) => row.role === "user").length;
    const audienceKnown = Boolean(toIntent(session).audience);
    const limitReached = usage.remaining <= 0;
    const ready = limitReached || userMessages >= 2 || audienceKnown;
    return {
      messages: rows.map(toMessageView),
      remaining: usage.remaining,
      limit: this.limit,
      window_hours: this.config.discovery.windowHours,
      limit_reached: limitReached,
      resets_at: usage.resetsAt,
      connect: {
        show: ready,
        reason: limitReached ? "limit" : ready ? "ready" : null,
      },
    };
  }

  async sessionView(input: { deviceToken: string | null; ip: string }): Promise<{ view: DiscoverySessionView; newDeviceToken: string | null }> {
    const { session, newDeviceToken } = await this.resolveSession(input);
    const usage = await this.usage(session.device_hash, this.ipHash(input.ip));
    return { view: await this.buildView(session, usage), newDeviceToken };
  }

  async postMessage(input: {
    deviceToken: string | null;
    ip: string;
    content: unknown;
    clientMessageId?: unknown;
  }): Promise<{ view: DiscoverySessionView; newDeviceToken: string | null }> {
    const content = typeof input.content === "string" ? input.content.trim() : "";
    if (!content) throw new DiscoveryError("validation_error", "Write a message first.", 400);
    if (content.length > this.config.discovery.maxMessageChars) {
      throw new DiscoveryError("validation_error", `Messages can be up to ${this.config.discovery.maxMessageChars} characters.`, 400);
    }
    const clientMessageId = typeof input.clientMessageId === "string" && input.clientMessageId.length <= 100 ? input.clientMessageId : null;

    const { session, newDeviceToken } = await this.resolveSession({ deviceToken: input.deviceToken, ip: input.ip });
    const ipHash = this.ipHash(input.ip);
    const before = await this.usage(session.device_hash, ipHash);
    if (before.remaining <= 0) {
      throw new DiscoveryError(
        "discovery_limit_reached",
        "You've reached the discovery message limit for now. Connect Vaultio or create an account to keep going - your conversation carries over.",
        429,
        { limit: this.limit, window_hours: this.config.discovery.windowHours, resets_at: before.resetsAt },
      );
    }

    const timestamp = nowIso();
    const userMessageId = newId();
    const intent = toIntent(session);
    const audience = detectAudience(content);
    if (audience) intent.audience = audience;
    const role = detectRole(content);
    if (role) intent.role = role;
    intent.updated_at = timestamp;

    await this.db.transaction(async () => {
      await this.db.run(
        `INSERT INTO discovery_messages (id, session_id, role, content, metadata, ip_hash, created_at) VALUES (?, ?, 'user', ?, ?, ?, ?)`,
        userMessageId,
        session.id,
        content,
        JSON.stringify(clientMessageId ? { client_message_id: clientMessageId } : {}),
        ipHash,
        timestamp,
      );
      await this.db.run(
        `UPDATE discovery_sessions SET intent = ?, ip_hash = ?, updated_at = ? WHERE id = ?`,
        JSON.stringify(intent),
        ipHash,
        timestamp,
        session.id,
      );
    });

    const historyRows = await this.messagesFor(session.id);
    const history: DiscoveryTurn[] = historyRows.map((row) => ({ role: row.role, content: row.content }));
    const userMessageCount = historyRows.filter((row) => row.role === "user").length;
    const afterInsert = await this.usage(session.device_hash, ipHash);

    const reply = await generateDiscoveryReply({
      config: this.config,
      history,
      intent,
      userMessageCount,
      remaining: afterInsert.remaining,
      limit: this.limit,
    });

    await this.db.run(
      `INSERT INTO discovery_messages (id, session_id, role, content, metadata, ip_hash, created_at) VALUES (?, ?, 'assistant', ?, ?, '', ?)`,
      newId(),
      session.id,
      reply.text,
      JSON.stringify({ source: reply.source }),
      nowIso(),
    );

    const updatedSession: DiscoverySessionRow = { ...session, intent: JSON.stringify(intent), ip_hash: ipHash, updated_at: timestamp };
    const finalUsage = await this.usage(session.device_hash, ipHash);
    return { view: await this.buildView(updatedSession, finalUsage), newDeviceToken };
  }

  async startOAuth(input: { deviceToken: string | null; ip: string }): Promise<DiscoveryOAuthStartResult> {
    const { session } = await this.resolveSession({ deviceToken: input.deviceToken, ip: input.ip });
    const state = randomToken(32);
    const verifier = randomToken(48);
    const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
    const redirectUri = this.config.oauthRedirectUri;
    // Request every scope the client supports; Vaultio filters to the scopes
    // that apply to whichever account (company or talent) the user approves.
    const scopes = [...new Set<string>([...ALL_SCOPES, ...TALENT_SCOPES])];
    const createdAt = nowIso();
    const expiresAt = new Date(Date.now() + OAUTH_STATE_TTL_MS).toISOString();

    let authorizeUrl: URL;
    try {
      authorizeUrl = new URL(this.config.vaultioOAuthAuthorizeUrl);
    } catch {
      throw new DiscoveryError("oauth_misconfigured", "The Vaultio OAuth authorize URL is not valid.", 500);
    }
    authorizeUrl.searchParams.set("client_id", OAUTH_CLIENT_ID);
    authorizeUrl.searchParams.set("redirect_uri", redirectUri);
    authorizeUrl.searchParams.set("response_type", "code");
    authorizeUrl.searchParams.set("code_challenge", challenge);
    authorizeUrl.searchParams.set("code_challenge_method", "S256");
    authorizeUrl.searchParams.set("state", state);
    authorizeUrl.searchParams.set("scope", scopes.join(" "));

    await this.db.transaction(async () => {
      await this.db.run(`DELETE FROM discovery_oauth_states WHERE expires_at <= ?`, createdAt);
      await this.db.run(
        `INSERT INTO discovery_oauth_states (state_hash, discovery_session_id, verifier_ciphertext, redirect_uri, scopes, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        sha256Hex(state),
        session.id,
        encryptSecret(verifier, this.masterKey),
        redirectUri,
        JSON.stringify(scopes),
        expiresAt,
        createdAt,
      );
    });

    const authorize = authorizeUrl.toString();
    const connectTarget = `${authorizeUrl.pathname}${authorizeUrl.search}`;
    const base = this.config.vaultioAppBaseUrl.replace(/\/+$/, "");
    return {
      authorize_url: authorize,
      signup_url: `${base}/auth?mode=signup&redirect=${encodeURIComponent(connectTarget)}`,
      signin_url: `${base}/auth?redirect=${encodeURIComponent(connectTarget)}`,
      expires_at: expiresAt,
    };
  }

  /**
   * Complete a Vaultio OAuth callback that belongs to a discovery session.
   * Returns { handled: false } when the state is not a discovery state so the
   * signed-in integration flow can handle it instead.
   */
  async completeOAuth(input: {
    code?: string | null;
    state?: string | null;
    error?: string | null;
    error_description?: string | null;
  }): Promise<DiscoveryOAuthCallbackResult> {
    const appUrl = (params: Record<string, string>) => {
      const url = new URL(`${this.config.publicUrl.replace(/\/+$/, "")}/`);
      for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
      return url.toString();
    };
    const state = typeof input.state === "string" ? input.state.trim() : "";
    if (!state || state.length > 500) return { handled: false };
    const stateHash = sha256Hex(state);
    const row = await this.db.get<DiscoveryOAuthStateRow>(`SELECT * FROM discovery_oauth_states WHERE state_hash = ?`, stateHash);
    if (!row) return { handled: false };

    const fail = (reason: string): DiscoveryOAuthCallbackResult => ({
      handled: true,
      redirect_url: appUrl({ vaultio: "error", reason }),
    });

    // One-time state: consume before exchanging anything.
    await this.db.run(`DELETE FROM discovery_oauth_states WHERE state_hash = ?`, stateHash);
    if (Date.parse(row.expires_at) <= Date.now()) return fail("state_expired");
    if (input.error) return fail(String(input.error) === "access_denied" ? "access_denied" : "provider_error");
    const code = typeof input.code === "string" ? input.code.trim() : "";
    if (!code || code.length > 500) return fail("missing_code");

    let verifier: string;
    try {
      verifier = decryptSecret(row.verifier_ciphertext, this.masterKey);
    } catch {
      return fail("state_unreadable");
    }

    try {
      const token = await exchangeOAuthCode({
        tokenUrl: `${this.config.vaultioApiBaseUrl.replace(/\/+$/, "")}/oauth/token`,
        code,
        codeVerifier: verifier,
        redirectUri: row.redirect_uri,
        clientId: OAUTH_CLIENT_ID,
      });
      const account = token.account;
      const accountType: AccountType = account.type === "talent" ? "talent" : "company";
      const externalAccountId = accountType === "talent" ? account.talent?.id ?? null : account.organization?.id ?? null;
      if (!externalAccountId) return fail("invalid_account");

      const rawEmail = typeof account.email === "string" ? account.email.trim().toLowerCase() : "";
      const emailIsReal = EMAIL_RE.test(rawEmail) && rawEmail.length <= 254;
      const safeExternal = externalAccountId.toLowerCase().replace(/[^a-z0-9]/g, "");
      const email = emailIsReal ? rawEmail : `${accountType}-${safeExternal}@oauth.xeera.dev`;
      const accountName = accountType === "talent" ? account.talent?.full_name ?? null : account.organization?.name ?? null;
      const displayName = (account.name && account.name.trim()) || accountName || (emailIsReal ? email.split("@")[0] : "Xeera user");
      const orgName = accountType === "talent" ? `${displayName} - Talent` : account.organization?.name?.trim() || "My company";

      const { user, organizationId, created } = await this.provisionWorkspace({
        accountType,
        externalAccountId,
        email,
        displayName,
        orgName,
      });

      await this.integrations.connect(organizationId, user.id, {
        api_key: token.access_token,
        base_url: this.config.vaultioApiBaseUrl,
      });

      await this.importConversation(row.discovery_session_id, organizationId, user.id);

      await this.activity.record({
        organizationId,
        userId: user.id,
        kind: created ? "account.created_from_vaultio" : "account.linked_from_vaultio",
        title: created ? "Account created from Vaultio" : "Vaultio linked to your Xeera account",
        detail: "Vaultio approved the connection during Xeera onboarding.",
        status: "ok",
        refs: { account_type: accountType, external_account_id: externalAccountId },
      });

      const session = await startSessionForUser(this.db, {
        userId: user.id,
        organizationId,
        ttlDays: this.config.sessionTtlDays,
      });
      return {
        handled: true,
        redirect_url: appUrl({ vaultio: "connected", onboarding: "1" }),
        session_token: session.token,
      };
    } catch (error) {
      const integrationCode = error instanceof IntegrationError ? error.code : null;
      const reason =
        error instanceof VaultioApiError
          ? error.code === "invalid_grant"
            ? "token_rejected"
            : error.isTransient
              ? "provider_unavailable"
              : "provider_error"
          : error instanceof VaultioSchemaError
            ? "provider_schema"
            : integrationCode
              ? `integration_${integrationCode}`
              : "connect_failed";
      console.warn(
        "[xeera] discovery oauth failed:",
        reason,
        error instanceof Error ? `${error.name}: ${error.message}` : String(error),
        error instanceof Error ? error.stack?.split("\n").slice(0, 4).join(" | ") : "",
      );
      return fail(reason);
    }
  }

  private async provisionWorkspace(input: {
    accountType: AccountType;
    externalAccountId: string;
    email: string;
    displayName: string;
    orgName: string;
  }): Promise<{ user: UserRow; organizationId: string; created: boolean }> {
    const authSubject = `vaultio:${input.accountType}:${input.externalAccountId}`;
    let user = await this.db.get<UserRow>(`SELECT id, email, display_name FROM users WHERE email = ?`, input.email);
    if (!user) {
      user = await this.db.get<UserRow>(`SELECT id, email, display_name FROM users WHERE auth_subject = ?`, authSubject);
    }
    let created = false;
    if (!user) {
      const userId = newId();
      const createdAt = nowIso();
      // Unusable random password: this account signs in through Vaultio OAuth.
      const passwordHash = hashPassword(randomToken(32));
      await this.db.run(
        `INSERT INTO users (id, auth_subject, email, display_name, password_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
        userId,
        authSubject,
        input.email,
        input.displayName.slice(0, 120),
        passwordHash,
        createdAt,
      );
      user = { id: userId, email: input.email, display_name: input.displayName.slice(0, 120) };
      created = true;
    }

    const memberships = await this.db.all<{ id: string; account_type: string }>(
      `SELECT o.id, o.account_type FROM organization_members m JOIN organizations o ON o.id = m.organization_id
       WHERE m.user_id = ? ORDER BY o.created_at, o.id`,
      user.id,
    );
    const matching = memberships.find((row) => (row.account_type === "talent" ? "talent" : "company") === input.accountType);
    if (matching) return { user, organizationId: matching.id, created };

    const organizationId = newId();
    const createdAt = nowIso();
    const role = input.accountType === "talent" ? "talent" : "owner";
    const organizationName = input.orgName.slice(0, 120) || (input.accountType === "talent" ? `${input.displayName} - Talent` : "My company");
    await this.db.transaction(async () => {
      await this.db.run(
        `INSERT INTO organizations (id, name, account_type, created_at) VALUES (?, ?, ?, ?)`,
        organizationId,
        organizationName,
        input.accountType,
        createdAt,
      );
      await this.db.run(
        `INSERT INTO organization_members (organization_id, user_id, role, created_at) VALUES (?, ?, ?, ?)`,
        organizationId,
        user.id,
        role,
        createdAt,
      );
    });
    return { user, organizationId, created: true };
  }

  private async importConversation(discoverySessionId: string, organizationId: string, userId: string): Promise<void> {
    const session = await this.db.get<DiscoverySessionRow>(`SELECT * FROM discovery_sessions WHERE id = ?`, discoverySessionId);
    if (!session || session.converted_user_id) return;
    const rows = await this.messagesFor(discoverySessionId);
    const now = nowIso();
    const conversationId = newId();
    const first = rows[0];
    const firstUser = rows.find((row) => row.role === "user");
    const title = firstUser ? firstUser.content.replace(/\s+/g, " ").trim().slice(0, 80) : "Getting started with Xeera";
    await this.db.transaction(async () => {
      await this.db.run(
        `INSERT INTO conversations (id, organization_id, user_id, channel, title, created_at, updated_at) VALUES (?, ?, ?, 'web', ?, ?, ?)`,
        conversationId,
        organizationId,
        userId,
        title || "Getting started with Xeera",
        first?.created_at ?? now,
        now,
      );
      for (const row of rows) {
        const metadata = parseJson<Record<string, unknown>>(row.metadata, {});
        await this.db.run(
          `INSERT INTO messages (id, conversation_id, role, content, metadata, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
          newId(),
          conversationId,
          row.role,
          row.content,
          JSON.stringify({ ...metadata, imported_from: "discovery" }),
          row.created_at,
        );
      }
      await this.db.run(
        `UPDATE discovery_sessions SET converted_user_id = ?, converted_at = ?, updated_at = ? WHERE id = ?`,
        userId,
        now,
        now,
        discoverySessionId,
      );
    });
    await this.chat.onboardingHandoff(organizationId, userId, conversationId);
  }
}
