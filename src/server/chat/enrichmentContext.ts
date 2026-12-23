import type { CompanyResearchReport, PitchDraft } from "../../shared/domain";

interface ContactLine {
  name: string | null;
  role: string | null;
  email: string | null;
  email_status?: string | null;
  linkedin_url: string | null;
  source: string;
  decisionMaker: boolean;
}

/**
 * Tell the chat model which public outreach contacts enrichment already found,
 * so it never tells a candidate "I have no contacts" while the pitch card
 * shows suggested contacts and personalised drafts.
 */
export function buildEnrichmentChatContext(
  research: CompanyResearchReport | null,
  pitch: PitchDraft | null,
): string[] {
  const company = research?.job.company ?? pitch?.job.company ?? null;
  const enrichment = research?.enrichment ?? null;
  const contacts: ContactLine[] = [];
  const seen = new Set<string>();
  const add = (contact: ContactLine) => {
    const key = (contact.email?.toLowerCase() || contact.linkedin_url?.toLowerCase() || `${contact.name ?? ""}|${contact.role ?? ""}`).trim();
    if (!key || seen.has(key)) return;
    seen.add(key);
    contacts.push(contact);
  };

  for (const contact of enrichment?.decision_makers ?? []) {
    add({ ...contact, decisionMaker: true });
  }
  for (const contact of enrichment?.contacts ?? []) {
    add({ ...contact, decisionMaker: false });
  }
  const researchCompany = research?.job.company?.trim().toLowerCase() ?? "";
  const pitchCompany = pitch?.job.company?.trim().toLowerCase() ?? "";
  const pitchMatchesResearch = !researchCompany || !pitchCompany || researchCompany === pitchCompany;
  if (!contacts.length && pitchMatchesResearch) {
    for (const recipient of pitch?.recipients ?? []) {
      add({ ...recipient, decisionMaker: true });
    }
  }

  if (!contacts.length) {
    if (!enrichment && !(pitch?.recipients?.length)) return [];
    return [
      `Outreach enrichment ran for ${company ?? "this company"} but found no public decision-maker contact. If the user asks for a founder, recruiter or contact, say honestly that none were found and suggest checking the cited sources or LinkedIn — never guess or invent a contact.`,
    ];
  }

  const lines = contacts.slice(0, 6).map((contact) => [
    contact.name ?? "Unnamed contact",
    contact.role ? `— ${contact.role}` : "",
    contact.email
      ? `— ${contact.email}${contact.email_status && contact.email_status !== "found" ? ` (${contact.email_status})` : ""}`
      : "",
    contact.linkedin_url ? `— ${contact.linkedin_url}` : "",
    `(source: ${contact.source}${contact.decisionMaker ? ", suggested decision-maker" : ""})`,
  ].filter(Boolean).join(" "));

  return [
    `Public outreach contacts already found for ${company ?? "this company"} (shown in the pitch card under "Suggested contacts & personalised drafts"): ${lines.join("; ")}.`,
    "When the user asks for a founder, hiring manager, recruiter or contact, answer from this list: name the best match (for example a co-founder/CEO or talent lead), include their public email/profile when present, note it is a suggested public contact to verify before sending, and mention where it appears in the card. Never say you have no contacts when this list exists, and never invent extra people or emails.",
  ];
}
