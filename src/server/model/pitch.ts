import { z } from "zod";
import type {
  CompanyResearchReport,
  PitchDraft,
  TalentIntake,
  TalentVerificationReport,
} from "../../shared/domain";
import type { XeeraConfig } from "../config";
import { generateModelValue, ModelUnavailableError, type ModelAcceptResult } from "./endpoints";

/**
 * Model-written pitch email. The model receives only the candidate's
 * Vaultio-labelled evidence, the cleaned listing and the cited research — never
 * raw scraped blobs — and its output is schema-checked plus grounding-checked
 * before it can replace the deterministic draft. When the model is unavailable
 * or its copy breaks a rule, callers keep the grounded deterministic draft.
 */

export interface PitchCopy {
  subject: string;
  body: string;
  problem: string;
  approach: string;
}

export interface ModelPitchCopy extends PitchCopy {
  model: { provider: string; model: string; used_for: string };
}

export interface PitchCopyContext {
  talentName: string;
  provenSkills: string[];
  partialSkills: string[];
  unprovenSkills: string[];
}

const pitchCopySchema = z
  .object({
    subject: z.string().trim().min(3).max(120),
    problem: z.string().trim().min(8).max(280),
    approach: z.string().trim().min(8).max(320),
    body: z.string().trim().min(180).max(3200),
  })
  .strict();

export const PITCH_SYSTEM_PROMPT = [
  "You write one job-application email in the candidate's first-person voice — at the level of a sharp senior or staff operator writing directly to the hiring team.",
  "",
  "The goal: make the hiring team stop and think \"who is this person, and why do they see the problem that way?\" It should read like a short, confident proposal for how the candidate would solve the problem behind the role — not a request for a job, not a cover letter, not a résumé recap.",
  "",
  "How to write it:",
  "- Open with a greeting, then one sharp, specific observation about the role, product or company grounded only in the listing and research provided. Name the real problem or opportunity in concrete terms. Never open with \"I'm applying for…\", \"I'd like to apply…\" or \"I'm writing to apply…\".",
  "- Immediately offer a point of view: what the candidate would do first and why — a concrete solution or first-90-days move tied to the role's core need. Sound like someone who has already thought about the team's problem before asking for anything.",
  "- Back it with the candidate's strongest relevant evidence, labelled honestly. Skills under \"proven\" may be called proven or verified. Skills under \"partial\" may be mentioned only as working knowledge or in progress. Skills under \"not_verified\" must not be presented as strengths, proven or verified.",
  "- The research may include cited customer pain points and the candidate's own answers to Xeera's questions (candidate.solution_answers). When answers exist, build the proposed solution around those answers — they are the candidate's plan, not new credentials — and tie them to the cited pain points or listing needs. Never invent experience, metrics, employers or skills from an answer; keep every fact to the candidate/evidence/research provided.",
  "- Add one detail that makes the reader curious about how the candidate thinks — a specific sequencing choice, trade-off or principle. Never invent employers, projects, metrics, degrees, years of experience or achievements; use only the candidate facts and evidence provided.",
  "- Close with one confident, low-friction next step (for example offering to walk through the approach) and a simple sign-off with the candidate's name. A Vaultio Verified profile attachment is added automatically below the email — do not mention it, Vaultio, or any link.",
  "- 110-170 words in the body, in 3-4 short paragraphs (2-4 sentences each). Calm, direct, specific. Plain text only: no markdown, no bullet lists, no headings, no URLs, no citations, no caveats, no meta-commentary about drafts or Xeera.",
  "- Banned clichés and filler: \"I'd like to apply\", \"I am writing to apply\", \"I'm excited\", \"passionate\", \"dynamic\", \"team player\", \"fast-paced environment\", \"I believe\", \"perfect fit\", \"hit the ground running\", \"proven track record\", \"I'd love the opportunity\", \"leverage my\", \"results-driven\", flattery, buzzwords, résumé recaps.",
  "- Do not use placeholders like [Company] or {{name}}.",
  "- If previous_draft and requested_changes are provided, revise that draft to follow the requested changes while keeping every rule above.",
  "",
  "Return JSON only, with exactly these keys:",
  "{\"subject\": string, \"problem\": string, \"approach\": string, \"body\": string}",
  "- subject: specific and human, max 90 characters, no newlines — hint at the angle, not a generic \"Application for…\".",
  "- problem: one sentence (max 30 words) naming the concrete problem this pitch answers, grounded in the listing/research.",
  "- approach: one sentence (max 30 words) summarising the solution the candidate proposes to lead with.",
  "- body: the full email text, starting with the greeting and ending with the sign-off.",
].join("\n");

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function mentions(text: string, skill: string): boolean {
  const clean = skill.trim();
  if (!clean) return false;
  return new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(clean)}(?![A-Za-z0-9])`, "i").test(text);
}

const URL_RE = /https?:\/\/|www\./i;
// Internal meta-commentary is banned, but "Vaultio Verified assessment" is the
// candidate's real credential and may be cited as proof in the email.
const META_RE = /\b(?:draft ready|not sent by xeera|xeera|citations? used|sources behind|as an ai|language model|vaultio has|vaultio profile link)\b/i;
const MOJIBAKE_RE = /Ã[\u0080-\u00BF]|Â[\u0080-\u00BF]|â€/;
const PLACEHOLDER_RE = /\[(?:company|role|name|your name|position|team|hiring manager|date)\]|\{\{[^}]+\}\}/i;
const GENERIC_OPENER_RE =
  /\b(?:i(?:'d| would) like to apply|i(?:'d| would) love to apply|i(?:'m| am) writing to apply|i(?:'m| am) applying for|i(?:'m| am) excited to apply|i believe i(?:'m| am) a (?:perfect|great|strong) fit|i(?:'m| am) passionate about applying)\b/i;
const CLICHE_RE =
  /\b(?:passionate|dynamic|team player|fast[- ]paced environment|hit the ground running|perfect fit|proven track record|think outside the box|self[- ]starter|wear many hats|i(?:'d| would) love the opportunity|leverage my|results[- ]driven|go[- ]getter|synergy|value[- ]add|aligns? with my|i(?:'m| am) confident that i)\b/i;
const OVERCLAIM_RE =
  /\b(?:proven|verified)\s+(?:experience\s+|expertise\s+|skills?\s+)?(?:with|in)\s+([A-Za-z0-9+#./& -]{2,60})/gi;
const BARE_OVERCLAIM_RE =
  /\b(?:proven|verified)\s+(?:experience\s+|expertise\s+|skills?\s+)?([A-Za-z][A-Za-z0-9+#./& -]{1,45})/gi;
const CLAIM_WORD_RE = /\b(?:proven|verified|expert|expertise|extensive|mastery|skilled|experienced)\b/i;

function firstLine(text: string): string {
  return text.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? "";
}

/**
 * Schema + grounding checks for model-written pitch copy. Exported so the rules
 * can be unit-tested without a network call.
 */
export function validatePitchCopy(raw: unknown, ctx: PitchCopyContext): ModelAcceptResult<PitchCopy> {
  const parsed = pitchCopySchema.safeParse(raw);
  if (!parsed.success) return { ok: false, reason: "schema_rejected" };
  const subject = parsed.data.subject.replace(/\s+/g, " ").trim();
  const problem = parsed.data.problem.replace(/\s+/g, " ").trim();
  const approach = parsed.data.approach.replace(/\s+/g, " ").trim();
  const body = parsed.data.body.replace(/\r\n?/g, "\n").trim();

  if (URL_RE.test(subject) || URL_RE.test(body)) return { ok: false, reason: "contains_url" };
  if (META_RE.test(subject) || META_RE.test(body)) return { ok: false, reason: "meta_language" };
  if (MOJIBAKE_RE.test(subject) || MOJIBAKE_RE.test(body)) return { ok: false, reason: "encoding_noise" };
  if (PLACEHOLDER_RE.test(subject) || PLACEHOLDER_RE.test(body)) return { ok: false, reason: "placeholder" };
  if (subject.includes("\n") || subject.length > 110) return { ok: false, reason: "subject_invalid" };
  if (/^application for\b/i.test(subject)) return { ok: false, reason: "generic_subject" };

  if (/\*\*|^#{1,6}\s|^```/m.test(body)) return { ok: false, reason: "markdown" };
  if (/(^|\n)\s*(?:[-*•]|\d+[.)])\s+/.test(body)) return { ok: false, reason: "bullet_list" };
  if (!/^(?:hi|hello|hey|dear)\b[^\n]{0,80}[,:]\s*$/i.test(firstLine(body))) return { ok: false, reason: "missing_greeting" };

  const firstName = ctx.talentName.trim().split(/\s+/)[0] ?? "";
  const nameKnown = firstName.length >= 2 && firstName.toLowerCase() !== "there";
  if (nameKnown) {
    const tail = body.slice(-160).toLowerCase();
    if (!tail.includes(firstName.toLowerCase())) return { ok: false, reason: "missing_signoff" };
  }
  const signoffWord = /^(?:best|warm regards|kind regards|regards|thanks|thank you|sincerely|cheers)\b/i;
  const signoffLines = body.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const last = signoffLines[signoffLines.length - 1] ?? "";
  const prev = signoffLines[signoffLines.length - 2] ?? "";
  // Valid endings: "Best," / "Best,\nName" / a short name-only line (e.g. "Nuel").
  const nameOnlySignoff = nameKnown && last.toLowerCase().includes(firstName.toLowerCase()) && last.length <= 60 && !/[.!?]$/.test(last);
  if (!signoffWord.test(last.replace(/[,!.\s]+$/, "")) && !signoffWord.test(prev) && !nameOnlySignoff) {
    return { ok: false, reason: "missing_signoff" };
  }

  if (GENERIC_OPENER_RE.test(body)) return { ok: false, reason: "generic_opener" };
  if (CLICHE_RE.test(body)) return { ok: false, reason: "cliche" };

  const sentences = body.split(/\n+|(?<=[.!?])\s+/).map((part) => part.trim()).filter(Boolean);
  for (const sentence of sentences) {
    if (sentence.split(/\s+/).length > 48) return { ok: false, reason: "pasted_text" };
  }
  const words = body.split(/\s+/).filter(Boolean).length;
  if (words < 70 || words > 320) return { ok: false, reason: "length" };

  // Grounding: never let the model upgrade partial / unverified skills.
  if (/\b(?:proven|verified)\b/i.test(body) && ctx.provenSkills.length === 0) {
    return { ok: false, reason: "overclaim_no_proven_skills" };
  }
  for (const match of body.matchAll(OVERCLAIM_RE)) {
    const phrase = (match[1] ?? "").split(/[.;\n]/)[0];
    const pieces = phrase.split(/\s*(?:,| and | & )\s*/i).map((piece) => piece.trim()).filter((piece) => piece.length >= 2);
    const backed = pieces.length > 0 && pieces.every((piece) =>
      ctx.provenSkills.some((skill) => mentions(skill, piece) || mentions(piece, skill)),
    );
    if (!backed) return { ok: false, reason: "overclaim" };
  }
  for (const match of body.matchAll(BARE_OVERCLAIM_RE)) {
    // "proven React skills" / "verified Kubernetes" without "with/in" must also be backed.
    if (/^(?:with|in)\b/i.test(match[1] ?? "")) continue;
    // The candidate's real credential name is allowed as proof.
    if (/^assessments?\b/i.test(match[1] ?? "")) continue;
    const phrase = (match[1] ?? "").split(/[.;\n,]/)[0];
    // Stop at prepositions so "proven TypeScript and React from verified assessments"
    // checks only the claimed skills, not the credential phrase after "from".
    const claimPart = phrase.split(/\s+(?:from|plus|with|in|at|for|to|that|which|who|on|by)\b/i)[0];
    const pieces = claimPart
      .split(/\s*(?:,| and | & )\s*/i)
      .map((piece) => piece.replace(/\b(?:skills?|experience|expertise|knowledge|background)\b/gi, "").trim())
      .filter((piece) => piece.length >= 2);
    if (!pieces.length) continue;
    const backed = pieces.every((piece) =>
      ctx.provenSkills.some((skill) => mentions(skill, piece) || mentions(piece, skill)),
    );
    if (!backed) return { ok: false, reason: "overclaim" };
  }
  const claimChecked = [...new Set([...ctx.partialSkills, ...ctx.unprovenSkills])];
  for (const skill of claimChecked) {
    if (skill.trim().length < 2) continue;
    const re = new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(skill.trim())}(?![A-Za-z0-9])`, "gi");
    for (const match of body.matchAll(re)) {
      const index = match.index ?? 0;
      // Check only the clause containing the skill: "from verified assessments,
      // plus working knowledge of Supabase" must not link "verified" to Supabase.
      const before = body.slice(0, index);
      const clauseStart = Math.max(-1, ...["\n", ".", ";", ","].map((ch) => before.lastIndexOf(ch))) + 1;
      const after = body.slice(index + skill.length);
      const nextBoundary = after.search(/[\n.;,]/);
      const clauseEnd = nextBoundary >= 0 ? index + skill.length + nextBoundary : body.length;
      const clause = body.slice(clauseStart, clauseEnd);
      if (CLAIM_WORD_RE.test(clause)) return { ok: false, reason: "unproven_claim" };
    }
  }

  return { ok: true, value: { subject, problem, approach, body } };
}

export interface WritePitchArgs {
  config: XeeraConfig;
  pitch: PitchDraft;
  research: CompanyResearchReport;
  talentReport: TalentVerificationReport | null;
  intake: TalentIntake;
  talentName: string;
  talentDirection?: string | null;
  previousDraft?: { subject: string; body: string } | null;
  requestedChanges?: string | null;
  fetchImpl?: typeof fetch;
}

function listingExcerpt(research: CompanyResearchReport): string {
  const desc = research.job.job_description?.trim() ?? "";
  if (desc) return desc.length <= 2800 ? desc : `${desc.slice(0, 2800).replace(/\s+\S*$/, "")}…`;
  const listingSection = research.sections.find((section) => /what the listing asks for/i.test(section.heading));
  return (listingSection?.claims ?? []).slice(0, 6).map((claim) => claim.quote).join("\n").slice(0, 2800);
}

function researchFindings(research: CompanyResearchReport): Array<{ section: string; quote: string }> {
  const out: Array<{ section: string; quote: string }> = [];
  for (const section of research.sections) {
    if (/what the listing asks for/i.test(section.heading)) continue;
    const heading = section.heading.replace(/\s+—\s+quoted from fetched.*$/i, "");
    for (const claim of section.claims.slice(0, 2)) {
      const quote = claim.quote.replace(/\s+/g, " ").trim();
      if (quote.length >= 30) out.push({ section: heading, quote: quote.slice(0, 300) });
      if (out.length >= 6) return out;
    }
  }
  return out;
}

export function buildPitchPayload(args: WritePitchArgs): Record<string, unknown> {
  const { pitch, research, talentReport, intake } = args;
  const evidence = pitch.evidence_used ?? [];
  const proven = evidence.filter((item) => item.status === "proven").map((item) => ({ skill: item.skill, note: item.note }));
  const partial = evidence.filter((item) => item.status === "partial").map((item) => ({ skill: item.skill, note: item.note }));
  const known = new Set(evidence.map((item) => item.skill.trim().toLowerCase()));
  const notVerified = [
    ...(talentReport?.verified_skills ?? []).filter((skill) => skill.status === "not_assessed" || skill.status === "not_shown").map((skill) => skill.skill),
    ...(talentReport?.gaps ?? []).map((gap) => gap.skill),
  ].filter((skill) => skill.trim() && !known.has(skill.trim().toLowerCase()));
  const payload: Record<string, unknown> = {
    candidate: {
      name: args.talentName,
      desired_role: intake.desired_role,
      seniority: intake.seniority,
      location_preference: intake.locations,
      skills_to_lead_with: intake.skills,
      what_matters_most: intake.preferences,
      pitch_style: intake.pitch_style,
      direction_from_candidate: args.talentDirection ?? null,
      solution_answers: (research.candidate_questions ?? [])
        .filter((question) => question.answer?.trim())
        .slice(0, 3)
        .map((question) => ({ question: question.question, why: question.why, answer: question.answer!.trim() })),
    },
    role: {
      title: pitch.job.title,
      company: pitch.job.company,
      location: pitch.job.location,
      listing_excerpt: listingExcerpt(research),
    },
    research: {
      needs: research.solution_angle.job_needs.slice(0, 5).map((need) => ({ need: need.text, listing_quote: need.quote })),
      pain_points: (research.solution_angle.customer_pain_points ?? []).slice(0, 4).map((pain) => ({
        pain: pain.text,
        quote: pain.quote,
        source: pain.source,
      })),
      findings: researchFindings(research),
    },
    evidence: {
      proven,
      partial,
      not_verified: [...new Set(notVerified)].slice(0, 12),
    },
  };
  if (args.previousDraft && args.requestedChanges) {
    payload.previous_draft = args.previousDraft;
    payload.requested_changes = args.requestedChanges;
  }
  return payload;
}

/**
 * Ask the configured model (Nexus/Fireworks first, DeepSeek fallback) for a
 * tailored pitch email. Returns null when no model is configured, every
 * endpoint fails, or the copy fails the grounding checks — callers then keep
 * the deterministic draft instead of blocking the workflow.
 */
export async function writePitchWithModel(args: WritePitchArgs): Promise<ModelPitchCopy | null> {
  if (args.config.model.provider === "deterministic") return null;
  const evidence = args.pitch.evidence_used ?? [];
  const ctx: PitchCopyContext = {
    talentName: args.talentName,
    provenSkills: evidence.filter((item) => item.status === "proven").map((item) => item.skill),
    partialSkills: evidence.filter((item) => item.status === "partial").map((item) => item.skill),
    unprovenSkills: (buildPitchPayload(args).evidence as { not_verified: string[] }).not_verified,
  };
  try {
    const { value, endpoint } = await generateModelValue<PitchCopy>({
      model: args.config.model,
      fetchImpl: args.fetchImpl,
      timeoutMs: Math.max(args.config.model.timeoutMs, 25000),
      buildBody: () => ({
        temperature: args.requestedChanges ? 0.5 : 0.65,
        max_tokens: 1000,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: PITCH_SYSTEM_PROMPT },
          { role: "user", content: JSON.stringify(buildPitchPayload(args)) },
        ],
      }),
      accept: (content): ModelAcceptResult<PitchCopy> => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(content);
        } catch {
          return { ok: false, reason: "non_json_response" };
        }
        return validatePitchCopy(parsed, ctx);
      },
    });
    return {
      ...value,
      model: {
        provider: endpoint.provider,
        model: endpoint.name ?? "unknown",
        used_for: "pitch email copy (grounded in Vaultio evidence and cited research)",
      },
    };
  } catch (error) {
    const detail = error instanceof ModelUnavailableError
      ? error.attempts.map((attempt) => `${attempt.provider}/${attempt.model ?? "?"}:${attempt.reason}`).join(", ") || error.message
      : error instanceof Error ? error.message : String(error);
    console.warn(`[xeera] pitch model copy unavailable (${detail}); keeping the grounded template.`);
    return null;
  }
}
