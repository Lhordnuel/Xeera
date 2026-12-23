import type { EvidenceStatus, SourcedJob, TalentIntake } from "../../shared/domain";
import { titleMatchesRole } from "./jobBoards";

/**
 * Public listing data that may be shared across talent workspaces. Deliberately
 * excludes every workspace-private field (ids, match reasons from the finder,
 * organisation, user, evidence, pitch, conversation).
 */
export interface PublicOpportunity {
  fingerprint: string;
  title: string;
  company: string | null;
  location: string | null;
  url: string | null;
  snippet: string | null;
  description: string | null;
  salary: string | null;
  job_type: string | null;
  required_skills: string[];
  source_label: string;
  board: string | null;
  source_kind: SourcedJob["source"];
  confidence: SourcedJob["confidence"];
  posted_at: string | null;
  retrieved_at: string;
}

function normalizeUrlKey(url: string | null | undefined): string {
  const raw = (url ?? "").trim().toLowerCase();
  if (!raw) return "";
  return raw
    .replace(/^https?:\/\//, "")
    .replace(/^www\./, "")
    .replace(/[?#].*$/, "")
    .replace(/\/+$/, "");
}

function slug(value: string | null | undefined): string {
  return (value ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().replace(/\s+/g, "-");
}

/** Stable identity for a public listing: normalized URL, else company+title+location. */
export function opportunityFingerprint(job: Pick<SourcedJob, "url" | "company" | "title" | "location">): string {
  const urlKey = normalizeUrlKey(job.url);
  if (urlKey.length >= 6) return `url:${urlKey}`;
  return `job:${slug(job.company)}|${slug(job.title)}|${slug(job.location)}`;
}

/** Extract only the public listing fields from a sourced job. */
export function publicOpportunityFromJob(job: SourcedJob): PublicOpportunity {
  return {
    fingerprint: opportunityFingerprint(job),
    title: job.title.trim().slice(0, 200) || "Untitled role",
    company: job.company?.trim() || null,
    location: job.location?.trim() || null,
    url: job.url?.trim() || null,
    snippet: job.snippet?.trim().slice(0, 400) || null,
    description: job.description?.trim().slice(0, 2000) || null,
    salary: job.salary?.trim() || null,
    job_type: job.job_type?.trim() || null,
    required_skills: [...new Set((job.required_skills ?? []).map((skill) => skill.trim()).filter(Boolean))].slice(0, 20),
    source_label: job.source_label,
    board: job.board ?? null,
    source_kind: job.source,
    confidence: job.confidence,
    posted_at: job.posted_at ?? null,
    retrieved_at: job.retrieved_at,
  };
}

const STOPWORDS = new Set([
  "the", "and", "for", "with", "of", "in", "at", "to", "a", "an", "or", "on", "by", "as", "is", "are",
  "senior", "junior", "mid", "lead", "staff", "principal", "head", "chief", "manager", "director",
  "role", "job", "full", "part", "time", "level", "years", "year", "experience", "remote", "hybrid",
  "onsite", "office", "based", "team", "work",
]);

function tokens(value: string | null | undefined): string[] {
  return (value ?? "")
    .toLowerCase()
    .split(/[^a-z0-9+#]+/)
    .map((word) => word.replace(/^[+#]+|[+#]+$/g, ""))
    .filter((word) => word.length >= 2 && !STOPWORDS.has(word));
}

function containsSkill(jobText: string, skill: string): boolean {
  // Whole-word match for every skill length: "Java" never matches "JavaScript",
  // "Excel" never matches "excellent".
  const needle = skill.trim().toLowerCase();
  if (!needle) return false;
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`, "i").test(jobText);
}

export interface OpportunityMatch {
  score: number;
  reasons: string[];
}

/**
 * Score a public opportunity against ONE talent's own brief and verified
 * evidence. Reasons mention only that talent's own profile — never where the
 * listing came from or who else looked at it.
 */
export function matchOpportunityForTalent(
  opportunity: Pick<PublicOpportunity, "title" | "company" | "location" | "snippet" | "description" | "required_skills" | "job_type">,
  talent: {
    intake: TalentIntake;
    skills: Array<{ skill: string; status: EvidenceStatus }>;
  },
): OpportunityMatch | null {
  const { intake, skills } = talent;
  const jobText = [
    opportunity.title,
    opportunity.company ?? "",
    opportunity.location ?? "",
    opportunity.job_type ?? "",
    opportunity.snippet ?? "",
    opportunity.description ?? "",
    opportunity.required_skills.join(" "),
  ]
    .join(" ")
    .toLowerCase();

  const roleTokensList = [...new Set(tokens(intake.desired_role))];
  const desiredRole = intake.desired_role?.trim() ?? "";
  const matchedRoleTokens = roleTokensList.filter((token) => jobText.includes(token));
  const roleMatched = Boolean(desiredRole) && titleMatchesRole(opportunity.title, desiredRole);

  const verified = skills
    .filter((skill) => skill.status === "proven" || skill.status === "partial")
    .filter((skill) => containsSkill(jobText, skill.skill));
  const provenMatches = verified.filter((skill) => skill.status === "proven");
  const partialMatches = verified.filter((skill) => skill.status === "partial");
  const intakeSkills = [...new Set(
    (intake.skills ?? "")
      .split(/[,;/]/)
      .map((skill) => skill.trim())
      .filter((skill) => skill.length >= 2),
  )].filter((skill) => containsSkill(jobText, skill));
  const verifiedMatched = verified.length > 0;

  // Require a real signal: a target-role overlap or verified evidence overlap.
  if (!roleMatched && !verifiedMatched) return null;

  const locationStop = new Set(["new", "city", "area", "based", "metro", "greater", "the", "and", "open", "relocate", "relocation", "anywhere"]);
  const locationTokens = (intake.locations ?? "")
    .toLowerCase()
    .split(/[^a-z0-9+#]+/)
    .filter((token) => token.length >= 3 && !locationStop.has(token));
  const jobLocation = (opportunity.location ?? "").toLowerCase();
  const locationMatched = locationTokens.length > 0 && locationTokens.some((token) => jobLocation.includes(token));

  const score =
    (roleMatched ? Math.max(3, Math.min(9, matchedRoleTokens.length * 3)) : 0) +
    provenMatches.length * 4 +
    partialMatches.length * 2 +
    Math.min(3, intakeSkills.length) +
    (locationMatched ? 2 : 0);
  if (score < 4) return null;

  const reasons: string[] = [];
  if (roleMatched && intake.desired_role) {
    reasons.push(`Matches your target role: ${intake.desired_role}`);
  }
  if (provenMatches.length) {
    reasons.push(`Uses your proven skill${provenMatches.length === 1 ? "" : "s"}: ${provenMatches.map((skill) => skill.skill).slice(0, 4).join(", ")}`);
  }
  if (partialMatches.length) {
    reasons.push(`Uses your partial skill${partialMatches.length === 1 ? "" : "s"}: ${partialMatches.map((skill) => skill.skill).slice(0, 4).join(", ")}`);
  }
  if (intakeSkills.length && !verifiedMatched) {
    reasons.push(`Mentions ${intakeSkills.slice(0, 4).join(", ")} from your search brief`);
  }
  if (locationMatched && opportunity.location) {
    reasons.push(`Location fits your brief: ${opportunity.location}`);
  }
  if (!reasons.length) return null;
  return { score, reasons: reasons.slice(0, 4) };
}
