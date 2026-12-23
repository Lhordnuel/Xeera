import crypto from "node:crypto";
import type { AccountType, AnyScope, IntegrationView, Scope, TalentScope } from "../../shared/domain";
import { ALL_SCOPES, READ_SCOPES, TALENT_SCOPES } from "../../shared/domain";
import type { XeeraConfig } from "../config";
import { decryptSecret, encryptSecret, newId, nowIso, randomToken, sha256Hex } from "../crypto";
import type { XeeraDb } from "../db";
import { parseJson } from "../db";
import { exchangeOAuthCode, VaultioApiError, VaultioClient, VaultioSchemaError } from "../vaultio/client";

const KEY_PATTERN = /^vltio_live_[0-9a-f]{48}$/;
const OAUTH_CLIENT_ID = "xeera";
const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;

export class IntegrationError extends Error {
  code: string;
  status: number;
  details?: unknown;
  constructor(code: string, message: string, status = 400, details?: unknown) {
    super(message);
    this.name = "IntegrationError";
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

export interface IntegrationRow {
  id: string;
  organization_id: string;
  provider: string;
  account_type: AccountType;
  external_account_id: string | null;
  external_account_name: string | null;
  base_url: string | null;
  credential_ref: string;
  scopes: string;
  status: "active" | "reauthorization_required" | "revoked" | "error";
  key_fingerprint: string | null;
  last_verified_at: string | null;
  last_error: string | null;
  last_error_code: string | null;
  connected_by: string | null;
  created_at: string;
  updated_at: string;
}

interface OAuthStateRow {
  state_hash: string;
  organization_id: string;
  user_id: string;
  account_type: AccountType;
  verifier_ciphertext: string;
  redirect_uri: string;
  scopes: string;
  expires_at: string;
  created_at: string;
}

export interface OAuthStartResult {
  authorize_url: string;
  state: string;
  expires_at: string;
  redirect_uri: string;
  account_type: AccountType;
  scopes: string[];
}

export interface OAuthCallbackResult {
  ok: boolean;
  redirect_url: string;
  organization_id?: string;
  account_type?: AccountType;
  error_code?: string;
  error_message?: string;
}

function normalizeAccountType(value: unknown): AccountType {
  return value === "talent" ? "talent" : "company";
}

function vaultioAccountType(me: { account_type?: string | null }): "organization" | "talent" {
  return me.account_type === "talent" ? "talent" : "organization";
}

function normalizeBaseUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new IntegrationError("invalid_base_url", "The Vaultio API base URL is not a valid URL.");
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
    throw new IntegrationError("invalid_base_url", "The Vaultio API base URL must use HTTPS.");
  }
  url.hash = "";
  url.search = "";
  return url.toString().replace(/\/+$/, "");
}

function fingerprint(key: string): string {
  return `${key.slice(0, 18)}…${key.slice(-4)}`;
}

function grantedScopes(accountType: AccountType, raw: readonly string[]): AnyScope[] {
  const allowed: readonly string[] = accountType === "talent" ? TALENT_SCOPES : ALL_SCOPES;
  return raw.filter((scope): scope is AnyScope => allowed.includes(scope));
}

function requiredScopes(accountType: AccountType): readonly (Scope | TalentScope)[] {
  return accountType === "talent" ? TALENT_SCOPES : READ_SCOPES;
}

export function integrationView(row: IntegrationRow): IntegrationView {
  return {
    id: row.id,
    provider: "vaultio",
    account_type: normalizeAccountType(row.account_type),
    status: row.status,
    external_account_id: row.external_account_id,
    external_account_name: row.external_account_name,
    base_url: row.base_url,
    scopes: parseJson<string[]>(row.scopes, []),
    key_fingerprint: row.key_fingerprint,
    credential_ref: row.credential_ref,
    connected_by: row.connected_by,
    connected_at: row.created_at,
    last_verified_at: row.last_verified_at,
    last_error: row.last_error,
    last_error_code: row.last_error_code,
  };
}

export class IntegrationStore {
  constructor(
    private readonly db: XeeraDb,
    private readonly config: XeeraConfig,
    private readonly masterKey: Buffer,
  ) {}

  async workspaceAccountType(organizationId: string): Promise<AccountType> {
    const row = await this.db.get<{ account_type: string }>(`SELECT account_type FROM organizations WHERE id = ?`, organizationId);
    if (!row) throw new IntegrationError("workspace_missing", "Workspace not found.", 404);
    return normalizeAccountType(row.account_type);
  }

  async get(organizationId: string): Promise<IntegrationView | null> {
    const row = await this.row(organizationId);
    return row ? integrationView(row) : null;
  }

  async row(organizationId: string): Promise<IntegrationRow | undefined> {
    return this.db.get<IntegrationRow>(
      `SELECT * FROM integrations WHERE organization_id = ? AND provider = 'vaultio'`,
      organizationId,
    );
  }

  async connect(organizationId: string, userId: string, input: { api_key?: unknown; base_url?: unknown }): Promise<IntegrationView> {
    const apiKey = typeof input.api_key === "string" ? input.api_key.trim() : "";
    if (!KEY_PATTERN.test(apiKey)) {
      throw new IntegrationError(
        "invalid_api_key",
        "Enter a Vaultio API key in the format vltio_live_ followed by 48 hexadecimal characters.",
      );
    }
    const configuredBase = normalizeBaseUrl(this.config.vaultioApiBaseUrl);
    let baseUrl = configuredBase;
    if (typeof input.base_url === "string" && input.base_url.trim()) {
      const requested = normalizeBaseUrl(input.base_url.trim());
      const local = ["localhost", "127.0.0.1", "127.0.0.1", "[::1]"].includes(new URL(requested).hostname);
      const sameOrigin = new URL(requested).origin === new URL(configuredBase).origin;
      // Never let a user point the server (and its bearer key probe) at an
      // arbitrary host; only the configured Vaultio origin, or localhost in
      // non-production for tests/development.
      if (!sameOrigin && !(local && this.config.nodeEnv !== "production")) {
        throw new IntegrationError("invalid_base_url", "Custom Vaultio API base URLs are not allowed. Use the configured Vaultio API.");
      }
      baseUrl = requested;
    }
    const workspaceType = await this.workspaceAccountType(organizationId);

    const probe = new VaultioClient({ baseUrl, apiKey, maxRetries: 1, timeoutMs: 15_000 });
    let me;
    try {
      me = await probe.me();
    } catch (error) {
      throw this.mapProbeError(error);
    }
    const keyType = vaultioAccountType(me);
    if ((workspaceType === "talent") !== (keyType === "talent")) {
      throw new IntegrationError(
        "account_type_mismatch",
        workspaceType === "talent"
          ? "This is a company (organisation) key. A talent workspace needs a personal Vaultio talent key issued from your Vaultio profile settings."
          : "This is a Vaultio talent key. Company workspaces connect with an organisation-scoped key issued by a Vaultio organisation owner or admin.",
        422,
        { workspace_account_type: workspaceType, key_account_type: keyType === "talent" ? "talent" : "company" },
      );
    }

    let externalAccountId: string;
    let externalAccountName: string;
    if (workspaceType === "talent") {
      if (!me.talent_profile?.id) {
        throw new IntegrationError(
          "talent_profile_required",
          "This Vaultio key is not scoped to a Vaultio talent profile. Connect a talent key from your Vaultio profile settings.",
          422,
        );
      }
      externalAccountId = me.talent_profile.id;
      externalAccountName = me.talent_profile.full_name?.trim() || "Vaultio talent account";
    } else {
      if (!me.organization) {
        throw new IntegrationError(
          "organization_required",
          "This Vaultio key is not scoped to a single organisation. Issue an organisation-scoped key.",
          422,
        );
      }
      externalAccountId = me.organization.id;
      externalAccountName = me.organization.name;
    }

    const granted = grantedScopes(workspaceType, me.scopes);
    const missing = requiredScopes(workspaceType).filter((scope) => !granted.includes(scope));
    if (missing.length) {
      const list = missing.join(", ");
      throw new IntegrationError(
        "insufficient_scopes",
        workspaceType === "talent"
          ? `This key is missing required talent scopes: ${list}. Issue a new Vaultio talent key with profile, evidence and jobs read access.`
          : `This key is missing required read scopes: ${list}. Issue a new key with roles, applicants, candidates and evidence read access.`,
        422,
        { missing_scopes: missing, account_type: workspaceType },
      );
    }

    const timestamp = nowIso();
    const existing = await this.row(organizationId);
    const id = existing?.id ?? newId();
    const credentialRef = existing?.credential_ref ?? `vaultio://integrations/${id}/api-key`;
    const ciphertext = encryptSecret(apiKey, this.masterKey);

    await this.db.transaction(async () => {
      if (existing) {
        await this.db.run(
          `UPDATE integrations SET account_type = ?, external_account_id = ?, external_account_name = ?, base_url = ?, credential_ref = ?, scopes = ?,
             status = 'active', key_fingerprint = ?, last_verified_at = ?, last_error = NULL, last_error_code = NULL,
             connected_by = ?, updated_at = ? WHERE id = ? AND organization_id = ?`,
          workspaceType,
          externalAccountId,
          externalAccountName,
          baseUrl,
          credentialRef,
          JSON.stringify(granted),
          fingerprint(apiKey),
          timestamp,
          userId,
          timestamp,
          id,
          organizationId,
        );
      } else {
        await this.db.run(
          `INSERT INTO integrations (id, organization_id, provider, account_type, external_account_id, external_account_name, base_url,
             credential_ref, scopes, status, key_fingerprint, last_verified_at, connected_by, created_at, updated_at)
           VALUES (?, ?, 'vaultio', ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?)`,
          id,
          organizationId,
          workspaceType,
          externalAccountId,
          externalAccountName,
          baseUrl,
          credentialRef,
          JSON.stringify(granted),
          fingerprint(apiKey),
          timestamp,
          userId,
          timestamp,
          timestamp,
        );
      }
      await this.db.run(
        `INSERT INTO integration_secrets (id, integration_id, ciphertext, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(integration_id) DO UPDATE SET ciphertext = excluded.ciphertext, updated_at = excluded.updated_at`,
        newId(),
        id,
        ciphertext,
        timestamp,
        timestamp,
      );
      await this.audit(organizationId, userId, "integration.connected", "integration", id, "succeeded", {
        account_type: workspaceType,
        external_account_id: externalAccountId,
        external_account_name: externalAccountName,
        scopes: granted,
        key_fingerprint: fingerprint(apiKey),
      });
    });

    return (await this.get(organizationId))!;
  }

  async verify(organizationId: string, userId: string): Promise<IntegrationView> {
    const row = await this.row(organizationId);
    if (!row) throw new IntegrationError("integration_missing", "Connect Vaultio before verifying the connection.", 404);
    if (row.status === "revoked") {
      throw new IntegrationError("integration_revoked", "The Vaultio connection has been revoked. Connect again.", 409);
    }
    const workspaceType = normalizeAccountType(row.account_type);
    const apiKey = await this.decrypt(row);
    const probe = new VaultioClient({
      baseUrl: row.base_url ?? this.config.vaultioApiBaseUrl,
      apiKey,
      organizationId: workspaceType === "talent" ? null : row.external_account_id,
      maxRetries: 0,
      timeoutMs: 15_000,
    });
    let me;
    try {
      me = await probe.me();
    } catch (error) {
      if (error instanceof VaultioApiError && error.status === 401) {
        await this.markReauthorizationRequired(row.id, "invalid_credentials", "Vaultio rejected the stored API key.");
        throw new IntegrationError(
          "invalid_credentials",
          "Vaultio rejected the stored key. Reconnect with a new API key.",
          409,
        );
      }
      throw this.mapProbeError(error);
    }
    const keyType = vaultioAccountType(me);
    if ((workspaceType === "talent") !== (keyType === "talent")) {
      await this.markReauthorizationRequired(row.id, "account_type_mismatch", "The stored key no longer matches this workspace type.");
      throw new IntegrationError(
        "account_type_mismatch",
        "The stored Vaultio key is for a different account type. Reconnect with the right key for this workspace.",
        409,
      );
    }
    const scopes = grantedScopes(workspaceType, me.scopes);
    const externalAccountId = workspaceType === "talent"
      ? me.talent_profile?.id ?? row.external_account_id
      : me.organization?.id ?? row.external_account_id;
    const externalAccountName = workspaceType === "talent"
      ? me.talent_profile?.full_name?.trim() || row.external_account_name
      : me.organization?.name ?? row.external_account_name;
    const timestamp = nowIso();
    await this.db.transaction(async () => {
      await this.db.run(
        `UPDATE integrations SET status = 'active', scopes = ?, external_account_id = ?, external_account_name = ?,
           last_verified_at = ?, last_error = NULL, last_error_code = NULL, updated_at = ? WHERE id = ?`,
        JSON.stringify(scopes),
        externalAccountId,
        externalAccountName,
        timestamp,
        timestamp,
        row.id,
      );
      await this.audit(organizationId, userId, "integration.verified", "integration", row.id, "succeeded", {
        account_type: workspaceType,
        scopes,
      });
    });
    return (await this.get(organizationId))!;
  }

  // -------------------------------------------------------------------------
  // OAuth-style "Connect Vaultio" (PKCE S256, one-time state, one-time code).
  // The state row binds the handshake to the Xeera workspace + user who began
  // it, so the callback (which arrives without an Xeera session cookie because
  // Vaultio redirects the browser) can finish the connection safely.
  // -------------------------------------------------------------------------
  async startOAuth(organizationId: string, userId: string, _input: Record<string, unknown> = {}): Promise<OAuthStartResult> {
    const accountType = await this.workspaceAccountType(organizationId);
    const scopes: string[] = accountType === "talent" ? [...TALENT_SCOPES] : [...ALL_SCOPES];
    const state = randomToken(32);
    const verifier = randomToken(48); // 64 chars, valid PKCE verifier alphabet
    const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
    const redirectUri = this.config.oauthRedirectUri;
    const createdAt = nowIso();
    const expiresAt = new Date(Date.now() + OAUTH_STATE_TTL_MS).toISOString();

    let authorizeUrl: URL;
    try {
      authorizeUrl = new URL(this.config.vaultioOAuthAuthorizeUrl);
    } catch {
      throw new IntegrationError("oauth_misconfigured", "The Vaultio OAuth authorize URL is not valid.", 500);
    }
    authorizeUrl.searchParams.set("client_id", OAUTH_CLIENT_ID);
    authorizeUrl.searchParams.set("redirect_uri", redirectUri);
    authorizeUrl.searchParams.set("response_type", "code");
    authorizeUrl.searchParams.set("code_challenge", challenge);
    authorizeUrl.searchParams.set("code_challenge_method", "S256");
    authorizeUrl.searchParams.set("state", state);
    authorizeUrl.searchParams.set("scope", scopes.join(" "));

    await this.db.transaction(async () => {
      await this.db.run(`DELETE FROM integration_oauth_states WHERE expires_at <= ?`, createdAt);
      await this.db.run(
        `INSERT INTO integration_oauth_states (state_hash, organization_id, user_id, account_type, verifier_ciphertext, redirect_uri, scopes, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        sha256Hex(state),
        organizationId,
        userId,
        accountType,
        encryptSecret(verifier, this.masterKey),
        redirectUri,
        JSON.stringify(scopes),
        expiresAt,
        createdAt,
      );
      await this.audit(organizationId, userId, "integration.oauth_started", "integration_oauth", sha256Hex(state).slice(0, 16), "started", {
        account_type: accountType,
        scopes,
        redirect_uri: redirectUri,
      });
    });

    return {
      authorize_url: authorizeUrl.toString(),
      state,
      expires_at: expiresAt,
      redirect_uri: redirectUri,
      account_type: accountType,
      scopes,
    };
  }

  async completeOAuth(input: {
    code?: string | null;
    state?: string | null;
    error?: string | null;
    error_description?: string | null;
  }): Promise<OAuthCallbackResult> {
    const appUrl = (params: Record<string, string>) => {
      const url = new URL(`${this.config.publicUrl.replace(/\/+$/, "")}/`);
      for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
      return url.toString();
    };
    const fail = async (code: string, message: string, context?: { organizationId?: string; userId?: string; accountType?: AccountType }): Promise<OAuthCallbackResult> => {
      if (context?.organizationId) {
        await this.audit(context.organizationId, context.userId ?? null, "integration.oauth_failed", "integration_oauth", context.accountType ?? "company", "failed", {
          reason: code,
        });
      }
      return {
        ok: false,
        redirect_url: appUrl({ vaultio: "error", reason: code }),
        ...(context?.organizationId ? { organization_id: context.organizationId } : {}),
        error_code: code,
        error_message: message,
      };
    };

    const state = typeof input.state === "string" ? input.state.trim() : "";
    if (!state || state.length > 500) return fail("invalid_state", "The connection request is missing its state value.");
    const stateHash = sha256Hex(state);
    const row = await this.db.get<OAuthStateRow>(`SELECT * FROM integration_oauth_states WHERE state_hash = ?`, stateHash);
    if (!row) return fail("invalid_state", "This connection request is unknown or has already been used.");

    const context = { organizationId: row.organization_id, userId: row.user_id, accountType: normalizeAccountType(row.account_type) };

    // One-time state: consume it before any exchange so a replayed callback can
    // never reuse the stored verifier.
    await this.db.run(`DELETE FROM integration_oauth_states WHERE state_hash = ?`, stateHash);
    if (Date.parse(row.expires_at) <= Date.now()) {
      return fail("state_expired", "This connection request expired. Start Connect Vaultio again.", context);
    }
    if (input.error) {
      const code = String(input.error) === "access_denied" ? "access_denied" : "provider_error";
      return fail(code, input.error_description ? String(input.error_description) : "Vaultio did not approve the connection.", context);
    }
    const code = typeof input.code === "string" ? input.code.trim() : "";
    if (!code || code.length > 500) return fail("missing_code", "Vaultio did not return an authorization code.", context);

    let verifier: string;
    try {
      verifier = decryptSecret(row.verifier_ciphertext, this.masterKey);
    } catch {
      return fail("state_unreadable", "The connection request could not be verified. Start Connect Vaultio again.", context);
    }

    const tokenUrl = `${this.config.vaultioApiBaseUrl.replace(/\/+$/, "")}/oauth/token`;
    try {
      const token = await exchangeOAuthCode({
        tokenUrl,
        code,
        codeVerifier: verifier,
        redirectUri: row.redirect_uri,
        clientId: OAUTH_CLIENT_ID,
      });
      const tokenType = token.account.type === "talent" ? "talent" : "organization";
      const expectedType = row.account_type === "talent" ? "talent" : "organization";
      if (tokenType !== expectedType) {
        return fail("account_type_mismatch", "Vaultio approved a different account type than this workspace expects.", context);
      }
      try {
        const view = await this.connect(row.organization_id, row.user_id, {
          api_key: token.access_token,
          base_url: this.config.vaultioApiBaseUrl,
        });
        await this.audit(row.organization_id, row.user_id, "integration.oauth_connected", "integration", view.id, "succeeded", {
          account_type: view.account_type,
          external_account_id: view.external_account_id,
          scopes: view.scopes,
        });
        return {
          ok: true,
          redirect_url: appUrl({ vaultio: "connected", account_type: view.account_type }),
          organization_id: row.organization_id,
          account_type: view.account_type,
        };
      } catch (error) {
        const code2 = error instanceof IntegrationError ? error.code : "connect_failed";
        const message = error instanceof Error ? error.message : "The connection could not be saved.";
        return fail(code2 === "invalid_api_key" || code2 === "invalid_credentials" ? "token_rejected" : "connect_failed", message, context);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "Vaultio rejected the authorization code.";
      return fail("token_exchange_failed", message, context);
    }
  }

  async revoke(organizationId: string, userId: string): Promise<IntegrationView> {
    const row = await this.row(organizationId);
    if (!row) throw new IntegrationError("integration_missing", "No Vaultio connection exists.", 404);
    const timestamp = nowIso();
    await this.db.transaction(async () => {
      await this.db.run(
        `UPDATE integrations SET status = 'revoked', last_error = 'Disconnected by a user.', last_error_code = 'revoked', updated_at = ? WHERE id = ?`,
        timestamp,
        row.id,
      );
      await this.db.run(`DELETE FROM integration_secrets WHERE integration_id = ?`, row.id);
      await this.audit(organizationId, userId, "integration.revoked", "integration", row.id, "succeeded", {
        account_type: normalizeAccountType(row.account_type),
      });
    });
    return (await this.get(organizationId))!;
  }

  async markReauthorizationRequired(integrationId: string, code: string, message: string): Promise<void> {
    await this.db.run(
      `UPDATE integrations SET status = 'reauthorization_required', last_error = ?, last_error_code = ?, updated_at = ? WHERE id = ?`,
      message,
      code,
      nowIso(),
      integrationId,
    );
  }

  /**
   * Build a client for the workspace or throw a typed integration error.
   * Every read/write goes through this so a revoked or rejected credential can
   * never be silently used. Organisation keys send X-Organization-Id; talent
   * keys are scoped by Vaultio itself and never send one.
   */
  async clientFor(organizationId: string): Promise<{ client: VaultioClient; row: IntegrationRow; scopes: AnyScope[] }> {
    const row = await this.row(organizationId);
    if (!row) {
      throw new IntegrationError("integration_missing", "Connect Vaultio before continuing.", 409);
    }
    const accountType = normalizeAccountType(row.account_type);
    if (row.status === "revoked") {
      throw new IntegrationError("integration_revoked", "The Vaultio connection has been revoked. Connect again.", 409);
    }
    if (row.status !== "active") {
      throw new IntegrationError(
        "reauthorization_required",
        row.last_error ?? "Vaultio needs to be reconnected before Xeera can continue.",
        409,
      );
    }
    const apiKey = await this.decrypt(row);
    const scopes = grantedScopes(accountType, parseJson<string[]>(row.scopes, []));
    return {
      client: new VaultioClient({
        baseUrl: row.base_url ?? this.config.vaultioApiBaseUrl,
        apiKey,
        organizationId: accountType === "talent" ? null : row.external_account_id,
        maxRetries: 3,
        baseDelayMs: 200,
        timeoutMs: 20_000,
      }),
      row,
      scopes,
    };
  }

  private async decrypt(row: IntegrationRow): Promise<string> {
    const secret = await this.db.get<{ ciphertext: string }>(
      `SELECT ciphertext FROM integration_secrets WHERE integration_id = ?`,
      row.id,
    );
    if (!secret) {
      await this.markReauthorizationRequired(row.id, "credential_missing", "The stored credential is missing. Reconnect Vaultio.");
      throw new IntegrationError("reauthorization_required", "The stored credential is missing. Reconnect Vaultio.", 409);
    }
    try {
      return decryptSecret(secret.ciphertext, this.masterKey);
    } catch {
      await this.markReauthorizationRequired(row.id, "credential_unreadable", "The stored credential could not be decrypted.");
      throw new IntegrationError(
        "reauthorization_required",
        "The stored credential could not be decrypted. Reconnect Vaultio.",
        409,
      );
    }
  }

  private mapProbeError(error: unknown): IntegrationError {
    if (error instanceof VaultioApiError) {
      if (error.status === 401) {
        return new IntegrationError("invalid_credentials", "Vaultio rejected that API key.", 422);
      }
      if (error.status === 403) {
        return new IntegrationError(
          "insufficient_scopes",
          error.message || "That Vaultio key does not grant the required scopes.",
          422,
        );
      }
      return new IntegrationError(
        "vaultio_unreachable",
        `Could not verify the key with Vaultio (${error.code}). Check the API base URL and try again.`,
        502,
        { provider_request_id: error.requestId, provider_code: error.code, provider_status: error.status, provider_message: error.message },
      );
    }
    if (error instanceof VaultioSchemaError) {
      return new IntegrationError(
        "unexpected_response",
        "Vaultio returned a response Xeera did not recognise. The connection was not saved.",
        502,
      );
    }
    return new IntegrationError("vaultio_unreachable", "Could not reach Vaultio to verify the key.", 502);
  }

  private async audit(
    organizationId: string,
    userId: string | null,
    action: string,
    targetType: string,
    targetId: string,
    status: string,
    evidence: Record<string, unknown>,
  ): Promise<void> {
    await this.db.run(
      `INSERT INTO action_ledger (id, organization_id, mission_id, actor_type, actor_id, action, target_type, target_id, status, explanation, evidence, created_at)
       VALUES (?, ?, NULL, 'user', ?, ?, ?, ?, ?, NULL, ?, ?)`,
      newId(),
      organizationId,
      userId,
      action,
      targetType,
      targetId,
      status,
      JSON.stringify(evidence),
      nowIso(),
    );
  }
}
