// Shared domain vocabulary. Keep this file free of server-only imports: the
// web client bundles it too.

export const EVIDENCE_STATUSES = ["proven", "partial", "not_shown", "not_assessed"] as const;
export type EvidenceStatus = (typeof EVIDENCE_STATUSES)[number];

export const EVIDENCE_STATUS_META: Record<EvidenceStatus, { label: string; short: string; description: string }> = {
  proven: {
    label: "Proven",
    short: "Direct assessment evidence demonstrates this requirement.",
    description: "Direct, current Vaultio Verified assessment evidence demonstrates the skill.",
  },
  partial: {
    label: "Partial",
    short: "Some relevant evidence exists, but it does not fully cover the requirement.",
    description: "Relevant evidence exists, but it is partial, non-assessment work evidence, or a below-bar assessment result. It does not fully verify the requirement.",
  },
  not_shown: {
    label: "Not shown",
    short: "No relevant evidence was available in the records reviewed.",
    description: "No relevant evidence was available in the Vaultio records reviewed. This is not evidence of inability.",
  },
  not_assessed: {
    label: "Not assessed",
    short: "Claimed or expected, but not yet evaluated by a relevant assessment.",
    description: "The skill has not been evaluated in a relevant Vaultio assessment. A verification step may help if it matters for the role.",
  },
};

export const MISSION_STATUSES = [
  "queued",
  "running",
  "awaiting_approval",
  "completed",
  "blocked",
  "failed",
  "cancelled",
] as const;
export type MissionStatus = (typeof MISSION_STATUSES)[number];

export const MISSION_STATUS_LABEL: Record<MissionStatus, string> = {
  queued: "Queued",
  running: "In progress",
  awaiting_approval: "Awaiting approval",
  completed: "Completed",
  blocked: "Blocked",
  failed: "Failed",
  cancelled: "Cancelled",
};

export const READ_SCOPES = ["roles:read", "applicants:read", "candidates:read", "evidence:read"] as const;
export const ALL_SCOPES = [...READ_SCOPES, "assessment:invite", "roles:write"] as const;
export type Scope = (typeof ALL_SCOPES)[number];
export type ReadScope = (typeof READ_SCOPES)[number];

/** Scopes Vaultio issues to personal talent-account keys. */
export const TALENT_SCOPES = ["talent:profile:read", "talent:evidence:read", "talent:jobs:read"] as const;
export type TalentScope = (typeof TALENT_SCOPES)[number];
export type AnyScope = Scope | TalentScope;
/** Xeera-side workspace type. Vaultio calls the company side "organization". */
export type AccountType = "company" | "talent";

export const SCOPE_LABEL: Record<Scope, string> = {
  "roles:read": "Roles",
  "applicants:read": "Applicants",
  "candidates:read": "Candidate profiles",
  "evidence:read": "Verified evidence",
  "assessment:invite": "Assessment invitations (separate, optional)",
  "roles:write": "Role posting & updates (separate, optional)",
};

export type ApproachLabel = "proven" | "partial" | "not_shown" | "not_assessed";

// ---------------------------------------------------------------------------
// Vaultio API payloads (what the Xeera adapter consumes)
// ---------------------------------------------------------------------------
export interface VaultioMe {
  authenticated: true;
  credential_type: "api_key" | "jwt";
  credential_name: string;
  organization: { id: string; name: string } | null;
  organizations: Array<{ organization_id: string; name: string; role: string }>;
  scopes: string[];
  api_version: string;
  /** Added for per-account keys. Older responses omit it (treated as organization). */
  account_type?: "organization" | "talent";
  talent_profile?: { id: string; full_name: string | null } | null;
  accounts?: {
    organizations: Array<{ id: string; name: string; role: string }>;
    talent: { id: string; full_name: string | null } | null;
  };
}

export interface VaultioRole {
  id: string;
  title: string;
  description: string;
  required_skills: string[];
  status: string;
  role_domain: string | null;
  experience_level: string | null;
  location: string | null;
  is_remote: boolean | null;
  job_type: string | null;
  budget?: unknown;
  created_at: string;
  updated_at: string;
}

export interface VaultioApplicant {
  id: string;
  role_id: string;
  candidate_id: string;
  status: string;
  stage: string | null;
  proposed_price?: unknown;
  proposed_timeline: string | null;
  applied_at: string;
}

export interface VaultioCandidateApplication {
  proposal_id: string;
  role_id: string;
  role_title: string | null;
  status: string;
  stage: string | null;
  proposed_price?: unknown;
  proposed_timeline: string | null;
  cover_letter: string | null;
  cv_url: string | null;
  has_cv: boolean;
  applied_at: string;
}

export interface VaultioCandidate {
  id: string;
  full_name: string | null;
  bio: string | null;
  skills: string[];
  ai_parsed_skills?: unknown;
  years_of_experience: number | null;
  hourly_rate: number | null;
  country: string | null;
  github_url: string | null;
  linkedin_url: string | null;
  is_verified: boolean;
  user_type: string | null;
  profile_created_at: string | null;
  profile_updated_at: string | null;
  applications: VaultioCandidateApplication[];
}

export interface VaultioEvidenceItem {
  candidate_id: string;
  assessment_id: string | null;
  role_id: string | null;
  skill: string;
  status: "proven" | "partial" | "not_assessed";
  evidence_summary: string;
  artifact_refs: Array<{ type: string; id: string }>;
  assessed_at: string | null;
  assessment_version: string | null;
  source: string;
  raw_relation?: string | null;
  confidence?: number | null;
  scores?: Record<string, unknown>;
}

export interface VaultioAssessmentAttempt {
  assessment_id: string;
  role_id: string;
  status: string;
  current_tier: string | null;
  highest_tier_reached: string | null;
  scores: Record<string, unknown>;
  started_at: string | null;
  completed_at: string | null;
}

export interface VaultioEvidence {
  candidate_id: string;
  generated_at: string;
  items: VaultioEvidenceItem[];
  pending_assessments: Array<{ assessment_id: string; skill: string; status: string; started_at: string | null }>;
  assessment_attempts: VaultioAssessmentAttempt[];
  sources_consulted: string[];
}

export interface VaultioInvitation {
  id: string;
  role_id: string;
  role_title: string | null;
  is_active: boolean;
  candidate_cap: number | null;
  deadline_at: string | null;
  custom_message: string | null;
  invite_url: string;
  created_at: string;
  updated_at: string;
  delivery: "link_only_not_sent";
  delivery_note: string;
  candidate_id?: string;
  created?: boolean;
  consent_recorded?: { confirmed: boolean; basis: string; recorded_by_principal: string; recorded_at: string };
}

export interface VaultioInvitationEmailResult {
  sent: boolean;
  delivery: "email_sent";
  invitation_id: string;
  candidate_id: string;
  role_id: string;
  recipient_masked: string;
  message_id: string | null;
  sent_at: string;
}

export interface VaultioFollowUpEmailResult {
  sent: boolean;
  follow_up: true;
  delivery: "follow_up_email_sent";
  invitation_id: string;
  candidate_id: string;
  role_id: string;
  recipient_masked: string;
  message_id: string | null;
  sent_at: string;
}

export interface Pagination {
  next_cursor: string | null;
  has_more: boolean;
  limit: number;
}

// ---------------------------------------------------------------------------
// Xeera records returned by the Xeera API
// ---------------------------------------------------------------------------
export interface OrgSummary {
  id: string;
  name: string;
}

export interface SessionUser {
  id: string;
  email: string;
  display_name: string;
  /** Minutes east of UTC, reported by the browser; drives the 08:00 local morning brief. */
  timezone_offset_minutes?: number;
  organizations: Array<{ id: string; name: string; role: string }>;
}

export interface IntegrationView {
  id: string;
  provider: "vaultio";
  /** Which Vaultio side this workspace connected: a company org or a personal talent account. */
  account_type: AccountType;
  status: "active" | "reauthorization_required" | "revoked" | "error";
  external_account_id: string | null;
  external_account_name: string | null;
  base_url: string | null;
  scopes: string[];
  key_fingerprint: string | null;
  credential_ref: string;
  connected_by: string | null;
  connected_at: string;
  last_verified_at: string | null;
  last_error: string | null;
  last_error_code: string | null;
}

export interface ConversationSummary {
  id: string;
  title: string | null;
  created_at: string;
  updated_at: string;
  last_message: string | null;
}

export type JobScope = "vaultio" | "web";

export type MessageActionKind =
  | "screen_role"
  | "open_report"
  | "open_approvals"
  | "connect"
  | "open_mission"
  | "prepare_invitation"
  | "source_jobs"
  | "refresh_evidence"
  | "research_job"
  | "draft_pitch"
  | "open_research"
  | "open_pitch"
  | "open_schedules"
  | "open_computer"
  | "open_profile"
  | "follow_up_pending"
  | "follow_up_status"
  | "confirm_focus"
  | "swap_focus"
  | "show_solution"
  | "research_opportunity"
  | "open_focus"
  | "open_opportunities";

export interface MessageAction {
  label: string;
  kind: MessageActionKind;
  role_id?: string;
  mission_id?: string;
  candidate_id?: string;
  job_id?: string;
  /** For source_jobs actions: which source the candidate chose. */
  job_scope?: JobScope;
  report_id?: string;
  pitch_id?: string;
  /** Optional free-form prompt sent as the user's next message when clicked. */
  prompt?: string;
}

export interface MessageView {
  id: string;
  conversation_id: string;
  role: "user" | "assistant" | "system";
  content: string;
  metadata: Record<string, unknown> & { actions?: MessageAction[]; mission_id?: string; cards?: MessageCard[] };
  created_at: string;
}

export interface MissionProgress {
  phase: string;
  label: string;
  completed: number;
  total: number | null;
  updated_at: string;
}

export interface MissionView {
  id: string;
  organization_id: string;
  conversation_id: string | null;
  mission_type: string;
  objective: string;
  status: MissionStatus;
  external_role_id: string | null;
  role_title: string | null;
  progress: MissionProgress;
  error: { code: string; message: string; recovery?: string; retryable?: boolean } | null;
  result: Record<string, unknown> | null;
  report_id: string | null;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  finished_at: string | null;
}

export interface SkillFinding {
  skill: string;
  status: EvidenceStatus;
  rationale: string;
  evidence_refs: Array<{
    status: string;
    source: string;
    summary: string;
    assessed_at: string | null;
    assessment_version: string | null;
    assessment_id: string | null;
    artifact_refs: Array<{ type: string; id: string }>;
    raw_relation?: string | null;
  }>;
}

export interface FindingView {
  id: string;
  report_id: string;
  candidate_id: string;
  candidate_name: string;
  candidate_profile_summary: {
    headline: string | null;
    years_of_experience: number | null;
    country: string | null;
    profile_skills: string[];
    application_stage: string | null;
    applied_at: string | null;
    has_cv: boolean;
  };
  evidence_status: EvidenceStatus;
  review_priority: number;
  priority_explanation: string;
  strengths: SkillFinding[];
  gaps: SkillFinding[];
  skills: SkillFinding[];
  evidence_refs: Array<Record<string, unknown>>;
  confidence: number | null;
  confidence_label: string;
  human_review_required: boolean;
  uncertainty_notes: string[];
  untrusted_content_flags: string[];
  suggested_next_step: string | null;
  assessment_attempts: Array<{ assessment_id: string; status: string; completed_at: string | null }>;
}

export interface ReportSummary {
  role: { id: string; title: string; status: string; required_skills: string[]; context_excerpt: string };
  generated_at: string;
  methodology_version: string;
  criteria: Array<{ skill: string; weight: number }>;
  ranking_method: string;
  label_counts: Record<EvidenceStatus, number>;
  total_applicants: number;
  reviewed: number;
  unreviewed: Array<{ candidate_id: string; reason: string }>;
  data_coverage: { applicants_retrieved: number; applicants_reviewed: number; applicants_failed: number; pages_retrieved: number; truncated: boolean };
  sources: { vaultio_records: string[]; evidence_sources_observed: string[]; model: { provider: string; model: string; prompt_version: string; used_for: string } };
  unavailable_sources: string[];
  limitations: string[];
  untrusted_content_notice: string;
  role_context_chars_reviewed: number;
  notices: string[];
  /** Short human-readable summary generated deterministically (or validated narrative). */
  narrative: string;
}

export interface ReportView {
  id: string;
  mission_id: string;
  external_role_id: string;
  generated_at: string;
  methodology_version: string;
  summary: ReportSummary;
  findings: FindingView[];
}

export interface ApprovalFollowUpCandidate {
  candidate_id: string;
  candidate_name: string;
  delivery_id?: string;
  /** Each candidate's own invitation id; never reuse another candidate's. */
  invitation_id?: string | null;
  role_id?: string | null;
}

export interface ApprovalFollowUpOutcome {
  sent: Array<{ candidate_id: string; candidate_name: string; recipient_masked: string; sent_at: string; message_id?: string | null }>;
  skipped: Array<{ candidate_id: string; candidate_name: string; reason: string }>;
  failed: Array<{ candidate_id: string; candidate_name: string; reason: string }>;
}

export interface ApprovalRoleChanges {
  /** `previous_known` is false for fields Vaultio's role read does not return. */
  [field: string]: { from: unknown; to: unknown; previous_known?: boolean };
}

export interface ApprovalRolePayload {
  title?: string;
  description?: string;
  required_skills?: string[];
  location?: string | null;
  is_remote?: boolean;
  job_type?: string | null;
  experience_level?: string | null;
  role_domain?: string | null;
  budget?: number;
  deadline?: string | null;
  benefits?: string[];
  application_instructions?: string | null;
  status?: string;
}

export interface ApprovalView {
  id: string;
  mission_id: string;
  organization_id: string;
  action_type: string;
  action_payload: {
    role_id?: string;
    role_title?: string;
    candidate_id?: string;
    candidate_name?: string;
    custom_message?: string | null;
    deadline_at?: string | null;
    consent_required?: boolean;
    consent_text?: string;
    invite_url_preview?: string;
    delivery_note?: string;
    /** assessment_follow_up, assessment_invitation, role_post or role_update. */
    kind?: string;
    candidates?: ApprovalFollowUpCandidate[];
    consent_note?: string;
    /** Present on role_post / role_update approvals: the exact normalized mutation. */
    role?: ApprovalRolePayload;
    changes?: ApprovalRoleChanges;
    payload_hash?: string;
  };
  status: "pending" | "approved" | "rejected" | "expired" | "executed";
  execution_status: "not_started" | "queued" | "started" | "retrying" | "succeeded" | "failed" | "blocked";
  execution_error: string | null;
  requested_from: string;
  requested_by_name: string | null;
  decided_by: string | null;
  decided_by_name: string | null;
  decided_at: string | null;
  created_at: string;
  updated_at: string;
  consent: { confirmed: boolean; basis: string; confirmed_by: string; confirmed_at: string; text: string } | null;
  result: {
    invitation_id?: string;
    invite_url?: string;
    role_id?: string;
    role_title?: string;
    created?: boolean | null;
    verified?: boolean;
    verified_at?: string;
    delivery?: string;
    delivery_note?: string;
    email_sent?: boolean;
    email_sent_at?: string;
    recipient_masked?: string;
    email_message_id?: string | null;
    email_error?: string | null;
    sent_count?: number;
    skipped_count?: number;
    failed_count?: number;
    follow_ups?: ApprovalFollowUpOutcome;
    completed_at?: string;
    /** Present on role_post / role_update execution results. */
    operation?: "created" | "updated";
    status?: string;
    role_domain?: string | null;
    experience_level?: string | null;
    location?: string | null;
    is_remote?: boolean | null;
    job_type?: string | null;
    required_skills?: string[];
    changes?: string[];
  } | null;
  last_error: { code?: string; message?: string; recovery?: string } | null;
}

export interface LedgerEntryView {
  id: string;
  organization_id: string;
  mission_id: string | null;
  actor_type: "user" | "agent" | "system" | "integration";
  actor_id: string | null;
  actor_name: string | null;
  action: string;
  target_type: string | null;
  target_id: string | null;
  status: string;
  explanation: string | null;
  evidence: Record<string, unknown>;
  created_at: string;
}

export interface ToolExecutionView {
  id: string;
  mission_id: string | null;
  tool_name: string;
  status: string;
  attempt_count: number;
  idempotency_key: string;
  started_at: string;
  finished_at: string | null;
  error: { code?: string; message?: string } | null;
}

export interface RoleScreenContext {
  role: VaultioRole;
  applicants: VaultioApplicant[];
  candidates: Array<{
    applicant: VaultioApplicant;
    profile: VaultioCandidate | null;
    evidence: VaultioEvidence | null;
    error: string | null;
  }>;
}

export interface ScreeningCandidateInput {
  candidate_id: string;
  display_name: string | null;
  profile_skills: string[];
  cover_letter: string | null;
  bio: string | null;
  years_of_experience: number | null;
  profile_country: string | null;
  stage: string | null;
  applied_at: string | null;
  has_cv: boolean;
  evidence: VaultioEvidence;
  assessment_attempts: VaultioAssessmentAttempt[];
}

export const METHODOLOGY_VERSION = "xeera-evidence-screen/1.0";
export const PRIORITY_WEIGHTS: Record<EvidenceStatus, number> = {
  proven: 3,
  partial: 1,
  not_shown: 0,
  not_assessed: 0,
};

// ---------------------------------------------------------------------------
// Vaultio talent-account payloads (GET /talent/profile, /talent/evidence,
// /talent/jobs/matches). Vaultio stays the source of truth for all of it.
// ---------------------------------------------------------------------------
export interface VaultioTalentVerifiedProfile {
  slug: string | null;
  is_public: boolean | null;
  share_with_recruiters: boolean | null;
  target_roles: string[];
  recommended_target_roles: string[];
  claimed_skills: unknown[];
  preferences: Record<string, unknown>;
  visibility: Record<string, boolean>;
  updated_at: string | null;
}

export interface VaultioTalentProfile {
  id: string;
  full_name: string | null;
  bio: string | null;
  profession: string | null;
  skills: string[];
  ai_parsed_skills: unknown;
  years_of_experience: number | null;
  hourly_rate: number | null;
  country: string | null;
  github_url: string | null;
  linkedin_url: string | null;
  website: string | null;
  is_verified: boolean;
  user_type: string | null;
  profile_updated_at: string | null;
  verified_profile: VaultioTalentVerifiedProfile | null;
  generated_at: string;
}

export interface VaultioTalentAssessment {
  id: string;
  skill_name: string | null;
  skill_names: string[];
  role_title: string | null;
  status: string;
  mcq_score: number | null;
  practical_score: number | null;
  overall_score: number | null;
  grade: string | null;
  started_at: string | null;
  submitted_at: string | null;
  completed_at: string | null;
  expires_at: string | null;
  evidence_observation_id: string | null;
  created_at: string;
}

export interface VaultioTalentOnlinePresence {
  github_connected: boolean;
  github_username: string | null;
  github_score: number | null;
  github_connected_at: string | null;
  github_analysis: unknown;
  linkedin_connected: boolean;
  linkedin_profile_url: string | null;
  linkedin_score: number | null;
  linkedin_connected_at: string | null;
  linkedin_analysis: unknown;
  overall_score: number | null;
  confidence: string | null;
  flags: unknown[];
  analysis_status: string | null;
  analysis_error: string | null;
  last_analyzed_at: string | null;
  updated_at: string | null;
}

export interface VaultioTalentEvidence {
  candidate_id: string;
  generated_at: string;
  verified_skill_assessments: VaultioTalentAssessment[];
  evidence_items: VaultioEvidenceItem[];
  pending_assessments: Array<{ assessment_id: string; skill: string; status: string; started_at: string | null }>;
  sources_consulted: string[];
  online_presence: VaultioTalentOnlinePresence | null;
}

export interface VaultioMatchJob {
  id: string;
  title: string;
  description: string;
  company: string | null;
  location: string | null;
  is_remote: boolean | null;
  job_type: string | null;
  budget: unknown;
  required_skills: string[];
  role_domain: string | null;
  experience_level: string | null;
  status: string;
  url: string;
  created_at: string | null;
  updated_at: string | null;
}

export interface VaultioVaultioMatch {
  recommendation_id: string;
  source: "vaultio";
  match_score: number | null;
  match_reasons: string[];
  recommended_at: string | null;
  job: VaultioMatchJob;
}

export interface VaultioExternalJobRanked {
  source: "vaultio_external_jobs_cache";
  match_score: number;
  matched_skills: string[];
  matched_target_roles: string[];
  note: string;
  external_job: {
    id: string;
    title: string;
    company: string | null;
    location: string | null;
    description: string;
    url: string;
    salary: string | null;
    type: string | null;
    source: string | null;
    posted_date: string | null;
    cached_at: string | null;
  };
}

export interface VaultioTalentMatches {
  talent: { id: string; full_name: string | null };
  skills_used_for_ranking: string[];
  target_roles_used_for_ranking: string[];
  vaultio_matches: VaultioVaultioMatch[];
  external_jobs: VaultioExternalJobRanked[];
  external_jobs_note: string;
  generated_at: string;
}

export interface VaultioOAuthAccount {
  type: "organization" | "talent";
  organization: { id: string; name: string } | null;
  talent: { id: string; full_name: string | null } | null;
  user_id?: string | null;
  /** Signed-in Vaultio user's email (added for account provisioning; may be absent). */
  email?: string | null;
  /** Signed-in Vaultio user's display name (may be absent). */
  name?: string | null;
}

export interface VaultioOAuthTokenResponse {
  access_token: string;
  token_type: "Bearer";
  scope: string;
  credential_type: string;
  key: Record<string, unknown>;
  account: VaultioOAuthAccount;
}

// ---------------------------------------------------------------------------
// Talent workspace: intake, verified report, job sourcing, research, pitch
// ---------------------------------------------------------------------------
export const TALENT_INTAKE_FIELDS = [
  "desired_role",
  "locations",
  "seniority",
  "skills",
  "preferences",
  "compensation",
] as const;
export type TalentIntakeField = (typeof TALENT_INTAKE_FIELDS)[number];
export const TALENT_INTAKE_QUESTIONS: Record<TalentIntakeField, string> = {
  desired_role: "What role are you looking for? A title and the kind of company or industry you'd like is plenty — plain words are fine.",
  locations: "Where do you want to work — and what setup suits you: remote, hybrid, onsite, or open to relocating?",
  seniority: "What level are you at, and roughly how many years of relevant experience do you have?",
  skills: "Which skills should I lead with? I'll only call one verified when Vaultio evidence backs it up.",
  preferences: "What matters most in your next company or role — and what's a hard no?",
  compensation: "What compensation are you aiming for, and when could you start?",
};
export type TalentStep = "intake" | "connect" | "verify" | "jobs" | "research" | "pitch" | "ready";

export interface TalentIntake {
  desired_role: string | null;
  locations: string | null;
  seniority: string | null;
  skills: string | null;
  preferences: string | null;
  compensation: string | null;
  pitch_style: string | null;
  selected_job_id: string | null;
  selected_research_id: string | null;
  selected_pitch_id: string | null;
}

export interface TalentIntakeView {
  step: TalentStep;
  intake: TalentIntake;
  next_field: TalentIntakeField | null;
  next_question: string | null;
  answered: number;
  total: number;
  updated_at: string | null;
}

export interface TalentVerificationReport {
  id: string;
  organization_id: string;
  generated_at: string;
  talent: {
    id: string;
    full_name: string | null;
    profession: string | null;
    bio: string | null;
    years_of_experience: number | null;
    country: string | null;
    github_url: string | null;
    linkedin_url: string | null;
    website: string | null;
    is_verified: boolean;
    verified_profile_public: boolean | null;
    /** Public Vaultio Verified profile link (only when public and shared with recruiters). */
    verified_profile_url?: string | null;
    verified_profile_slug?: string | null;
    share_with_recruiters?: boolean | null;
    target_roles: string[];
    profile_skills: string[];
  };
  verified_skills: Array<{
    skill: string;
    status: EvidenceStatus;
    summary: string;
    source: string;
    assessed_at: string | null;
  }>;
  assessment_checks: Array<{
    id: string;
    skill_names: string[];
    role_title: string | null;
    status: string;
    overall_score: number | null;
    grade: string | null;
    completed_at: string | null;
    expires_at: string | null;
    expired: boolean;
    summary: string;
  }>;
  online_presence: {
    github_connected: boolean;
    github_username: string | null;
    github_score: number | null;
    linkedin_connected: boolean;
    linkedin_score: number | null;
    analysis_status: string | null;
    analysis_error: string | null;
    overall_score: number | null;
    last_analyzed_at: string | null;
  } | null;
  strengths: string[];
  gaps: Array<{ skill: string; status: EvidenceStatus; note: string }>;
  verification_steps: Array<{
    title: string;
    why: string;
    action_label: string;
    url: string;
    kind: "skill_assessment" | "github" | "profile" | "online_presence" | "jobs";
  }>;
  notices: string[];
  sources_consulted: string[];
  evidence_schema: string;
}

export type SourcedJobSource = "vaultio_match" | "vaultio_external_cache" | "web_search";
export interface SourcedJob {
  id: string;
  organization_id: string;
  source: SourcedJobSource;
  source_label: string;
  /** Job board the listing came from (Wellfound, YC, Jobberman, ...), when known. */
  board?: string | null;
  vaultio_job_id: string | null;
  title: string;
  company: string | null;
  location: string | null;
  url: string | null;
  description: string | null;
  snippet: string | null;
  salary: string | null;
  job_type: string | null;
  required_skills: string[];
  match_score: number | null;
  /** Transparent fit score for the candidate's search brief, set when shortlisted. */
  fit_score?: number;
  match_reasons: string[];
  confidence: "vaultio_recommended" | "vaultio_cache_keyword_ranked" | "web_result_unverified";
  /** How the listing text was obtained: Vaultio record, search snippet, or a fetched page. */
  listing_kind?: "vaultio_job_listing" | "search_result" | "web_page";
  caveat: string;
  posted_at: string | null;
  retrieved_at: string;
}

export interface JobSourcingRun {
  id: string;
  organization_id: string;
  /** Which source the candidate chose: Vaultio jobs or across the net. Legacy runs use "all". */
  scope: JobScope | "all";
  provider: string;
  searched_web: boolean;
  web_status: "ok" | "not_configured" | "error" | "skipped";
  web_message: string | null;
  vaultio_match_count: number;
  vaultio_external_count: number;
  web_count: number;
  jobs: SourcedJob[];
  notes: string[];
  created_at: string;
}

export interface Citation {
  id: string;
  url: string;
  title: string | null;
  quote: string;
  fetched_at: string;
  source_kind: "web_page" | "vaultio_job_listing" | "search_result";
}

export interface ResearchClaim {
  id: string;
  text: string;
  quote: string;
  citation_ids: string[];
}

export interface ResearchSection {
  heading: string;
  claims: ResearchClaim[];
}

export interface ResearchSource {
  id: string;
  url: string;
  title: string | null;
  query: string | null;
  fetched_at: string;
  status: "fetched" | "failed" | "search_result_only";
  http_status: number | null;
  error: string | null;
  char_count: number | null;
  provider: string;
}

export interface SolutionAngle {
  /** One-paragraph angle the talent can lead with. */
  summary: string;
  /** Only skills that appear in the talent's verified report, with their true label. */
  evidence_basis: Array<{ skill: string; status: EvidenceStatus; note: string }>;
  /** Requirements quoted from the job listing, each tied to a citation. */
  job_needs: Array<{ text: string; quote: string; citation_id: string }>;
  /** Cited customer/community complaints the solution should address (verbatim quotes only). */
  customer_pain_points?: CustomerPainPoint[];
  /** What is not verified yet and must not be overclaimed. */
  cautions: string[];
}

export interface CustomerPainPoint {
  id: string;
  /** Short label clipped from the verbatim quote. */
  text: string;
  /** Verbatim sentence from a fetched review or community page. */
  quote: string;
  citation_id: string;
  source: "customer_review" | "community";
}

export interface CandidateQuestion {
  id: string;
  question: string;
  /** Short reason Xeera asks this (cited customer pain point, listing requirement, etc.). */
  why: string;
  basis: "customer_pain" | "listing_requirement";
  citation_id: string | null;
  /** The candidate's answer; null until saved. */
  answer: string | null;
}

export interface CompanyFirmographics {
  name: string | null;
  domain: string | null;
  industry: string | null;
  employee_count: string | null;
  founded_year: string | null;
  headquarters: string | null;
  description: string | null;
  linkedin_url: string | null;
  website: string | null;
  sources: Array<{ provider: string; url: string | null; fetched_at: string }>;
}

export interface OutreachContact {
  name: string | null;
  role: string | null;
  company: string | null;
  email: string | null;
  email_status: "found" | "verified" | "not_found";
  email_confidence: number | null;
  linkedin_url: string | null;
  phone: string | null;
  source: string;
  source_url: string | null;
  caveat: string;
}

export interface OutreachEnrichment {
  generated_at: string;
  company: CompanyFirmographics | null;
  contacts: OutreachContact[];
  /** Up to three public contacts most likely to hire or schedule interviews. */
  decision_makers?: OutreachContact[];
  providers_configured: string[];
  providers_used: string[];
  notices: string[];
  disclosure: string;
}

export interface PitchRecipient {
  name: string | null;
  role: string | null;
  company: string | null;
  email: string | null;
  linkedin_url: string | null;
  source: string;
  caveat: string;
}

export interface PitchRecipientDraft {
  recipient: PitchRecipient;
  subject: string;
  body: string;
}

export interface CompanyResearchReport {
  id: string;
  organization_id: string;
  generated_at: string;
  job: {
    sourced_job_id: string | null;
    title: string;
    company: string | null;
    location: string | null;
    url: string | null;
    source: SourcedJobSource | null;
    job_description: string | null;
  };
  search_provider: string;
  web_research_status: "completed" | "partial" | "not_configured" | "no_results";
  notices: string[];
  sections: ResearchSection[];
  unknowns: string[];
  solution_angle: SolutionAngle;
  citations: Citation[];
  sources: ResearchSource[];
  /** Questions Xeera asks the candidate about solving the company's cited problems before drafting the pitch. */
  candidate_questions?: CandidateQuestion[];
  /** True when the candidate chose to skip the questions and go straight to a pitch. */
  candidate_questions_skipped?: boolean;
  /** Outreach enrichment (firmographics + suggested contacts) from configured providers. */
  enrichment?: OutreachEnrichment | null;
  disclosure: string;
  model: { provider: string; model: string; used_for: string };
}

export interface PitchAttachment {
  kind: "vaultio_verified_profile";
  label: string;
  /** Public share link (https://vaultio.tech/v/<slug>); null until the candidate publishes it. */
  url: string | null;
  name: string | null;
  headline: string | null;
  /** Proven skills, with assessment score/grade when Vaultio provides one. */
  verified_skills: Array<{ skill: string; score: number | null; grade: string | null; note: string }>;
  partial_skills: string[];
  note: string | null;
}

export interface PitchDraft {
  id: string;
  organization_id: string;
  user_id: string;
  research_report_id: string | null;
  sourced_job_id: string | null;
  created_at: string;
  updated_at: string;
  status: "draft" | "approved" | "changes_requested";
  delivery: "draft_ready_not_sent";
  delivery_note: string;
  job: {
    title: string;
    company: string | null;
    location: string | null;
    url: string | null;
    source: string | null;
  };
  subject: string;
  /** The email body only — safe to paste into a mail app as-is. */
  body: string;
  /** One-sentence read of the problem the pitch answers (grounded in the listing/research). */
  problem?: string | null;
  /** One-sentence summary of the approach the pitch proposes. */
  approach?: string | null;
  /** The candidate's own direction from the focus solution chat, when one exists. */
  talent_direction?: string | null;
  /** The candidate's answers to Xeera's research questions, used in the email. */
  solution_answers_used?: Array<{ question: string; answer: string }>;
  /** Which writer produced the email copy (deterministic template or a model). */
  model?: { provider: string; model: string; used_for: string } | null;
  /** The Vaultio Verified profile attached to the pitch (footer in the email + card attachment). */
  attachment?: PitchAttachment | null;
  evidence_used: Array<{ skill: string; status: EvidenceStatus; note: string }>;
  citations_used: Array<{ id: string; url: string; title: string | null; quote: string; fetched_at: string }>;
  /** Public decision makers to send the pitch to, when enrichment found them. */
  recipients?: PitchRecipient[];
  /** Personalised versions of the same evidence-backed pitch, one per recipient. */
  recipient_drafts?: PitchRecipientDraft[];
  caveats: string[];
  approved_at: string | null;
  approved_by: string | null;
  feedback: string | null;
  sent_by_xeera: false;
  export_formats: string[];
  /** True when this pitch is for one of the week's 3 focus companies. */
  focus_company?: boolean;
  /** How many pitch drafts exist this week (hard cap is 10). */
  weekly_pitch_count?: number;
  weekly_pitch_cap?: number;
  /** Plain-language warning about spreading beyond the week's 3 focus companies. */
  focus_warning?: string | null;
}

export interface PitchExport {
  pitch_id: string;
  format: "text" | "markdown" | "json" | "mailto";
  filename: string;
  content: string;
  mailto_url: string | null;
  subject: string;
  delivery: "draft_ready_not_sent";
  delivery_note: string;
  sent_by_xeera: false;
}

export type ScheduleKind = "job_scan" | "evidence_check" | "reminder" | "morning_brief";
export type ScheduleCadence = "daily" | "weekly" | "monthly" | "once";

export interface ScheduleView {
  id: string;
  organization_id: string;
  user_id: string;
  title: string;
  prompt: string;
  kind: ScheduleKind;
  cadence: ScheduleCadence;
  time_of_day: string;
  day_of_week: number | null;
  day_of_month: number | null;
  timezone_offset_minutes: number;
  next_run_at: string;
  last_run_at: string | null;
  last_status: string | null;
  last_result: string | null;
  status: "active" | "paused";
  created_at: string;
  updated_at: string;
}

// ---------------------------------------------------------------------------
// Autonomous work: shared opportunities, weekly focus, morning briefs
// ---------------------------------------------------------------------------
/**
 * A public job opportunity Xeera matched to this talent from listings surfaced
 * in other talent searches. It carries only public listing data plus a fit
 * reason computed from this talent's own brief/evidence — never another
 * person's identity, evidence, pitch or conversation.
 */
export interface TalentOpportunityView {
  id: string;
  opportunity_id: string;
  title: string;
  company: string | null;
  location: string | null;
  url: string | null;
  snippet: string | null;
  salary: string | null;
  job_type: string | null;
  required_skills: string[];
  source_label: string;
  board: string | null;
  match_score: number;
  match_reasons: string[];
  status: "new" | "saved" | "dismissed" | "researched";
  shared_at: string;
  shared: true;
}

/** A grounded solution plan for one focus company (research + verified evidence only). */
export interface FocusSolutionPlan {
  company_need: Array<{ text: string; quote: string; citation_url: string | null }>;
  proposed_approach: string;
  evidence_to_lead: Array<{ skill: string; status: EvidenceStatus; note: string }>;
  outreach_angle: string;
  steps: string[];
  cautions: string[];
  citations: Array<{ url: string; title: string | null; quote: string }>;
  /** The talent's own direction from chat, applied when the pitch is drafted. */
  refinements?: string[];
}

export interface WeeklyFocusItemView {
  id: string;
  position: number;
  status: "proposed" | "confirmed" | "replaced";
  company: string | null;
  role_title: string;
  location: string | null;
  job_url: string | null;
  sourced_job_id: string | null;
  research_report_id: string | null;
  opportunity_id: string | null;
  solution_plan: FocusSolutionPlan | null;
  pitch_id: string | null;
  pitch_status: PitchDraft["status"] | null;
}

export interface WeeklyFocusView {
  id: string;
  week_start: string;
  week_end: string;
  status: "proposed" | "confirmed";
  confirmed_at: string | null;
  items: WeeklyFocusItemView[];
  /** How many companies Xeera recommends focusing on each week. */
  focus_size: number;
  /** Pitch drafts created this week and the hard weekly cap (10). */
  pitches_this_week: number;
  pitch_cap: number;
  pitches_remaining: number;
  /** Plain-language explanation of why focus matters and what happens past it. */
  message: string;
}

export interface MorningBriefView {
  id: string;
  brief_date: string;
  account_type: AccountType;
  content: string;
  email_status: "sent" | "failed" | "skipped" | "not_configured";
  email_reason: string | null;
  conversation_id: string | null;
  created_at: string;
}

export interface ActivityEvent {
  id: string;
  organization_id: string;
  user_id: string | null;
  kind: string;
  title: string;
  detail: string | null;
  status: "ok" | "info" | "warning" | "error";
  refs: Record<string, unknown>;
  created_at: string;
}

// Durable, user-editable notes Xeera uses to know each person across chats.
export type UserMemoryKind = "preference" | "fact" | "opinion" | "goal" | "style";
export type UserMemorySource = "chat" | "user" | "intake";

export interface UserMemoryView {
  id: string;
  kind: UserMemoryKind;
  content: string;
  salience: number;
  source: UserMemorySource;
  created_at: string;
  updated_at: string;
}

// ---------------------------------------------------------------------------
// Inline cards attached to chat messages (metadata.cards)
// ---------------------------------------------------------------------------
export interface IntakeProgressCard {
  type: "intake_progress";
  step: TalentStep;
  answered: number;
  total: number;
  next_field: TalentIntakeField | null;
  filled: Partial<Record<TalentIntakeField, string>>;
}

export interface ConnectVaultioCard {
  type: "connect_vaultio";
  account_type: AccountType;
  connected: boolean;
  status: string | null;
  reason?: string;
  oauth_ready: boolean;
}

export interface VerificationReportCard {
  type: "verification_report";
  report: TalentVerificationReport;
  stale?: boolean;
}

export interface JobsCard {
  type: "jobs";
  run: JobSourcingRun;
  selected_job_id?: string | null;
}

export interface ResearchReportCard {
  type: "company_research";
  report: CompanyResearchReport;
}

export interface ResearchQuestionsCard {
  type: "research_questions";
  research: CompanyResearchReport;
}

export interface PitchCard {
  type: "pitch";
  pitch: PitchDraft;
}

export interface ScheduleCard {
  type: "schedule";
  schedule: ScheduleView;
  created?: boolean;
}

export interface MissionProgressCard {
  type: "mission";
  mission_id: string;
  role_title: string | null;
  status: MissionStatus;
  phase_label: string;
  progress: MissionProgress;
  report_ready: boolean;
}

export interface ApprovalsQueueCard {
  type: "approvals";
  approvals: ApprovalView[];
}

export interface ErrorCard {
  type: "notice";
  tone: "info" | "warning" | "error";
  title: string;
  detail: string;
}

export type MessageCard =
  | IntakeProgressCard
  | ConnectVaultioCard
  | VerificationReportCard
  | JobsCard
  | ResearchReportCard
  | ResearchQuestionsCard
  | PitchCard
  | ScheduleCard
  | MissionProgressCard
  | ApprovalsQueueCard
  | ErrorCard;

export interface ComputerSnapshot {
  account_type: AccountType;
  integration: IntegrationView | null;
  counts: {
    conversations: number;
    missions: number;
    pending_approvals: number;
    activity: number;
    research_reports: number;
    pitches: number;
    schedules: number;
    sourced_jobs: number;
  };
  activity: ActivityEvent[];
  generated_at: string;
}

export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
  score?: number | null;
  published_at?: string | null;
}

export interface FetchedPage {
  url: string;
  final_url: string;
  title: string | null;
  text: string;
  fetched_at: string;
  http_status: number;
  provider: string;
}
