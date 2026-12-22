import { describe, expect, it } from "vitest";
import type { CompanyResearchReport, PitchDraft } from "../src/shared/domain";
import { buildEnrichmentChatContext } from "../src/server/chat/enrichmentContext";

function researchWithEnrichment(enrichment: CompanyResearchReport["enrichment"]): CompanyResearchReport {
  return {
    job: { title: "Full-Stack Software Engineer", company: "Tailor" },
    enrichment,
  } as unknown as CompanyResearchReport;
}

function pitchWithRecipients(recipients: PitchDraft["recipients"]): PitchDraft {
  return {
    job: { title: "Full-Stack Software Engineer", company: "Tailor" },
    recipients,
  } as unknown as PitchDraft;
}

describe("buildEnrichmentChatContext", () => {
  it("gives the chat model the enrichment contacts already shown in the pitch card", () => {
    const context = buildEnrichmentChatContext(
      researchWithEnrichment({
        generated_at: "2026-12-20T00:00:00.000Z",
        company: null,
        contacts: [
          {
            name: "Yo Shibata",
            role: "Co-Founder",
            company: "Tailor",
            email: "yo_shibata@tailor.tech",
            email_status: "found",
            email_confidence: 73,
            linkedin_url: "https://www.linkedin.com/in/yo-shibata",
            phone: null,
            source: "hunter",
            source_url: "https://tailor.tech",
            caveat: "Suggested public professional contact from Hunter. Verify before sending.",
          },
          {
            name: "Yuka Washizu",
            role: "Director of Talent Acquisition",
            company: "Tailor",
            email: "yuka@tailor.tech",
            email_status: "found",
            email_confidence: 67,
            linkedin_url: null,
            phone: null,
            source: "hunter",
            source_url: "https://tailor.tech",
            caveat: "Suggested public professional contact from Hunter. Verify before sending.",
          },
        ],
        decision_makers: [
          {
            name: "Yo Shibata",
            role: "Co-Founder",
            company: "Tailor",
            email: "yo_shibata@tailor.tech",
            email_status: "found",
            email_confidence: 73,
            linkedin_url: "https://www.linkedin.com/in/yo-shibata",
            phone: null,
            source: "hunter",
            source_url: "https://tailor.tech",
            caveat: "Suggested public professional contact from Hunter. Verify before sending.",
          },
        ],
        providers_configured: ["hunter"],
        providers_used: ["hunter"],
        notices: [],
        disclosure: "Public professional data, not consent.",
      }),
      null,
    );
    const joined = context.join("\n");
    expect(joined).toContain("Yo Shibata — Co-Founder — yo_shibata@tailor.tech");
    expect(joined).toContain("Yuka Washizu — Director of Talent Acquisition — yuka@tailor.tech");
    expect(joined).toContain("suggested decision-maker");
    expect(joined).toContain("Suggested contacts & personalised drafts");
    expect(joined).toMatch(/Never say you have no contacts/i);
    // The same person listed as both contact and decision-maker is only listed once.
    expect(joined.match(/yo_shibata@tailor\.tech/g)).toHaveLength(1);
  });

  it("falls back to pitch recipients when no research report is available", () => {
    const context = buildEnrichmentChatContext(
      null,
      pitchWithRecipients([
        {
          name: "Yo Shibata",
          role: "Co-Founder",
          company: "Tailor",
          email: "yo_shibata@tailor.tech",
          linkedin_url: null,
          source: "hunter",
          caveat: "Suggested public professional contact. Verify before sending.",
        },
      ]),
    );
    expect(context.join("\n")).toContain("Yo Shibata — Co-Founder — yo_shibata@tailor.tech");
    expect(context.join("\n")).toMatch(/Never say you have no contacts/i);
  });

  it("tells the model to admit when enrichment found no contacts instead of guessing", () => {
    const context = buildEnrichmentChatContext(
      researchWithEnrichment({
        generated_at: "2026-12-20T00:00:00.000Z",
        company: null,
        contacts: [],
        decision_makers: [],
        providers_configured: ["hunter"],
        providers_used: [],
        notices: ["No public hiring decision-maker was found."],
        disclosure: "Public professional data, not consent.",
      }),
      null,
    );
    expect(context.join("\n")).toMatch(/found no public decision-maker contact/i);
    expect(context.join("\n")).toMatch(/never guess or invent a contact/i);
  });

  it("adds nothing when enrichment never ran", () => {
    expect(buildEnrichmentChatContext(null, null)).toEqual([]);
    expect(buildEnrichmentChatContext(researchWithEnrichment(null), pitchWithRecipients([]))).toEqual([]);
  });
});
