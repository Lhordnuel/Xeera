import type {
  Citation,
  CompanyResearchReport,
  EvidenceStatus,
  PitchAttachment,
  PitchDraft,
  PitchExport,
  PitchRecipient,
  PitchRecipientDraft,
  TalentIntake,
  TalentVerificationReport,
} from "../../shared/domain";
import { newId, nowIso } from "../crypto";

export const PITCH_DELIVERY_NOTE =
  "Not sent by Xeera. Xeera has no mailbox access — review it, approve it, then copy or export it and send it yourself.";

const PROFILE_FOOTER_MARKER = "Vaultio Verified profile:";

/**
 * Build the Vaultio Verified profile attachment for a pitch: public share link
 * (only when the candidate made the profile public AND shares it with
 * recruiters) plus the proven/partial skill summary shown in the card.
 */
export function buildPitchAttachment(
  talentReport: TalentVerificationReport | null,
  fallbackName: string,
): PitchAttachment | null {
  if (!talentReport) return null;
  const proven = talentReport.verified_skills.filter((skill) => skill.status === "proven");
  const partial = talentReport.verified_skills.filter((skill) => skill.status === "partial");
  const url = talentReport.talent.verified_profile_url ?? null;
  if (!proven.length && !partial.length && !url) return null;
  const checkForSkill = (skill: string) =>
    talentReport.assessment_checks.find((check) =>
      !check.expired
      && check.overall_score !== null
      && check.skill_names.some((name) => name.trim().toLowerCase() === skill.trim().toLowerCase()),
    );
  return {
    kind: "vaultio_verified_profile",
    label: "Vaultio Verified profile",
    url,
    name: talentReport.talent.full_name?.trim() || fallbackName,
    headline: talentReport.talent.profession?.trim() || talentReport.talent.target_roles?.[0]?.trim() || null,
    verified_skills: proven.map((item) => {
      const check = checkForSkill(item.skill);
      return { skill: item.skill, score: check?.overall_score ?? null, grade: check?.grade ?? null, note: item.summary };
    }),
    partial_skills: partial.map((item) => item.skill),
    note: url
      ? null
      : "No public Vaultio Verified profile link is attached yet — make your verified profile public and allow recruiter sharing in Vaultio, then re-draft the pitch to add it.",
  };
}

/** Remove the attached profile footer from an email body (e.g. before a model revision). */
export function stripProfileFooter(body: string): string {
  const index = body.lastIndexOf(`\n\n${PROFILE_FOOTER_MARKER}`);
  return index >= 0 ? body.slice(0, index).trimEnd() : body.trimEnd();
}

/** Footer appended after the email signature so the recruiter gets the verified profile link. */
export function profileFooter(attachment: PitchAttachment | null | undefined): string {
  if (!attachment?.url) return "";
  const lines = [`${PROFILE_FOOTER_MARKER} ${attachment.url}`];
  const verified = attachment.verified_skills.slice(0, 4).map((item) => {
    const detail = item.score !== null ? ` — ${item.score}/100${item.grade ? `, grade ${item.grade}` : ""}` : "";
    return `${item.skill}${detail}`;
  });
  if (verified.length) lines.push(`Verified on Vaultio: ${verified.join(" · ")}`);
  if (attachment.partial_skills.length) lines.push(`In progress: ${attachment.partial_skills.slice(0, 4).join(", ")}`);
  return `\n\n${lines.join("\n")}`;
}

const STATUS_TEXT: Record<EvidenceStatus, string> = {
  proven: "proven by Vaultio Verified assessment",
  partial: "partial evidence — not yet fully verified",
  not_shown: "not shown",
  not_assessed: "not assessed",
};

const GREETING_LINE_RE = /^(?:hi|hello|hey|dear)\b[^\n]{0,80}[,:]\s*$/i;

export interface BuildPitchInput {
  id?: string;
  organizationId: string;
  userId: string;
  research: CompanyResearchReport;
  talentReport: TalentVerificationReport | null;
  intake: TalentIntake;
  talentName: string;
  /** The talent's own direction from the focus solution chat, when one exists. */
  talentDirection?: string | null;
  now?: string;
}

function cleanLabel(value: string): string {
  return value.replace(/\s+/g, " ").trim().replace(/^[•·\-–—\s]+/, "").replace(/[.;:,]+$/, "");
}

function clipLabel(value: string, max: number): string {
  const clean = cleanLabel(value);
  return clean.length <= max ? clean : `${clean.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

/** Clip a verbatim quote without stripping its sentence punctuation. */
function clipQuote(value: string, max: number): string {
  const clean = value.replace(/\s+/g, " ").trim();
  return clean.length <= max ? clean : `${clean.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

function joinList(items: string[], conjunction = "and"): string {
  const list = items.map((item) => item.trim()).filter(Boolean);
  if (list.length === 0) return "";
  if (list.length === 1) return list[0];
  if (list.length === 2) return `${list[0]} ${conjunction} ${list[1]}`;
  return `${list.slice(0, -1).join(", ")}, ${conjunction} ${list[list.length - 1]}`;
}

function replaceGreeting(body: string, nextGreeting: string): string {
  const lines = body.split("\n");
  const index = lines.findIndex((line) => line.trim().length > 0);
  if (index >= 0 && GREETING_LINE_RE.test(lines[index].trim())) {
    lines[index] = nextGreeting;
    return lines.join("\n");
  }
  return `${nextGreeting}\n\n${body}`;
}

/**
 * Draft the talent's pitch strictly from the cited research report and the
 * Vaultio-labelled verification report. The email body is a real, sendable
 * email (problem → approach → honest evidence → next step): sources, caveats
 * and evidence labels live on the draft object, never pasted into the email.
 * Built deterministically so a claim can never appear in the pitch unless it
 * exists in the evidence or a citation. When a model is configured,
 * `writePitchWithModel` can rewrite the copy and `applyPitchCopy` swaps it in.
 */
export function buildPitchDraft(input: BuildPitchInput): PitchDraft {
  const now = input.now ?? nowIso();
  const { research, talentReport, intake } = input;
  const job = research.job;
  const name = input.talentName?.trim() || "The candidate";
  const company = job.company?.trim() || null;
  const roleLabel = job.title.trim();

  const citationById = new Map(research.citations.map((citation) => [citation.id, citation]));
  const usedCitationIds: string[] = [];
  const cite = (id: string) => {
    if (citationById.has(id) && !usedCitationIds.includes(id)) usedCitationIds.push(id);
    return citationById.get(id) ?? null;
  };

  // Evidence used: only proven / partial skills from the Vaultio report, proven first.
  const rank = { proven: 3, partial: 1, not_shown: 0, not_assessed: 0 } as const;
  const evidence_used = [...(talentReport?.verified_skills ?? [])]
    .filter((skill) => skill.status === "proven" || skill.status === "partial")
    .sort((a, b) => rank[b.status] - rank[a.status])
    .slice(0, 6)
    .map((skill) => ({ skill: skill.skill, status: skill.status, note: skill.summary }));
  const unproven = (talentReport?.verified_skills ?? [])
    .filter((skill) => skill.status === "not_assessed" || skill.status === "not_shown")
    .map((skill) => skill.skill)
    .concat((talentReport?.gaps ?? []).filter((gap) => gap.status === "not_shown" || gap.status === "not_assessed").map((gap) => gap.skill));
  const uniqueUnproven = [...new Set(unproven)].slice(0, 8);

  // Cite every citation referenced by the research claims (so the draft keeps
  // the same sources the report relied on, shown under "Why this is grounded").
  for (const need of research.solution_angle.job_needs) cite(need.citation_id);
  const painPoints = research.solution_angle.customer_pain_points ?? [];
  for (const pain of painPoints) cite(pain.citation_id);
  for (const section of research.sections) {
    for (const claim of section.claims) {
      for (const id of claim.citation_ids) cite(id);
    }
  }
  const citations_used = usedCitationIds.map((id) => {
    const citation = citationById.get(id)!;
    return { id: citation.id, url: citation.url, title: citation.title, quote: citation.quote, fetched_at: citation.fetched_at };
  });

  // The core needs named by the listing, cleaned into short labels.
  const needLabels = [...new Set(
    research.solution_angle.job_needs
      .map((need) => clipLabel(need.text, 90))
      .filter(Boolean),
  )].slice(0, 3);
  const topNeed = needLabels[0] ?? null;
  const topPain = painPoints[0] ?? null;
  // The candidate's own answers to Xeera's research questions — used as their
  // proposed plan, never as new proof of skills.
  const solutionAnswers = (research.candidate_questions ?? [])
    .filter((question) => question.answer?.trim())
    .map((question) => ({ question: question.question, answer: question.answer!.replace(/\s+/g, " ").trim() }))
    .slice(0, 3);

  // The problem this pitch answers (grounded in cited customer pain and/or the listing).
  let problem: string;
  if (topPain) {
    const painQuote = clipQuote(topPain.quote, 160);
    const alsoNeeds = needLabels.length ? `, alongside ${joinList(needLabels)}` : "";
    const painLabel = topPain.source === "customer_review" ? "a cited customer-review pain point" : "a cited community-post concern";
    problem = `${company ?? "The company"} has ${painLabel}: “${painQuote}”. I'd read this ${roleLabel} role as a chance to help address that${alsoNeeds}.`;
  } else if (needLabels.length) {
    problem = `The way I read this role, it lives or dies on ${joinList(needLabels)}.`;
  } else if (company) {
    problem = `${company} is hiring a ${roleLabel}${job.location ? ` in ${job.location}` : ""}, and the listing is the clearest brief on what the team needs solved first.`;
  } else {
    problem = `The ${roleLabel} role is the clearest brief on what the team needs solved first.`;
  }

  // A concrete first move, tied to the candidate's own plan, the strongest
  // evidence and the top need/pain point.
  const evidenceNames = evidence_used.map((item) => item.skill);
  const supportingEvidence = evidenceNames.filter((skill) => !topNeed || skill.toLowerCase() !== topNeed.toLowerCase());
  const planAnswer = solutionAnswers[0]?.answer ?? "";
  let approach: string;
  if (planAnswer) {
    const planText = planAnswer.length <= 360 ? planAnswer : `${planAnswer.slice(0, 359).trimEnd()}…`;
    const closePlan = /[.!?]$/.test(planText) ? planText : `${planText}.`;
    approach = `My plan: ${closePlan}${supportingEvidence.length ? ` I'd bring ${joinList(supportingEvidence.slice(0, 3))} to make that real.` : ""}`;
  } else if (topNeed && supportingEvidence.length) {
    approach = `My first move would be to get close to ${topNeed} — where the role creates the most leverage — and put ${joinList(supportingEvidence.slice(0, 3))} to work on one focused, measurable improvement before widening scope.`;
  } else if (topNeed) {
    approach = `My first move would be to get close to ${topNeed} — where the role creates the most leverage — and ship one focused, measurable improvement before widening scope.`;
  } else {
    approach = "My first move would be to get close to the team's real workflow, find the highest-friction handoff, and ship one focused, measurable improvement before widening scope.";
  }

  const evidenceLines = evidence_used.length
    ? evidence_used.map((item) => `• ${item.skill} — ${STATUS_TEXT[item.status]}. ${item.note}`)
    : ["• No skills are verified in Vaultio yet, so this pitch leads with the role's needs and motivation rather than claiming skills that aren't backed by evidence."];

  const attachment = buildPitchAttachment(talentReport, name);
  const caveats: string[] = [...research.solution_angle.cautions];
  if (solutionAnswers.length) {
    caveats.push("Your answers are your own proposed approach, used to tailor the pitch — not Vaultio-verified evidence.");
  }
  if (uniqueUnproven.length) caveats.push(`Not claimed as verified: ${uniqueUnproven.join(", ")}.`);
  const partial = evidence_used.filter((item) => item.status === "partial").map((item) => item.skill);
  if (partial.length) caveats.push(`Labelled partial (not verified): ${partial.join(", ")}.`);
  if (attachment?.note) caveats.push(attachment.note);
  const recipients: PitchRecipient[] = (research.enrichment?.decision_makers ?? []).slice(0, 3).map((contact) => ({
    name: contact.name,
    role: contact.role,
    company: contact.company,
    email: contact.email,
    linkedin_url: contact.linkedin_url,
    source: contact.source,
    caveat: contact.caveat,
  }));
  if (recipients.length) {
    caveats.push(
      "Recipient suggestions are public profiles, not consent or a guaranteed inbox. Verify the person and personalise before sending.",
    );
  }

  const subject = `Application for ${roleLabel}${company ? ` — ${company}` : ""}`;
  const greeting = company ? `Hi ${company} hiring team,` : "Hi hiring team,";
  const parts: string[] = [];
  parts.push(greeting);
  parts.push(`I'm ${name}. I've been looking closely at the ${roleLabel} role${company ? ` at ${company}` : ""}, and I'd rather offer a point of view than send a standard application.`);
  parts.push(problem);
  if (input.talentDirection && input.talentDirection.trim()) {
    parts.push(`The angle I want to lead with: ${input.talentDirection.trim()}`);
  }
  parts.push(approach);
  if (solutionAnswers.length > 1) {
    const extra = solutionAnswers.slice(1).map((item) => {
      const text = item.answer.length <= 300 ? item.answer : `${item.answer.slice(0, 299).trimEnd()}…`;
      return /[.!?…]$/.test(text) ? text : `${text}.`;
    });
    parts.push(`More on how I'd approach it: ${extra.join(" ")}`);
  }
  parts.push(`What I bring, labelled honestly:\n${evidenceLines.join("\n")}`);
  parts.push("If that's the kind of problem you want solved first, I'd welcome a short conversation about how I'd approach the first few weeks.");
  parts.push(`Best,\n${name}`);
  const body = `${parts.join("\n\n")}${profileFooter(attachment)}`;

  const recipientDrafts: PitchRecipientDraft[] = recipients.map((recipient) => {
    const firstName = recipient.name?.trim().split(/\s+/)[0];
    const recipientGreeting = firstName
      ? `Hi ${firstName},`
      : recipient.company || company
        ? `Hi ${recipient.company ?? company} hiring team,`
        : "Hi hiring team,";
    return { recipient, subject, body: replaceGreeting(body, recipientGreeting) };
  });

  return {
    id: input.id ?? newId(),
    organization_id: input.organizationId,
    user_id: input.userId,
    research_report_id: research.id,
    sourced_job_id: job.sourced_job_id,
    created_at: now,
    updated_at: now,
    status: "draft",
    delivery: "draft_ready_not_sent",
    delivery_note: PITCH_DELIVERY_NOTE,
    job: {
      title: job.title,
      company: job.company,
      location: job.location,
      url: job.url,
      source: job.source,
    },
    subject,
    body,
    problem,
    approach,
    talent_direction: input.talentDirection ?? null,
    solution_answers_used: solutionAnswers,
    model: { provider: "deterministic", model: "grounded-template", used_for: "pitch email copy (deterministic template)" },
    attachment,
    evidence_used,
    citations_used,
    recipients,
    recipient_drafts: recipientDrafts,
    caveats,
    approved_at: null,
    approved_by: null,
    feedback: null,
    sent_by_xeera: false,
    export_formats: ["text", "markdown", "json", "mailto"],
  };
}

export interface PitchCopyInput {
  subject: string;
  body: string;
  problem?: string | null;
  approach?: string | null;
  model?: PitchDraft["model"];
}

/**
 * Swap model-written copy into a grounded draft. Subject, body, problem,
 * approach and the recipient-specific greetings are replaced; evidence,
 * citations, caveats and approval state stay exactly as built from the
 * Vaultio report and the cited research.
 */
export function applyPitchCopy(base: PitchDraft, copy: PitchCopyInput): PitchDraft {
  const subject = copy.subject.replace(/\s+/g, " ").trim();
  const body = `${stripProfileFooter(copy.body.replace(/\r\n?/g, "\n"))}${profileFooter(base.attachment)}`;
  const recipient_drafts: PitchRecipientDraft[] = (base.recipients ?? []).map((recipient) => {
    const firstName = recipient.name?.trim().split(/\s+/)[0];
    const recipientGreeting = firstName
      ? `Hi ${firstName},`
      : recipient.company || base.job.company
        ? `Hi ${recipient.company ?? base.job.company} hiring team,`
        : "Hi hiring team,";
    return { recipient, subject, body: replaceGreeting(body, recipientGreeting) };
  });
  return {
    ...base,
    subject,
    body,
    problem: copy.problem ?? base.problem ?? null,
    approach: copy.approach ?? base.approach ?? null,
    model: copy.model ?? base.model ?? null,
    recipient_drafts,
  };
}

const EXTENSIONS: Record<PitchExport["format"], string> = {
  text: "txt",
  markdown: "md",
  json: "json",
  mailto: "txt",
};

/**
 * Render an approved draft for copy/download/mailto. Never sends anything.
 * Text/markdown/mailto exports contain only the email itself so it can be
 * pasted or opened directly; the "not sent" status stays on the export object,
 * the JSON export and the UI.
 */
export function renderPitchExport(pitch: PitchDraft, format: PitchExport["format"], exportedAt = nowIso()): PitchExport {
  const base = `xeera-pitch-${pitch.id.slice(0, 8)}`;
  let content: string;
  let mailtoUrl: string | null = null;
  if (format === "json") {
    content = JSON.stringify(
      {
        id: pitch.id,
        status: pitch.status,
        delivery: pitch.delivery,
        delivery_note: pitch.delivery_note,
        sent_by_xeera: false,
        exported_at: exportedAt,
        subject: pitch.subject,
        body: pitch.body,
        problem: pitch.problem ?? null,
        approach: pitch.approach ?? null,
        solution_answers_used: pitch.solution_answers_used ?? [],
        attachment: pitch.attachment ?? null,
        job: pitch.job,
        evidence_used: pitch.evidence_used,
        citations_used: pitch.citations_used,
        recipients: pitch.recipients ?? [],
        recipient_drafts: pitch.recipient_drafts ?? [],
        caveats: pitch.caveats,
        approved_at: pitch.approved_at,
        approved_by: pitch.approved_by,
      },
      null,
      2,
    );
  } else if (format === "markdown") {
    content = `# ${pitch.subject}\n\n${pitch.body}\n`;
  } else if (format === "mailto") {
    mailtoUrl = `mailto:?subject=${encodeURIComponent(pitch.subject)}&body=${encodeURIComponent(pitch.body)}`;
    content = mailtoUrl;
  } else {
    content = `Subject: ${pitch.subject}\n\n${pitch.body}\n`;
  }
  return {
    pitch_id: pitch.id,
    format,
    filename: `${base}${format === "mailto" ? "-mailto" : ""}.${EXTENSIONS[format]}`,
    content,
    mailto_url: mailtoUrl,
    subject: pitch.subject,
    delivery: "draft_ready_not_sent",
    delivery_note: pitch.delivery_note,
    sent_by_xeera: false,
  };
}

export type { Citation };
