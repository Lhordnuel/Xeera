import type {
  CompanyResearchReport,
  EvidenceStatus,
  FocusSolutionPlan,
  TalentIntake,
  TalentVerificationReport,
} from "../../shared/domain";

/** Xeera recommends going deep on 3 companies each week. */
export const WEEKLY_FOCUS_SIZE = 3;
/** Hard cap on pitch drafts created per talent per week (one per company). */
export const WEEKLY_PITCH_CAP = 10;

/** Plain-language explanation of why focus beats volume, used in chat and cards. */
export const FOCUS_PHILOSOPHY =
  "The aim is to get you seen and hired, not to spray applications. Three well-researched companies with a tailored solution and follow-through beat twenty generic pitches — that's why Xeera proposes 3 each week and caps pitch drafts at 10.";

function localParts(now: Date, offsetMinutes: number): { y: number; m: number; d: number; dow: number; date: string } {
  const local = new Date(now.getTime() + offsetMinutes * 60_000);
  const y = local.getUTCFullYear();
  const m = local.getUTCMonth() + 1;
  const d = local.getUTCDate();
  const dow = local.getUTCDay(); // 0 Sun .. 6 Sat
  const date = `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  return { y, m, d, dow, date };
}

/** Local calendar date (YYYY-MM-DD) for the user's timezone offset. */
export function localDateString(now: Date, offsetMinutes: number): string {
  return localParts(now, offsetMinutes).date;
}

/** Local weekday (0 = Sunday … 6 = Saturday) for the user's timezone offset. */
export function localWeekday(now: Date, offsetMinutes: number): number {
  return localParts(now, offsetMinutes).dow;
}

/** Monday (YYYY-MM-DD) of the local week containing `now`. */
export function weekStartFor(now: Date, offsetMinutes: number): string {
  const parts = localParts(now, offsetMinutes);
  const mondayOffset = (parts.dow + 6) % 7; // days since Monday
  const monday = new Date(Date.UTC(parts.y, parts.m - 1, parts.d - mondayOffset));
  return `${monday.getUTCFullYear()}-${String(monday.getUTCMonth() + 1).padStart(2, "0")}-${String(monday.getUTCDate()).padStart(2, "0")}`;
}

/** Sunday (YYYY-MM-DD) ending the week that starts on `weekStart`. */
export function weekEndFor(weekStart: string): string {
  const [y, m, d] = weekStart.split("-").map(Number);
  const sunday = new Date(Date.UTC(y, (m ?? 1) - 1, (d ?? 1) + 6));
  return `${sunday.getUTCFullYear()}-${String(sunday.getUTCMonth() + 1).padStart(2, "0")}-${String(sunday.getUTCDate()).padStart(2, "0")}`;
}

/** UTC instant range [start, end) for the local week starting on `weekStart`. */
export function weekRangeUtc(weekStart: string, offsetMinutes: number): { startIso: string; endIso: string } {
  const [y, m, d] = weekStart.split("-").map(Number);
  const startMs = Date.UTC(y, (m ?? 1) - 1, d ?? 1) - offsetMinutes * 60_000;
  return { startIso: new Date(startMs).toISOString(), endIso: new Date(startMs + 7 * 24 * 60 * 60 * 1000).toISOString() };
}

const STATUS_TEXT: Record<EvidenceStatus, string> = {
  proven: "proven by Vaultio Verified assessment",
  partial: "partial evidence — not yet fully verified",
  not_shown: "not shown",
  not_assessed: "not assessed",
};

/**
 * Build a grounded solution plan for one company from the cited company
 * research and the talent's Vaultio-labelled verification report. Nothing is
 * invented: needs quote the research, evidence comes from the verified report,
 * and cautions carry over. This is the starting point the talent refines with
 * Xeera in chat before the single tailored pitch is drafted.
 */
export function buildSolutionPlan(
  research: CompanyResearchReport,
  talentReport: TalentVerificationReport | null,
): FocusSolutionPlan {
  const citationById = new Map(research.citations.map((citation) => [citation.id, citation]));
  const company_need = research.solution_angle.job_needs.slice(0, 6).map((need) => ({
    text: need.text,
    quote: need.quote,
    citation_url: citationById.get(need.citation_id)?.url ?? null,
  }));
  const evidence_to_lead = (talentReport?.verified_skills ?? [])
    .filter((skill) => skill.status === "proven" || skill.status === "partial")
    .slice(0, 6)
    .map((skill) => ({ skill: skill.skill, status: skill.status, note: skill.summary }));
  const unproven = [
    ...(talentReport?.verified_skills ?? []).filter((skill) => skill.status !== "proven" && skill.status !== "partial").map((skill) => skill.skill),
    ...(talentReport?.gaps ?? []).filter((gap) => gap.status === "not_shown" || gap.status === "not_assessed").map((gap) => gap.skill),
  ];
  const uniqueUnproven = [...new Set(unproven)].slice(0, 6);

  const topNeed = company_need[0]?.text ?? null;
  const topEvidence = evidence_to_lead[0] ?? null;
  const outreach_angle = topEvidence && topNeed
    ? `Open with your ${topEvidence.skill} (${STATUS_TEXT[topEvidence.status]}) and connect it to one concrete need from the listing: “${topNeed}”. Reference the cited source and propose one specific next step instead of a generic “I'm interested” line.`
    : topEvidence
      ? `Open with your ${topEvidence.skill} (${STATUS_TEXT[topEvidence.status]}) and tie it to the role's most concrete requirement from the listing. Propose one specific next step.`
      : topNeed
        ? `Open with one specific, cited observation about the company's need (“${topNeed}”) and your genuine motivation. Do not claim any unverified skill.`
        : "Open with one specific, cited observation from the company research and your genuine motivation. Do not claim any unverified skill.";

  const steps = [
    "Read the cited needs and the evidence Xeera suggests leading with.",
    "Refine the angle with Xeera in chat — e.g. “changes for focus 2: lead with the payments migration project”.",
    "Draft the single tailored pitch for this company and review every claim.",
    "Approve it, then copy or export and send it yourself — Xeera never sends anything.",
  ];

  const cautions = [...research.solution_angle.cautions];
  if (uniqueUnproven.length) cautions.push(`Not claimed as verified: ${uniqueUnproven.join(", ")}.`);
  if (!evidence_to_lead.length) {
    cautions.push("No skills are verified in Vaultio yet, so the solution leads with cited company needs and motivation — not skill claims.");
  }

  return {
    company_need,
    proposed_approach: research.solution_angle.summary,
    evidence_to_lead,
    outreach_angle,
    steps,
    cautions,
    citations: research.citations.slice(0, 6).map((citation) => ({
      url: citation.url,
      title: citation.title,
      quote: citation.quote,
    })),
  };
}

/**
 * Explain the consequences of drafting a pitch outside the week's 3 focus
 * companies. Returns null when the pitch is for a focus company and within it.
 */
export function focusWarningForPitch(args: {
  company: string | null;
  roleTitle: string;
  focusCompanies: Array<{ company: string | null; roleTitle: string }>;
  pitchCountThisWeek: number;
  focusStatus: "proposed" | "confirmed" | "none";
}): string | null {
  const { company, roleTitle, focusCompanies, pitchCountThisWeek, focusStatus } = args;
  const inFocus = focusCompanies.some((item) => {
    if (company && item.company) return company.trim().toLowerCase() === item.company.trim().toLowerCase();
    return item.roleTitle.trim().toLowerCase() === roleTitle.trim().toLowerCase();
  });
  if (inFocus) {
    if (pitchCountThisWeek <= WEEKLY_FOCUS_SIZE) return null;
    const remainingInFocus = Math.max(0, WEEKLY_PITCH_CAP - pitchCountThisWeek);
    return [
      `Reality check: you're now at ${pitchCountThisWeek} of ${WEEKLY_PITCH_CAP} pitch drafts this week — even for a focus company, that's a lot of drafts in one week.`,
      `More pitches means less research per company, thinner tailoring and weaker follow-up — which is exactly how good candidates get overlooked. ${FOCUS_PHILOSOPHY}`,
      remainingInFocus > 0
        ? `You have ${remainingInFocus} draft${remainingInFocus === 1 ? "" : "s"} left before Xeera's hard weekly cap of ${WEEKLY_PITCH_CAP} (resets Monday).`
        : `That uses the last of this week's ${WEEKLY_PITCH_CAP} drafts — the cap resets Monday.`,
    ].join(" ");
  }

  const remaining = Math.max(0, WEEKLY_PITCH_CAP - pitchCountThisWeek);
  const label = company ? `${company}` : `this ${roleTitle} role`;
  const focusNote = focusCompanies.length
    ? `your ${WEEKLY_FOCUS_SIZE} focus companies (${focusCompanies.map((item, index) => `#${index + 1} ${item.company ?? item.roleTitle}`).join(", ")})`
    : `the ${WEEKLY_FOCUS_SIZE} companies Xeera picks for you each week`;
  const confirmNote = focusStatus === "proposed"
    ? " Confirm this week's 3 first so the deep research and solution work goes where it counts."
    : "";
  return [
    `Reality check: ${label} isn't one of ${focusNote}, and you're now at ${pitchCountThisWeek} of ${WEEKLY_PITCH_CAP} pitch drafts this week.`,
    `Spreading wider than ${WEEKLY_FOCUS_SIZE} usually means less research per company, thinner tailoring and weaker follow-up — which is exactly how good candidates get overlooked. ${FOCUS_PHILOSOPHY}`,
    remaining > 0
      ? `You have ${remaining} draft${remaining === 1 ? "" : "s"} left before Xeera's hard weekly cap of ${WEEKLY_PITCH_CAP} (resets Monday).${confirmNote}`
      : `That uses the last of this week's ${WEEKLY_PITCH_CAP} drafts — the cap resets Monday.${confirmNote}`,
  ].join(" ");
}

export function focusSummaryForIntake(intake: TalentIntake): string {
  const parts = [
    intake.desired_role ? `target role: ${intake.desired_role}` : null,
    intake.locations ? `locations: ${intake.locations}` : null,
    intake.seniority ? `seniority: ${intake.seniority}` : null,
  ].filter(Boolean);
  return parts.join("; ");
}
