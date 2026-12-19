import { describe, expect, it } from "vitest";
import type { Citation, CompanyResearchReport, OutreachContact } from "../src/shared/domain";
import { emptyIntake } from "../src/server/talent/intake";
import { buildPitchDraft, renderPitchExport } from "../src/server/talent/pitch";

function contact(overrides: Partial<OutreachContact>): OutreachContact {
  return {
    name: "Jane Doe",
    role: "Head of Talent Acquisition",
    company: "BrightSmile Software",
    email: "jane@brightsmile.co.uk",
    email_status: "found",
    email_confidence: 90,
    linkedin_url: "https://www.linkedin.com/in/janedoe",
    phone: null,
    source: "hunter",
    source_url: null,
    caveat: "Public professional profile — not consent. Xeera never contacts anyone automatically.",
    ...overrides,
  };
}

function makeResearch(decisionMakers: OutreachContact[]): CompanyResearchReport {
  const citation: Citation = {
    id: "cit-1",
    url: "https://brightsmile.example.test/careers",
    title: "Careers at BrightSmile Software",
    quote: "Experience with B2B Sales and CRM is essential.",
    fetched_at: "2026-12-17T10:00:00.000Z",
    source_kind: "web_page",
  };
  return {
    id: "research-1",
    organization_id: "org-1",
    generated_at: "2026-12-17T10:00:00.000Z",
    job: {
      sourced_job_id: "job-1",
      title: "Senior Account Executive",
      company: "BrightSmile Software",
      location: "London, UK",
      url: "https://brightsmile.example.test/careers",
      source: "vaultio_match",
      job_description: "BrightSmile Software is hiring a Senior Account Executive.",
    },
    search_provider: "tavily",
    web_research_status: "completed",
    notices: [],
    sections: [
      {
        heading: "What the listing asks for",
        claims: [
          {
            id: "claim-1",
            text: "The listing names “B2B Sales” as a required skill.",
            quote: "Experience with B2B Sales and CRM is essential.",
            citation_ids: [citation.id],
          },
        ],
      },
    ],
    unknowns: [],
    solution_angle: {
      summary: "Lead with B2B Sales evidence; do not claim unverified skills.",
      evidence_basis: [],
      job_needs: [{ text: "B2B Sales", quote: citation.quote, citation_id: citation.id }],
      cautions: ["Company statements come from verbatim quotes."],
    },
    citations: [citation],
    sources: [],
    enrichment: {
      generated_at: "2026-12-17T10:00:00.000Z",
      company: null,
      contacts: decisionMakers,
      decision_makers: decisionMakers,
      providers_configured: ["hunter"],
      providers_used: ["hunter"],
      notices: [],
      disclosure: "Suggested contacts are public professional profiles, not verified consent.",
    },
    disclosure: "Company research is compiled only from cited pages.",
    model: { provider: "deterministic", model: "deterministic", used_for: "research" },
  };
}

describe("pitch recipient drafts", () => {
  it("drafts personalised versions for up to three decision makers without sending anything", () => {
    const decisionMakers = [
      contact({ name: "Jane Doe", role: "Head of Talent Acquisition", email: "jane@brightsmile.co.uk" }),
      contact({ name: "Bob Jones", role: "Chief Executive Officer", email: "bob@brightsmile.co.uk", email_confidence: 70 }),
      contact({ name: "Carol Smith", role: "Sales Director", email: "carol@brightsmile.co.uk", email_confidence: 60 }),
      contact({ name: "Dan Extra", role: "Recruiter", email: "dan@brightsmile.co.uk", email_confidence: 50 }),
    ];
    const pitch = buildPitchDraft({
      id: "pitch-1",
      organizationId: "org-1",
      userId: "user-1",
      research: makeResearch(decisionMakers),
      talentReport: null,
      intake: { ...emptyIntake(), desired_role: "Senior Account Executive" },
      talentName: "Maya Chen",
      now: "2026-12-18T09:00:00.000Z",
    });

    expect(pitch.recipients).toHaveLength(3);
    expect(pitch.recipient_drafts).toHaveLength(3);
    expect(pitch.recipient_drafts!.map((draft) => draft.recipient.name)).toEqual(["Jane Doe", "Bob Jones", "Carol Smith"]);
    expect(pitch.recipient_drafts![0].body.startsWith("Hi Jane,")).toBe(true);
    expect(pitch.recipient_drafts![1].body.startsWith("Hi Bob,")).toBe(true);
    expect(pitch.recipient_drafts![2].body.startsWith("Hi Carol,")).toBe(true);
    expect(pitch.recipient_drafts![0].subject).toBe(pitch.subject);
    // The main draft stays addressed to the hiring team; recipient versions only change the greeting.
    expect(pitch.body.startsWith("Hi BrightSmile Software hiring team,")).toBe(true);
    for (const draft of pitch.recipient_drafts!) {
      expect(draft.body).toContain("I'm Maya Chen, and I'd like to apply for the Senior Account Executive role at BrightSmile Software.");
      expect(draft.body).toContain("Sources behind these notes:");
      expect(draft.body).toContain("https://brightsmile.example.test/careers");
      expect(draft.body).toContain("not sent by Xeera");
      expect(draft.body).toContain("Recipient suggestions are public profiles, not consent");
    }
    expect(pitch.caveats.join(" ")).toMatch(/Recipient suggestions are public profiles, not consent/);
    expect(pitch.sent_by_xeera).toBe(false);
    expect(pitch.delivery).toBe("draft_ready_not_sent");

    const exported = renderPitchExport(pitch, "json", "2026-12-18T09:05:00.000Z");
    const parsed = JSON.parse(exported.content);
    expect(parsed.sent_by_xeera).toBe(false);
    expect(parsed.recipients).toHaveLength(3);
    expect(parsed.recipient_drafts).toHaveLength(3);
    expect(parsed.recipient_drafts[0].recipient.email).toBe("jane@brightsmile.co.uk");
    expect(parsed.caveats.join(" ")).toMatch(/Recipient suggestions are public profiles/);
  });

  it("falls back to the hiring-team greeting when there are no decision makers or names", () => {
    const noContacts = buildPitchDraft({
      organizationId: "org-1",
      userId: "user-1",
      research: makeResearch([]),
      talentReport: null,
      intake: emptyIntake(),
      talentName: "Maya Chen",
    });
    expect(noContacts.recipients).toEqual([]);
    expect(noContacts.recipient_drafts).toEqual([]);
    expect(noContacts.caveats.join(" ")).not.toMatch(/Recipient suggestions/);
    expect(noContacts.body.startsWith("Hi BrightSmile Software hiring team,")).toBe(true);

    const unnamed = buildPitchDraft({
      organizationId: "org-1",
      userId: "user-1",
      research: makeResearch([contact({ name: null })]),
      talentReport: null,
      intake: emptyIntake(),
      talentName: "Maya Chen",
    });
    expect(unnamed.recipient_drafts).toHaveLength(1);
    expect(unnamed.recipient_drafts![0].body.startsWith("Hi BrightSmile Software hiring team,")).toBe(true);
  });
});
