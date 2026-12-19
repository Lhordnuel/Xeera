import type {
  Citation,
  CompanyResearchReport,
  EvidenceStatus,
  PitchDraft,
  PitchExport,
  PitchRecipient,
  PitchRecipientDraft,
  TalentIntake,
  TalentVerificationReport,
} from "../../shared/domain";
import { newId, nowIso } from "../crypto";

export const PITCH_DELIVERY_NOTE =
  "Draft ready — not sent by Xeera. Xeera has no mailbox access; review it, approve it, then copy or export it and send it yourself.";

const STATUS_TEXT: Record<EvidenceStatus, string> = {
  proven: "proven by Vaultio Verified assessment",
  partial: "partial evidence — not yet fully verified",
  not_shown: "not shown",
  not_assessed: "not assessed",
};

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

/**
 * Draft the talent's pitch strictly from the cited research report and the
 * Vaultio-labelled verification report. Built deterministically so a claim can
 * never appear in the pitch unless it exists in the evidence or a citation.
 */
export function buildPitchDraft(input: BuildPitchInput): PitchDraft {
  const now = input.now ?? nowIso();
  const { research, talentReport, intake } = input;
  const job = research.job;
  const name = input.talentName?.trim() || "The candidate";
  const company = job.company?.trim() || null;

  const citationById = new Map(research.citations.map((citation) => [citation.id, citation]));
  const usedCitationIds: string[] = [];
  const cite = (id: string) => {
    if (citationById.has(id) && !usedCitationIds.includes(id)) usedCitationIds.push(id);
    return citationById.get(id) ?? null;
  };

  // Evidence used: only proven / partial skills from the Vaultio report.
  const evidence_used = (talentReport?.verified_skills ?? [])
    .filter((skill) => skill.status === "proven" || skill.status === "partial")
    .slice(0, 8)
    .map((skill) => ({ skill: skill.skill, status: skill.status, note: skill.summary }));
  const unproven = (talentReport?.verified_skills ?? [])
    .filter((skill) => skill.status === "not_assessed" || skill.status === "not_shown")
    .map((skill) => skill.skill)
    .concat((talentReport?.gaps ?? []).filter((gap) => gap.status === "not_shown" || gap.status === "not_assessed").map((gap) => gap.skill));
  const uniqueUnproven = [...new Set(unproven)].slice(0, 8);

  const needsLines: string[] = [];
  for (const need of research.solution_angle.job_needs) {
    const citation = cite(need.citation_id);
    if (!citation) continue;
    needsLines.push(`• ${need.text} — “${need.quote}” (source: ${citation.url})`);
  }

  const evidenceLines = evidence_used.length
    ? evidence_used.map((item) => `• ${item.skill} — ${STATUS_TEXT[item.status]}. ${item.note}`)
    : ["• No skills are verified in Vaultio yet, so this pitch leads with motivation and does not claim any skill as verified."];

  // Cite every citation referenced by the research claims (so the pitch shows
  // the same sources the report relied on).
  for (const section of research.sections) {
    for (const claim of section.claims) {
      for (const id of claim.citation_ids) cite(id);
    }
  }
  const citations_used = usedCitationIds.map((id) => {
    const citation = citationById.get(id)!;
    return { id: citation.id, url: citation.url, title: citation.title, quote: citation.quote, fetched_at: citation.fetched_at };
  });

  const caveats: string[] = [
    ...research.solution_angle.cautions,
    "Draft ready — not sent by Xeera. Xeera has not sent this pitch and has no mailbox access. Approve it, then copy or export it to send yourself.",
  ];
  if (uniqueUnproven.length) {
    caveats.push(`Not claimed as verified: ${uniqueUnproven.join(", ")}.`);
  }
  const partial = evidence_used.filter((item) => item.status === "partial").map((item) => item.skill);
  if (partial.length) caveats.push(`Labelled partial (not verified): ${partial.join(", ")}.`);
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

  const subject = `Application for ${job.title}${company ? ` — ${company}` : ""}`;
  const greeting = company ? `Hi ${company} hiring team,` : "Hi hiring team,";
  const intro = `I'm ${name}, and I'd like to apply for the ${job.title} role${company ? ` at ${company}` : ""}.${intake.desired_role ? ` I'm looking for my next role as ${intake.desired_role}.` : ""}`;

  const parts: string[] = [];
  parts.push(greeting);
  parts.push(intro);
  if (input.talentDirection && input.talentDirection.trim()) {
    parts.push(`The angle I want to lead with: ${input.talentDirection.trim()}`);
  }
  if (needsLines.length) {
    parts.push(`What the listing asks for${job.url ? ` (${job.url})` : ""}:\n${needsLines.join("\n")}`);
  }
  parts.push(`What I bring, with evidence clearly labelled:\n${evidenceLines.join("\n")}`);
  parts.push(`Why this is a fit:\n${research.solution_angle.summary}`);
  if (citations_used.length) {
    parts.push(
      `Sources behind these notes:\n${citations_used
        .map((citation) => `• ${citation.title ?? citation.url} — ${citation.url} (fetched ${citation.fetched_at})\n  “${citation.quote}”`)
        .join("\n")}`,
    );
  }
  parts.push(`Before sending — honest caveats:\n${caveats.map((caveat) => `• ${caveat}`).join("\n")}`);
  parts.push(`Best,\n${name}`);

  const body = parts.join("\n\n");
  const recipientDrafts: PitchRecipientDraft[] = recipients.map((recipient) => {
    const firstName = recipient.name?.trim().split(/\s+/)[0];
    const recipientGreeting = firstName
      ? `Hi ${firstName},`
      : company
        ? `Hi ${company} hiring team,`
        : "Hi hiring team,";
    const recipientBody = body.startsWith(greeting) ? `${recipientGreeting}${body.slice(greeting.length)}` : body;
    return { recipient, subject, body: recipientBody };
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

const EXTENSIONS: Record<PitchExport["format"], string> = {
  text: "txt",
  markdown: "md",
  json: "json",
  mailto: "txt",
};

/** Render an approved draft for copy/download/mailto. Never sends anything. */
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
    content = `# ${pitch.subject}\n\n${pitch.body}\n\n---\n\n_${pitch.delivery_note}_\n`;
  } else if (format === "mailto") {
    mailtoUrl = `mailto:?subject=${encodeURIComponent(pitch.subject)}&body=${encodeURIComponent(`${pitch.body}\n\n---\n${pitch.delivery_note}`)}`;
    content = mailtoUrl;
  } else {
    content = `Subject: ${pitch.subject}\n\n${pitch.body}\n\n---\n${pitch.delivery_note}\n`;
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
