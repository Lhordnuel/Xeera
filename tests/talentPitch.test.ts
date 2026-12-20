import { describe, expect, it } from "vitest";
import type { Citation, CompanyResearchReport, OutreachContact, TalentVerificationReport } from "../src/shared/domain";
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
    // The email body is a real email (problem → approach → honest evidence → next step):
    // sources, caveats and the "not sent" status live on the draft, never pasted into the email.
    expect(pitch.problem).toBeTruthy();
    expect(pitch.approach).toBeTruthy();
    expect(pitch.body).toContain("I'm Maya Chen. I've been looking closely at the Senior Account Executive role at BrightSmile Software");
    expect(pitch.body).toContain("B2B Sales");
    expect(pitch.body).not.toMatch(/https?:\/\//);
    expect(pitch.body).not.toMatch(/Sources behind|Draft ready|not sent by Xeera|Recipient suggestions|Before sending/i);
    expect(pitch.body).not.toContain("Experience with B2B Sales and CRM is essential.");
    expect(pitch.citations_used.some((item) => item.url === "https://brightsmile.example.test/careers")).toBe(true);
    expect(pitch.delivery_note).toMatch(/not sent by Xeera/i);
    for (const draft of pitch.recipient_drafts!) {
      expect(draft.body).toContain("I'm Maya Chen. I've been looking closely at the Senior Account Executive role at BrightSmile Software");
      expect(draft.body).not.toMatch(/https?:\/\//);
      expect(draft.body).not.toContain("not sent by Xeera");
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

  it("attaches the public Vaultio Verified profile to the email and draft", () => {
    const talentReport: TalentVerificationReport = {
      id: "report-1",
      organization_id: "org-1",
      generated_at: "2026-12-19T00:00:00.000Z",
      talent: {
        id: "talent-1",
        full_name: "Maya Chen",
        profession: "Account Executive",
        bio: null,
        years_of_experience: 6,
        country: "United Kingdom",
        github_url: null,
        linkedin_url: null,
        website: null,
        is_verified: true,
        verified_profile_public: true,
        verified_profile_url: "https://vaultio.tech/v/maya-chen",
        verified_profile_slug: "maya-chen",
        share_with_recruiters: true,
        target_roles: ["Senior Account Executive"],
        profile_skills: ["B2B Sales", "CRM"],
      },
      verified_skills: [
        { skill: "B2B Sales", status: "proven", summary: "Vaultio Verified assessment met the bar for B2B Sales.", source: "Vaultio Verified skill assessment", assessed_at: "2026-12-05T12:00:00.000Z" },
        { skill: "CRM", status: "partial", summary: "Portfolio project shows some CRM work.", source: "Vaultio evidence", assessed_at: null },
      ],
      assessment_checks: [
        { id: "check-1", skill_names: ["B2B Sales"], role_title: "Senior Sales Closer", status: "completed", overall_score: 88, grade: "A", completed_at: "2026-12-05T12:00:00.000Z", expires_at: "2027-12-05T12:00:00.000Z", expired: false, summary: "Score 88 · grade A." },
      ],
      online_presence: null,
      strengths: [],
      gaps: [],
      verification_steps: [],
      notices: [],
      sources_consulted: [],
      evidence_schema: "vaultio.talent_evidence.v1",
    };
    const pitch = buildPitchDraft({
      organizationId: "org-1",
      userId: "user-1",
      research: makeResearch([]),
      talentReport,
      intake: emptyIntake(),
      talentName: "Maya Chen",
    });
    expect(pitch.attachment).toMatchObject({
      kind: "vaultio_verified_profile",
      label: "Vaultio Verified profile",
      url: "https://vaultio.tech/v/maya-chen",
      name: "Maya Chen",
      headline: "Account Executive",
      verified_skills: [{ skill: "B2B Sales", score: 88, grade: "A" }],
      partial_skills: ["CRM"],
      note: null,
    });
    // Footer sits after the signature; the rest of the email stays free of URLs.
    expect(pitch.body).toMatch(/Best,\nMaya Chen\n\nVaultio Verified profile: https:\/\/vaultio\.tech\/v\/maya-chen\nVerified on Vaultio: B2B Sales — 88\/100, grade A\nIn progress: CRM$/);
    expect(pitch.body.replace(/\n\nVaultio Verified profile:[\s\S]*$/, "")).not.toMatch(/https?:\/\//);

    // No public/shareable profile → no link in the email, and a caveat explains why.
    const privatePitch = buildPitchDraft({
      organizationId: "org-1",
      userId: "user-1",
      research: makeResearch([]),
      talentReport: { ...talentReport, talent: { ...talentReport.talent, verified_profile_url: null, verified_profile_public: false, share_with_recruiters: false } },
      intake: emptyIntake(),
      talentName: "Maya Chen",
    });
    expect(privatePitch.attachment?.url).toBeNull();
    expect(privatePitch.body).not.toMatch(/https?:\/\//);
    expect(privatePitch.caveats.join(" ")).toMatch(/No public Vaultio Verified profile link is attached yet/i);
  });
});
