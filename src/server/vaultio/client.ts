import { z } from "zod";
import type {
  Pagination,
  VaultioApplicant,
  VaultioCandidate,
  VaultioEvidence,
  VaultioFollowUpEmailResult,
  VaultioInvitation,
  VaultioInvitationEmailResult,
  VaultioMe,
  VaultioOAuthTokenResponse,
  VaultioRole,
  VaultioTalentEvidence,
  VaultioTalentMatches,
  VaultioTalentProfile,
} from "../../shared/domain";

export class VaultioApiError extends Error {
  status: number;
  code: string;
  details: unknown;
  requestId: string | null;
  retryAfterSeconds: number | null;
  constructor(args: { status: number; code: string; message: string; details?: unknown; requestId?: string | null; retryAfterSeconds?: number | null }) {
    super(args.message);
    this.name = "VaultioApiError";
    this.status = args.status;
    this.code = args.code;
    this.details = args.details;
    this.requestId = args.requestId ?? null;
    this.retryAfterSeconds = args.retryAfterSeconds ?? null;
  }
  get isAuthFailure(): boolean {
    return this.status === 401;
  }
  get isTransient(): boolean {
    return this.status === 429 || this.status === 408 || this.status >= 500 || this.status === 0;
  }
}

export class VaultioSchemaError extends Error {
  constructor(message: string, public readonly raw?: unknown) {
    super(message);
    this.name = "VaultioSchemaError";
  }
}

const envelopeSchema = z.object({
  data: z.unknown(),
  pagination: z.object({ next_cursor: z.string().nullable(), has_more: z.boolean(), limit: z.number() }).optional(),
  request_id: z.string(),
});

// Vaultio stores some values as Postgres numeric/text/JSON, so the same field
// can arrive as a number or a numeric string. Normalise instead of rejecting.
const nullableNumberFromApi = z
  .union([z.number(), z.string(), z.null(), z.undefined()])
  .transform((value): number | null => {
    if (value === null || value === undefined || value === "") return null;
    const parsed = typeof value === "number" ? value : Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  });

const nullableStringFromApi = z
  .union([z.string(), z.number(), z.boolean(), z.null(), z.undefined()])
  .transform((value): string | null => {
    if (value === null || value === undefined) return null;
    return String(value);
  });

const flagsFromApi = z
  .union([z.array(z.unknown()), z.null(), z.undefined()])
  .transform((value) => value ?? []);

// `grade` is a JSON grade breakdown on graded Vaultio Verified assessments
// ({ passed, pass_threshold, overall_score, ... }) and a plain string (or null)
// on legacy records. Reduce it to the short label Xeera displays.
const gradeFromApi = z
  .union([z.string(), z.number(), z.record(z.unknown()), z.null(), z.undefined()])
  .transform((value): string | null => {
    if (value === null || value === undefined) return null;
    if (typeof value === "string") return value;
    if (typeof value === "number") return String(value);
    const label = value.label ?? value.letter ?? value.grade;
    if (typeof label === "string") return label;
    if (typeof value.passed === "boolean") return value.passed ? "Passed" : "Below pass mark";
    return null;
  });

const roleSchema = z.object({
  id: z.string(), title: z.string(), description: z.string(), required_skills: z.array(z.string()),
  status: z.string(), role_domain: z.string().nullable(), experience_level: z.string().nullable(),
  location: z.string().nullable(), is_remote: z.boolean().nullable(), job_type: z.string().nullable(),
  budget: z.unknown(), created_at: z.string(), updated_at: z.string(),
});

const applicantSchema = z.object({
  id: z.string(), role_id: z.string(), candidate_id: z.string(), status: z.string(), stage: z.string().nullable(),
  proposed_price: z.unknown(), proposed_timeline: z.string().nullable(), applied_at: z.string(),
});

const evidenceItemSchema = z.object({
  candidate_id: z.string(), assessment_id: z.string().nullable(), role_id: z.string().nullable(),
  skill: z.string(), status: z.enum(["proven", "partial", "not_assessed"]), evidence_summary: z.string(),
  artifact_refs: z.array(z.object({ type: z.string(), id: z.string() })),
  assessed_at: z.string().nullable(), assessment_version: z.string().nullable(), source: z.string(),
  raw_relation: z.string().nullable().optional(), confidence: nullableNumberFromApi,
  scores: z.record(z.unknown()).optional(),
});

const evidenceSchema = z.object({
  candidate_id: z.string(), generated_at: z.string(), items: z.array(evidenceItemSchema),
  pending_assessments: z.array(z.object({ assessment_id: z.string(), skill: z.string(), status: z.string(), started_at: z.string().nullable() })),
  assessment_attempts: z.array(z.object({
    assessment_id: z.string(), role_id: z.string(), status: z.string(), current_tier: z.string().nullable(),
    highest_tier_reached: z.string().nullable(), scores: z.record(z.unknown()),
    started_at: z.string().nullable(), completed_at: z.string().nullable(),
  })),
  sources_consulted: z.array(z.string()),
});

const candidateSchema = z.object({
  id: z.string(), full_name: z.string().nullable(), bio: z.string().nullable(), skills: z.array(z.string()),
  ai_parsed_skills: z.unknown(), years_of_experience: z.number().nullable(), hourly_rate: z.number().nullable(),
  country: z.string().nullable(), github_url: z.string().nullable(), linkedin_url: z.string().nullable(),
  is_verified: z.boolean(), user_type: z.string().nullable(),
  profile_created_at: z.string().nullable(), profile_updated_at: z.string().nullable(),
  applications: z.array(z.object({
    proposal_id: z.string(), role_id: z.string(), role_title: z.string().nullable(), status: z.string(),
    stage: z.string().nullable(), proposed_price: z.unknown(), proposed_timeline: z.string().nullable(),
    cover_letter: z.string().nullable(), cv_url: z.string().nullable(), has_cv: z.boolean(), applied_at: z.string(),
  })),
});

const meSchema = z.object({
  authenticated: z.literal(true), credential_type: z.enum(["api_key", "jwt"]), credential_name: z.string(),
  organization: z.object({ id: z.string(), name: z.string() }).nullable(),
  organizations: z.array(z.object({ organization_id: z.string(), name: z.string(), role: z.string() })),
  scopes: z.array(z.string()), api_version: z.string(),
  // Per-account keys (talent vs organization). Optional so older responses parse.
  account_type: z.enum(["organization", "talent"]).optional(),
  talent_profile: z.object({ id: z.string(), full_name: z.string().nullable() }).nullable().optional(),
  accounts: z.object({
    organizations: z.array(z.object({ id: z.string(), name: z.string(), role: z.string() })),
    talent: z.object({ id: z.string(), full_name: z.string().nullable() }).nullable(),
  }).optional(),
});

const verifiedProfileSchema = z.object({
  slug: z.string().nullable().default(null),
  is_public: z.boolean().nullable().default(null),
  share_with_recruiters: z.boolean().nullable().default(null),
  target_roles: z.array(z.string()).default([]),
  recommended_target_roles: z.array(z.string()).default([]),
  claimed_skills: z.array(z.unknown()).default([]),
  preferences: z.record(z.unknown()).default({}),
  visibility: z.record(z.boolean()).default({}),
  updated_at: z.string().nullable().default(null),
});

const talentProfileSchema = z.object({
  id: z.string(),
  full_name: z.string().nullable(),
  bio: z.string().nullable(),
  profession: z.string().nullable(),
  skills: z.array(z.string()).default([]),
  ai_parsed_skills: z.unknown().optional(),
  years_of_experience: z.number().nullable(),
  hourly_rate: z.number().nullable(),
  country: z.string().nullable(),
  github_url: z.string().nullable(),
  linkedin_url: z.string().nullable(),
  website: z.string().nullable(),
  is_verified: z.boolean(),
  user_type: z.string().nullable(),
  profile_updated_at: z.string().nullable(),
  verified_profile: verifiedProfileSchema.nullable(),
  generated_at: z.string(),
});

const talentAssessmentSchema = z.object({
  id: z.string(),
  skill_name: z.string().nullable(),
  skill_names: z.array(z.string()).default([]),
  role_title: z.string().nullable(),
  status: z.string(),
  mcq_score: nullableNumberFromApi,
  practical_score: nullableNumberFromApi,
  overall_score: nullableNumberFromApi,
  grade: gradeFromApi,
  started_at: z.string().nullable(),
  submitted_at: z.string().nullable(),
  completed_at: z.string().nullable(),
  expires_at: z.string().nullable(),
  evidence_observation_id: z.string().nullable(),
  created_at: z.string(),
});

const onlinePresenceSchema = z.object({
  github_connected: z.boolean(),
  github_username: z.string().nullable(),
  github_score: nullableNumberFromApi,
  github_connected_at: z.string().nullable(),
  github_analysis: z.unknown().optional(),
  linkedin_connected: z.boolean(),
  linkedin_profile_url: z.string().nullable(),
  linkedin_score: nullableNumberFromApi,
  linkedin_connected_at: z.string().nullable(),
  linkedin_analysis: z.unknown().optional(),
  overall_score: nullableNumberFromApi,
  // Vaultio stores confidence as a category ("high" | "moderate" | "low" | "insufficient").
  confidence: nullableStringFromApi,
  // Flags are structured objects ({ platform, type, severity, description }).
  flags: flagsFromApi,
  analysis_status: z.string().nullable(),
  analysis_error: z.string().nullable(),
  last_analyzed_at: z.string().nullable(),
  updated_at: z.string().nullable(),
});

const talentEvidenceSchema = z.object({
  candidate_id: z.string(),
  generated_at: z.string(),
  verified_skill_assessments: z.array(talentAssessmentSchema).default([]),
  evidence_items: z.array(evidenceItemSchema).default([]),
  pending_assessments: z.array(z.object({
    assessment_id: z.string(), skill: z.string(), status: z.string(), started_at: z.string().nullable(),
  })).default([]),
  sources_consulted: z.array(z.string()).default([]),
  online_presence: onlinePresenceSchema.nullable(),
});

const talentMatchJobSchema = z.object({
  id: z.string(),
  title: z.string(),
  description: z.string(),
  company: z.string().nullable(),
  location: z.string().nullable(),
  is_remote: z.boolean().nullable(),
  job_type: z.string().nullable(),
  budget: z.unknown(),
  required_skills: z.array(z.string()).default([]),
  role_domain: z.string().nullable(),
  experience_level: z.string().nullable(),
  status: z.string(),
  url: z.string(),
  created_at: z.string().nullable(),
  updated_at: z.string().nullable(),
});

const talentMatchesSchema = z.object({
  talent: z.object({ id: z.string(), full_name: z.string().nullable() }),
  skills_used_for_ranking: z.array(z.string()).default([]),
  target_roles_used_for_ranking: z.array(z.string()).default([]),
  vaultio_matches: z.array(z.object({
    recommendation_id: z.string(),
    source: z.literal("vaultio"),
    match_score: z.number().nullable(),
    match_reasons: z.array(z.string()).default([]),
    recommended_at: z.string().nullable(),
    job: talentMatchJobSchema,
  })).default([]),
  external_jobs: z.array(z.object({
    source: z.literal("vaultio_external_jobs_cache"),
    match_score: z.number(),
    matched_skills: z.array(z.string()).default([]),
    matched_target_roles: z.array(z.string()).default([]),
    note: z.string(),
    external_job: z.object({
      id: z.string(),
      title: z.string(),
      company: z.string().nullable(),
      location: z.string().nullable(),
      description: z.string(),
      url: z.string(),
      salary: z.string().nullable(),
      type: z.string().nullable(),
      source: z.string().nullable(),
      posted_date: z.string().nullable(),
      cached_at: z.string().nullable(),
    }),
  })).default([]),
  external_jobs_note: z.string(),
  generated_at: z.string(),
});

const oauthTokenSchema = z.object({
  access_token: z.string(),
  token_type: z.literal("Bearer"),
  scope: z.string(),
  credential_type: z.string(),
  key: z.record(z.unknown()),
  account: z.object({
    type: z.enum(["organization", "talent"]),
    organization: z.object({ id: z.string(), name: z.string() }).nullable(),
    talent: z.object({ id: z.string(), full_name: z.string().nullable() }).nullable(),
    user_id: z.string().nullable().optional(),
    email: z.string().max(320).nullable().optional(),
    name: z.string().max(200).nullable().optional(),
  }),
});

const invitationSchema = z.object({
  id: z.string(), role_id: z.string(), role_title: z.string().nullable(), is_active: z.boolean(),
  candidate_cap: z.number().nullable(), deadline_at: z.string().nullable(), custom_message: z.string().nullable(),
  invite_url: z.string(), created_at: z.string(), updated_at: z.string(),
  delivery: z.literal("link_only_not_sent"), delivery_note: z.string(),
  candidate_id: z.string().optional(),
  created: z.boolean().optional(),
  consent_recorded: z.object({ confirmed: z.boolean(), basis: z.string(), recorded_by_principal: z.string(), recorded_at: z.string() }).optional(),
});

const invitationEmailSchema = z.object({
  sent: z.literal(true),
  delivery: z.literal("email_sent"),
  invitation_id: z.string(),
  candidate_id: z.string(),
  role_id: z.string(),
  recipient_masked: z.string(),
  message_id: z.string().nullable().optional(),
  sent_at: z.string(),
});

const followUpEmailSchema = z.object({
  sent: z.literal(true),
  follow_up: z.literal(true),
  delivery: z.literal("follow_up_email_sent"),
  invitation_id: z.string(),
  candidate_id: z.string(),
  role_id: z.string(),
  recipient_masked: z.string(),
  message_id: z.string().nullable().optional(),
  sent_at: z.string(),
});

export interface RequestOptions {
  query?: Record<string, string | number | boolean | null | undefined>;
  body?: unknown;
  idempotencyKey?: string;
  /** Overrides the default number of transient retries. */
  maxRetries?: number;
  timeoutMs?: number;
}

export interface VaultioClientOptions {
  baseUrl: string;
  apiKey: string;
  organizationId?: string | null;
  fetchImpl?: typeof fetch;
  maxRetries?: number;
  baseDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  timeoutMs?: number;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function parseRetryAfter(value: string | null): number | null {
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds;
  const date = Date.parse(value);
  if (!Number.isNaN(date)) return Math.max(0, (date - Date.now()) / 1000);
  return null;
}

export class VaultioClient {
  readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly organizationId: string | null;
  private readonly fetchImpl: typeof fetch;
  private readonly maxRetries: number;
  private readonly baseDelayMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;
  private readonly defaultTimeoutMs: number;
  private readonly maxDelayMs = 5_000;

  constructor(options: VaultioClientOptions) {
    if (!options.baseUrl) throw new Error("Vaultio base URL is required");
    if (!options.apiKey) throw new Error("Vaultio API key is required");
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.apiKey = options.apiKey;
    this.organizationId = options.organizationId ?? null;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.maxRetries = options.maxRetries ?? 3;
    this.baseDelayMs = options.baseDelayMs ?? 250;
    this.sleep = options.sleep ?? defaultSleep;
    this.random = options.random ?? Math.random;
    this.defaultTimeoutMs = options.timeoutMs ?? 20_000;
  }

  private buildUrl(path: string, query?: RequestOptions["query"]): string {
    const url = new URL(`${this.baseUrl}${path.startsWith("/") ? path : `/${path}`}`);
    if (query) {
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined && value !== null && value !== "") url.searchParams.set(key, String(value));
      }
    }
    return url.toString();
  }

  private async rawRequest<T>(
    method: "GET" | "POST" | "PATCH",
    path: string,
    // Input is `any` because some schemas normalise API values (string → number),
    // so input and output types differ; T must be inferred from the output only.
    schema: z.ZodType<T, z.ZodTypeDef, any>,
    options: RequestOptions = {},
  ): Promise<{ data: T; pagination?: Pagination; requestId: string }> {
    const url = this.buildUrl(path, options.query);
    const maxRetries = options.maxRetries ?? this.maxRetries;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.apiKey}`,
      Accept: "application/json",
    };
    if (options.body !== undefined) headers["Content-Type"] = "application/json";
    if (this.organizationId) headers["X-Organization-Id"] = this.organizationId;
    if (options.idempotencyKey) headers["Idempotency-Key"] = options.idempotencyKey;

    let lastError: unknown;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      let response: Response;
      try {
        // Call fetch as a bare function: Cloudflare Workers rejects method-style
        // invocations (`this.fetchImpl(...)`) with an "Illegal invocation" error.
        const fetchImpl = this.fetchImpl;
        response = await fetchImpl(url, {
          method,
          headers,
          body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
          signal: AbortSignal.timeout(options.timeoutMs ?? this.defaultTimeoutMs),
        });
      } catch (error) {
        lastError = new VaultioApiError({
          status: 0,
          code: "network_error",
          message: error instanceof Error ? error.message : "Network request failed",
        });
        if (attempt < maxRetries) {
          await this.sleep(this.backoffMs(attempt, null));
          continue;
        }
        throw lastError;
      }

      const text = await response.text();
      let parsed: any = null;
      try {
        parsed = text ? JSON.parse(text) : null;
      } catch {
        parsed = null;
      }

      if (!response.ok) {
        const errorBody = parsed?.error ?? {};
        const apiError = new VaultioApiError({
          status: response.status,
          code: typeof errorBody.code === "string" ? errorBody.code : `http_${response.status}`,
          message: typeof errorBody.message === "string" ? errorBody.message : `Vaultio API returned HTTP ${response.status}`,
          details: errorBody.details,
          requestId: parsed?.request_id ?? response.headers.get("x-request-id"),
          retryAfterSeconds: parseRetryAfter(response.headers.get("retry-after")),
        });
        lastError = apiError;
        if (apiError.isTransient && attempt < maxRetries) {
          await this.sleep(this.backoffMs(attempt, apiError.retryAfterSeconds));
          continue;
        }
        throw apiError;
      }

      const envelope = envelopeSchema.safeParse(parsed);
      if (!envelope.success) {
        throw new VaultioSchemaError("Vaultio API returned an unexpected response envelope", parsed);
      }
      const data = schema.safeParse(envelope.data.data);
      if (!data.success) {
        throw new VaultioSchemaError(`Vaultio API response failed schema validation for ${path}`, data.error.issues);
      }
      return {
        data: data.data as T,
        ...(envelope.data.pagination ? { pagination: envelope.data.pagination } : {}),
        requestId: envelope.data.request_id,
      };
    }
    throw lastError;
  }

  private backoffMs(attempt: number, retryAfterSeconds: number | null): number {
    const base = Math.min(this.maxDelayMs, this.baseDelayMs * 2 ** attempt);
    const jitter = Math.floor(this.random() * Math.max(25, base * 0.25));
    // Retry-After is respected when present, capped so a misbehaving header
    // cannot stall a mission indefinitely.
    if (retryAfterSeconds !== null) return Math.min(this.maxDelayMs, Math.max(0, retryAfterSeconds * 1000));
    return base + jitter;
  }

  async me(): Promise<VaultioMe> {
    return (await this.rawRequest("GET", "/me", meSchema)).data;
  }

  async listRoles(params: { status?: string; limit?: number; cursor?: string | null } = {}): Promise<{ data: VaultioRole[]; pagination: Pagination }> {
    const result = await this.rawRequest("GET", "/roles", z.array(roleSchema), { query: params });
    return { data: result.data, pagination: result.pagination! };
  }

  async getRole(roleId: string): Promise<VaultioRole> {
    return (await this.rawRequest("GET", `/roles/${encodeURIComponent(roleId)}`, roleSchema)).data;
  }

  async listApplicants(roleId: string, params: { status?: string; stage?: string; limit?: number; cursor?: string | null } = {}): Promise<{ data: VaultioApplicant[]; pagination: Pagination }> {
    const result = await this.rawRequest("GET", `/roles/${encodeURIComponent(roleId)}/applicants`, z.array(applicantSchema), { query: params });
    return { data: result.data, pagination: result.pagination! };
  }

  async getCandidate(candidateId: string): Promise<VaultioCandidate> {
    return (await this.rawRequest("GET", `/candidates/${encodeURIComponent(candidateId)}`, candidateSchema)).data;
  }

  async getEvidence(candidateId: string, roleId?: string | null): Promise<VaultioEvidence> {
    return (await this.rawRequest("GET", `/candidates/${encodeURIComponent(candidateId)}/evidence`, evidenceSchema, {
      query: roleId ? { role_id: roleId } : undefined,
    })).data;
  }

  async getAssessmentResults(assessmentId: string): Promise<Record<string, unknown>> {
    return (await this.rawRequest("GET", `/assessments/${encodeURIComponent(assessmentId)}/results`, z.record(z.unknown()))).data;
  }

  async getInvitation(invitationId: string): Promise<VaultioInvitation> {
    return (await this.rawRequest("GET", `/assessment-invitations/${encodeURIComponent(invitationId)}`, invitationSchema)).data;
  }

  // -------------------------------------------------------------------------
  // Talent-account endpoints. Vaultio scopes these to the owning talent from
  // the API key itself; Xeera never sends an organisation header for them.
  // -------------------------------------------------------------------------
  async getTalentProfile(): Promise<VaultioTalentProfile> {
    return (await this.rawRequest("GET", "/talent/profile", talentProfileSchema)).data as VaultioTalentProfile;
  }

  async getTalentEvidence(): Promise<VaultioTalentEvidence> {
    return (await this.rawRequest("GET", "/talent/evidence", talentEvidenceSchema)).data as VaultioTalentEvidence;
  }

  async getTalentJobMatches(params: { limit?: number } = {}): Promise<VaultioTalentMatches> {
    return (await this.rawRequest("GET", "/talent/jobs/matches", talentMatchesSchema, { query: params })).data as VaultioTalentMatches;
  }

  async createInvitation(
    input: {
      role_id: string;
      candidate_id: string;
      custom_message?: string | null;
      deadline_at?: string | null;
      candidate_cap?: number | null;
      consent: { confirmed: true; basis: string };
    },
    idempotencyKey: string,
  ): Promise<VaultioInvitation> {
    if (!idempotencyKey) throw new Error("Idempotency key is required for invitation creation");
    return (await this.rawRequest("POST", "/assessment-invitations", invitationSchema, {
      body: input,
      idempotencyKey,
      // The workflow's outbox owns retries for this side-effecting call so it
      // can record attempt counts and reuse the exact same Idempotency-Key.
      maxRetries: 0,
    })).data;
  }

  async sendInvitationEmail(
    invitationId: string,
    input: {
      candidate_id: string;
      consent: { confirmed: true; basis: string };
      custom_message?: string | null;
    },
    idempotencyKey: string,
  ): Promise<VaultioInvitationEmailResult> {
    if (!idempotencyKey) throw new Error("Idempotency key is required for invitation email delivery");
    return (await this.rawRequest("POST", `/assessment-invitations/${encodeURIComponent(invitationId)}/send`, invitationEmailSchema, {
      body: input,
      idempotencyKey,
      maxRetries: 0,
    })).data as VaultioInvitationEmailResult;
  }

  async sendFollowUpEmail(
    invitationId: string,
    input: {
      candidate_id: string;
      custom_message?: string | null;
    },
    idempotencyKey: string,
  ): Promise<VaultioFollowUpEmailResult> {
    if (!idempotencyKey) throw new Error("Idempotency key is required for follow-up email delivery");
    return (await this.rawRequest("POST", `/assessment-invitations/${encodeURIComponent(invitationId)}/follow-up`, followUpEmailSchema, {
      body: input,
      idempotencyKey,
      maxRetries: 0,
    })).data as VaultioFollowUpEmailResult;
  }

  // -------------------------------------------------------------------------
  // Role management (roles:write). Callers send a stable Idempotency-Key and
  // the workflow outbox owns retries, mirroring the invitation writes.
  // -------------------------------------------------------------------------
  async createRole(input: Record<string, unknown>, idempotencyKey: string): Promise<VaultioRole> {
    if (!idempotencyKey) throw new Error("Idempotency key is required for role creation");
    return (await this.rawRequest("POST", "/roles", roleSchema, {
      body: input,
      idempotencyKey,
      maxRetries: 0,
    })).data as VaultioRole;
  }

  async updateRole(roleId: string, input: Record<string, unknown>, idempotencyKey: string): Promise<VaultioRole> {
    if (!idempotencyKey) throw new Error("Idempotency key is required for role updates");
    return (await this.rawRequest("PATCH", `/roles/${encodeURIComponent(roleId)}`, roleSchema, {
      body: input,
      idempotencyKey,
      maxRetries: 0,
    })).data as VaultioRole;
  }
}

/**
 * OAuth-style "Connect Vaultio" token exchange. This is the only Vaultio API
 * call that is not authenticated with an API key: it proves possession of the
 * PKCE verifier and exchanges the one-time authorization code for a freshly
 * issued, scoped API key, which is then verified via /me before it is saved.
 */
export async function exchangeOAuthCode(options: {
  tokenUrl: string;
  code: string;
  codeVerifier: string;
  redirectUri: string;
  clientId?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<VaultioOAuthTokenResponse> {
  const fetchImpl = options.fetchImpl ?? fetch;
  let response: Response;
  try {
    response = await fetchImpl(options.tokenUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        grant_type: "authorization_code",
        client_id: options.clientId ?? "xeera",
        code: options.code,
        code_verifier: options.codeVerifier,
        redirect_uri: options.redirectUri,
      }),
      signal: AbortSignal.timeout(options.timeoutMs ?? 15_000),
    });
  } catch (error) {
    throw new VaultioApiError({
      status: 0,
      code: "network_error",
      message: error instanceof Error ? error.message : "OAuth token request failed",
    });
  }
  const text = await response.text();
  let parsed: any = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }
  if (!response.ok) {
    const errorBody = parsed?.error ?? {};
    throw new VaultioApiError({
      status: response.status,
      code: typeof errorBody.code === "string" ? errorBody.code : `http_${response.status}`,
      message: typeof errorBody.message === "string" ? errorBody.message : `Vaultio OAuth returned HTTP ${response.status}`,
      details: errorBody.details,
      requestId: parsed?.request_id ?? response.headers.get("x-request-id"),
    });
  }
  const envelope = envelopeSchema.safeParse(parsed);
  if (!envelope.success) throw new VaultioSchemaError("Vaultio OAuth response envelope was not recognised", parsed);
  const token = oauthTokenSchema.safeParse(envelope.data.data);
  if (!token.success) throw new VaultioSchemaError("Vaultio OAuth response failed schema validation", token.error.issues);
  return token.data as VaultioOAuthTokenResponse;
}

/**
 * Collect a full paginated list with cursor validation. Throws if the provider
 * repeats a cursor or returns duplicates, so silent omissions/duplication are
 * surfaced as failures instead of corrupting a report.
 */
export async function collectPages<T extends { id: string }>(
  fetchPage: (cursor: string | null, page: number) => Promise<{ data: T[]; pagination: Pagination }>,
  options: { maxPages: number; onPage?: (page: number, received: number, totalSoFar: number) => void } = { maxPages: 40 },
): Promise<{ items: T[]; pages: number; truncated: boolean }> {
  const items: T[] = [];
  const seenIds = new Set<string>();
  const seenCursors = new Set<string>();
  let cursor: string | null = null;
  let pages = 0;
  let truncated = false;

  while (true) {
    if (pages >= options.maxPages) {
      truncated = true;
      break;
    }
    const page = await fetchPage(cursor, pages + 1);
    pages += 1;
    for (const item of page.data) {
      if (seenIds.has(item.id)) throw new Error(`Vaultio pagination returned duplicate id ${item.id}`);
      seenIds.add(item.id);
      items.push(item);
    }
    options.onPage?.(pages, page.data.length, items.length);
    if (!page.pagination.has_more) break;
    const next = page.pagination.next_cursor;
    if (!next) throw new Error("Vaultio pagination said has_more but returned no next_cursor");
    if (seenCursors.has(next) || next === cursor) throw new Error("Vaultio pagination returned a repeated cursor");
    seenCursors.add(next);
    cursor = next;
  }
  return { items, pages, truncated };
}
