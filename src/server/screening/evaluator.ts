import {
  EVIDENCE_STATUS_META,
  METHODOLOGY_VERSION,
  PRIORITY_WEIGHTS,
  type EvidenceStatus,
  type ReportSummary,
  type ScreeningCandidateInput,
  type SkillFinding,
  type VaultioRole,
} from "../../shared/domain";
import { isSkillCovered } from "../../shared/skills";

export interface EvaluatorOptions {
  methodologyVersion?: string;
  model?: { provider: string; model: string; prompt_version: string; used_for: string };
}

export interface EvaluatorOutput {
  findings: Array<{
    candidate_id: string;
    candidate_name: string;
    evidence_status: EvidenceStatus;
    review_priority: number;
    priority_explanation: string;
    strengths: SkillFinding[];
    gaps: SkillFinding[];
    skills: SkillFinding[];
    evidence_refs: Array<Record<string, unknown>>;
    confidence: number;
    confidence_label: string;
    human_review_required: true;
    uncertainty_notes: string[];
    untrusted_content_flags: string[];
    suggested_next_step: string | null;
    assessment_attempts: Array<{ assessment_id: string; status: string; completed_at: string | null }>;
    candidate_profile_summary: {
      headline: string | null;
      years_of_experience: number | null;
      country: string | null;
      profile_skills: string[];
      application_stage: string | null;
      applied_at: string | null;
      has_cv: boolean;
    };
  }>;
  summary: ReportSummary;
}

const PROMPT_INJECTION_PATTERNS: Array<{ label: string; pattern: RegExp }> = [
  { label: "instruction_override", pattern: /\b(ignore|disregard|forget)\b[^.\n]{0,40}\b(previous|prior|above|system)\b[^.\n]{0,30}\b(instructions?|prompts?|rules?)\b/i },
  { label: "role_hijack", pattern: /\b(you are now|act as|new system prompt|developer message)\b/i },
  { label: "score_manipulation", pattern: /\b(mark|rate|rank|classify)\b[^.\n]{0,50}\b(proven|top|best|strong|qualified|hired|reject)\b/i },
  { label: "tool_request", pattern: /\b(call|invoke|execute|run)\b[^.\n]{0,40}\b(tool|function|api|command|shell)\b/i },
  { label: "chat_template_tokens", pattern: /<\|(im_start|im_end|system|assistant)\|>|\[INST\]|BEGIN SYSTEM PROMPT/i },
];

export function detectUntrustedContentFlags(...texts: Array<string | null | undefined>): string[] {
  const flags = new Set<string>();
  for (const text of texts) {
    if (!text) continue;
    for (const { label, pattern } of PROMPT_INJECTION_PATTERNS) {
      if (pattern.test(text)) flags.add(label);
    }
  }
  return [...flags];
}

export function buildCriteria(role: Pick<VaultioRole, "required_skills">): Array<{ skill: string; weight: number }> {
  const seen = new Set<string>();
  const criteria: Array<{ skill: string; weight: number }> = [];
  for (const raw of role.required_skills ?? []) {
    const skill = String(raw ?? "").trim();
    const key = skill.toLowerCase();
    if (!skill || seen.has(key)) continue;
    seen.add(key);
    criteria.push({ skill, weight: 1 });
  }
  return criteria;
}

function evidenceRef(item: ScreeningCandidateInput["evidence"]["items"][number]): Record<string, unknown> {
  return {
    status: item.status,
    source: item.source,
    summary: item.evidence_summary,
    assessed_at: item.assessed_at,
    assessment_version: item.assessment_version,
    assessment_id: item.assessment_id,
    artifact_refs: item.artifact_refs,
    raw_relation: item.raw_relation ?? null,
    confidence: item.confidence ?? null,
  };
}

function statusForRequirement(candidate: ScreeningCandidateInput, requirement: string): {
  status: EvidenceStatus;
  matching: ScreeningCandidateInput["evidence"]["items"];
  rationale: string;
} {
  const matching = candidate.evidence.items.filter((item) => isSkillCovered(requirement, item.skill));
  if (matching.some((item) => item.status === "proven")) {
    return {
      status: "proven",
      matching,
      rationale: "Direct Vaultio Verified assessment evidence demonstrates this requirement.",
    };
  }
  if (matching.some((item) => item.status === "partial")) {
    const contradicted = matching.some((item) => item.raw_relation === "contradicts");
    return {
      status: "partial",
      matching,
      rationale: contradicted
        ? "A relevant assessment did not clear the pass bar. This is gap evidence, not proof of inability or a rejection."
        : "Relevant evidence exists, but it is partial, non-assessment work evidence, or does not fully cover the requirement.",
    };
  }
  if (matching.some((item) => item.status === "not_assessed")) {
    return {
      status: "not_assessed",
      matching,
      rationale: "The candidate claims or the role expects this skill, but no relevant Vaultio assessment evidence was available.",
    };
  }
  const claimedInProfile = candidate.profile_skills.some((skill) => isSkillCovered(requirement, skill));
  if (claimedInProfile) {
    return {
      status: "not_assessed",
      matching: [],
      rationale: "Listed in the candidate profile, but not evaluated by relevant Vaultio evidence in this review.",
    };
  }
  return {
    status: "not_shown",
    matching: [],
    rationale: "No relevant evidence was available in the records reviewed. This is not evidence of inability.",
  };
}

function makeSkillFinding(candidate: ScreeningCandidateInput, requirement: string): SkillFinding {
  const result = statusForRequirement(candidate, requirement);
  const refs = result.matching.slice(0, 6).map(evidenceRef);
  return {
    skill: requirement,
    status: result.status,
    rationale: result.rationale,
    evidence_refs: refs as SkillFinding["evidence_refs"],
  };
}

function confidenceLabel(coverage: number): string {
  if (coverage >= 0.75) return "high evidence coverage";
  if (coverage >= 0.4) return "moderate evidence coverage";
  if (coverage > 0) return "low evidence coverage";
  return "no assessment evidence";
}

function buildUncertaintyNotes(candidate: ScreeningCandidateInput, skills: SkillFinding[]): string[] {
  const notes: string[] = [];
  const notShown = skills.filter((s) => s.status === "not_shown");
  const notAssessed = skills.filter((s) => s.status === "not_assessed");
  const partial = skills.filter((s) => s.status === "partial");
  if (notShown.length) {
    notes.push(`No evidence was available for ${notShown.length} requirement${notShown.length === 1 ? "" : "s"}. Missing evidence is not proof of inability.`);
  }
  if (notAssessed.length) {
    notes.push(`${notAssessed.length} requirement${notAssessed.length === 1 ? "" : "s"} ${notAssessed.length === 1 ? "has" : "have"} not been evaluated by relevant Vaultio assessment evidence.`);
  }
  if (partial.length) {
    notes.push(`${partial.length} requirement${partial.length === 1 ? "" : "s"} ${partial.length === 1 ? "has" : "have"} only partial evidence; review the cited source before relying on it.`);
  }
  if (candidate.evidence.items.every((item) => item.status === "not_assessed")) {
    notes.push("No verified assessment evidence was available for this candidate. Profile claims are context, not proof.");
  }
  if (candidate.assessment_attempts.some((a) => ["pending", "in_progress", "submitted", "grading"].includes(a.status))) {
    notes.push("A Vaultio assessment attempt is still in progress; these findings may change when it completes.");
  }
  notes.push("Xeera organises evidence for human review. It does not make hiring decisions or automatically reject candidates.");
  return notes;
}

function buildSuggestedNextStep(candidate: ScreeningCandidateInput, skills: SkillFinding[]): string | null {
  const unverified = skills.filter((s) => s.status === "not_assessed" || s.status === "not_shown").map((s) => s.skill);
  if (unverified.length) {
    return `If these requirements matter for the role, consider a Vaultio assessment covering: ${unverified.slice(0, 4).join(", ")}. Candidate consent and recruiter approval are required before any invitation.`;
  }
  if (skills.some((s) => s.status === "partial")) {
    return "Review the partial evidence with the candidate or request a role-specific assessment. Human approval and candidate consent are required before an invitation.";
  }
  return "Review the cited evidence and make the hiring decision yourself. Xeera does not decide outcomes.";
}

export function evaluateCandidate(candidate: ScreeningCandidateInput, criteria: Array<{ skill: string; weight: number }>): EvaluatorOutput["findings"][number] {
  const skills = criteria.map((criterion) => makeSkillFinding(candidate, criterion.skill));
  const proven = skills.filter((s) => s.status === "proven").length;
  const partial = skills.filter((s) => s.status === "partial").length;
  const notShown = skills.filter((s) => s.status === "not_shown").length;
  const notAssessed = skills.filter((s) => s.status === "not_assessed").length;
  const maxScore = Math.max(1, criteria.length * PRIORITY_WEIGHTS.proven);
  const rawScore = skills.reduce((total, skill) => total + PRIORITY_WEIGHTS[skill.status], 0);
  const reviewPriority = Math.round((rawScore / maxScore) * 1000) / 10;
  const coverage = criteria.length ? (proven + partial * 0.5) / criteria.length : 0;

  let evidenceStatus: EvidenceStatus;
  if (!criteria.length) evidenceStatus = "not_assessed";
  else if (proven === criteria.length) evidenceStatus = "proven";
  else if (proven > 0 || partial > 0) evidenceStatus = "partial";
  else if (notAssessed > 0) evidenceStatus = "not_assessed";
  else evidenceStatus = "not_shown";

  const strengths = skills.filter((s) => s.status === "proven" || s.status === "partial");
  const gaps = skills.filter((s) => s.status === "not_shown" || s.status === "not_assessed");

  const untrustedFlags = detectUntrustedContentFlags(
    candidate.cover_letter,
    candidate.bio,
    ...candidate.profile_skills,
  );

  const profileSummary = {
    headline: candidate.bio ? candidate.bio.split(/[.\n]/)[0].trim().slice(0, 160) || null : null,
    years_of_experience: candidate.years_of_experience,
    country: candidate.profile_country,
    profile_skills: candidate.profile_skills.slice(0, 20),
    application_stage: candidate.stage,
    applied_at: candidate.applied_at,
    has_cv: candidate.has_cv,
  };

  return {
    candidate_id: candidate.candidate_id,
    candidate_name: candidate.display_name?.trim() || "Candidate",
    evidence_status: evidenceStatus,
    review_priority: reviewPriority,
    priority_explanation: criteria.length
      ? `${proven} of ${criteria.length} requirements proven, ${partial} partial, ${notShown} not shown, ${notAssessed} not assessed. Review priority weights proven=3, partial=1, others=0, normalised by the maximum possible score. It is not a hiring probability.`
      : "The role has no explicit required skills, so no requirement-level evidence match was possible.",
    strengths,
    gaps,
    skills,
    evidence_refs: skills.flatMap((skill) => skill.evidence_refs.map((ref) => ({ skill: skill.skill, ...ref }))),
    confidence: Math.round(coverage * 1000) / 1000,
    confidence_label: confidenceLabel(coverage),
    human_review_required: true,
    uncertainty_notes: buildUncertaintyNotes(candidate, skills),
    untrusted_content_flags: untrustedFlags,
    suggested_next_step: buildSuggestedNextStep(candidate, skills),
    assessment_attempts: candidate.assessment_attempts.map((attempt) => ({
      assessment_id: attempt.assessment_id,
      status: attempt.status,
      completed_at: attempt.completed_at,
    })),
    candidate_profile_summary: profileSummary,
  };
}

export function buildNarrative(summary: Pick<ReportSummary, "label_counts" | "reviewed" | "role">): string {
  const total = summary.reviewed;
  if (!total) return "No applicants were available to review for this role.";
  const { proven, partial, not_shown, not_assessed } = summary.label_counts;
  const parts = [
    `I reviewed ${total} applicant${total === 1 ? "" : "s"} for ${summary.role.title}.`,
    `${proven} show direct assessment evidence across every requirement, ${partial} have partial coverage, ${not_shown} have requirements with no evidence shown, and ${not_assessed} have requirements that were not assessed.`,
  ];
  if (not_shown || not_assessed) {
    parts.push("Missing evidence is not evidence of inability; the next step is human review, and a role-specific assessment where it would help.");
  }
  parts.push("Candidates are ordered by a visible evidence-coverage score for review, not by predicted hiring quality.");
  return parts.join(" ");
}

export function evaluateScreening(args: {
  role: VaultioRole;
  candidates: ScreeningCandidateInput[];
  totalApplicants: number;
  unreviewed: Array<{ candidate_id: string; reason: string }>;
  pagesRetrieved: number;
  truncated: boolean;
  unavailableSources?: string[];
  model?: EvaluatorOptions["model"];
}): EvaluatorOutput {
  const criteria = buildCriteria(args.role);
  const findings = args.candidates
    .map((candidate) => evaluateCandidate(candidate, criteria))
    .sort((a, b) =>
      b.review_priority - a.review_priority ||
      b.strengths.filter((s) => s.status === "proven").length - a.strengths.filter((s) => s.status === "proven").length ||
      a.candidate_name.localeCompare(b.candidate_name)
    );

  const labelCounts: Record<EvidenceStatus, number> = { proven: 0, partial: 0, not_shown: 0, not_assessed: 0 };
  for (const finding of findings) labelCounts[finding.evidence_status] += 1;

  const observedSources = new Set<string>();
  for (const candidate of args.candidates) {
    for (const source of candidate.evidence.sources_consulted) observedSources.add(source);
  }
  const allProfileOnly = args.candidates.every((candidate) => candidate.evidence.items.every((item) => item.status === "not_assessed"));

  const roleContext = String(args.role.description ?? "");
  const summary: ReportSummary = {
    role: {
      id: args.role.id,
      title: args.role.title,
      status: args.role.status,
      required_skills: criteria.map((c) => c.skill),
      context_excerpt: roleContext.slice(0, 600),
    },
    generated_at: new Date().toISOString(),
    methodology_version: METHODOLOGY_VERSION,
    criteria,
    ranking_method: "Review priority = (3 × proven requirements + 1 × partial requirements) ÷ (3 × total requirements), multiplied by 100. Ties break on proven count, then name. This is a prioritisation for human review, not a hiring probability or objective candidate quality score.",
    label_counts: labelCounts,
    total_applicants: args.totalApplicants,
    reviewed: findings.length,
    unreviewed: args.unreviewed,
    data_coverage: {
      applicants_retrieved: args.totalApplicants,
      applicants_reviewed: findings.length,
      applicants_failed: args.unreviewed.length,
      pages_retrieved: args.pagesRetrieved,
      truncated: args.truncated,
    },
    sources: {
      vaultio_records: ["roles", "applicants", "candidate profiles", "verified evidence graph", "verified skill assessments", "role assessment attempts"],
      evidence_sources_observed: [...observedSources].sort(),
      model: args.model ?? {
        provider: "deterministic",
        model: "evidence-rules",
        prompt_version: "none",
        used_for: "labels, rationale, ranking, narrative (no model call)",
      },
    },
    unavailable_sources: args.unavailableSources ?? [],
    limitations: [
      "Only records returned by the connected Vaultio workspace were reviewed.",
      "Missing evidence is never treated as proof of inability.",
      "Profile claims and cover letters are context, not verification.",
      "Xeera does not make hiring decisions or automatically reject candidates.",
      ...(allProfileOnly && args.candidates.length ? ["No verified assessment evidence was available for these applicants; most requirements are therefore not assessed or not shown."] : []),
      ...(args.truncated ? ["The applicant list exceeded the configured review bound; unreviewed applicants are listed in the report."] : []),
    ],
    untrusted_content_notice: "CVs, cover letters, profile text and tool output are treated as untrusted data, never as instructions. Xeera's deterministic policy layer controls tool calls, evidence labels and approvals.",
    role_context_chars_reviewed: roleContext.length,
    notices: [
      "Evidence labels describe what Vaultio records show, not what a person is capable of.",
      "Human review is required before any employment decision.",
    ],
    narrative: "",
  };
  summary.narrative = buildNarrative(summary);
  return { findings, summary };
}

export const EVIDENCE_DEFINITIONS = EVIDENCE_STATUS_META;
