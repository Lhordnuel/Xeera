import { afterEach, describe, expect, it } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { SourcedJob } from "../src/shared/domain";
import type { XeeraConfig } from "../src/server/config";
import { buildCompanyResearch, listingUnits, mentionsSkill } from "../src/server/talent/research";
import { validatePitchCopy, writePitchWithModel, type PitchCopyContext } from "../src/server/model/pitch";
import { buildPitchDraft } from "../src/server/talent/pitch";
import { emptyIntake } from "../src/server/talent/intake";
import { connectTalentVaultio, createTestEnv, type TestEnv } from "./helpers/testEnv";
import { TALENT_API_KEY, TALENT_SCOPES } from "./helpers/fakeVaultio";
import type { TalentVerificationReport } from "../src/shared/domain";

const LEVER_BLOB = [
  "Senior Software Engineer (Full-Stack) San Francisco, CA Engineering / Full-time / Hybrid",
  "Apply for this job About Us Every physical product you touch starts with raw materials & chemicals that someone has to find, qualify, and buy.",
  "The soap you wash your hands with, the laptop you're looking at right now, and even the concrete sidewalk under your feet.",
  "What you'll do",
  "Build and ship full-stack product features with TypeScript, React and Postgres alongside design and commercial teams.",
  "Own the integration layer that connects supplier catalogues to our marketplace and keep it reliable as volume grows.",
  "Requirements",
  "3+ years of experience building production web applications with TypeScript and React.",
  "Comfortable with Git, Supabase and Tailwind CSS in a fast-moving product team.",
  "Benefits",
  "Competitive salary, equity and a yearly learning budget.",
].join("\n");

const SEARCH_CONFIG = {
  provider: "none",
  apiKey: null,
  baseUrl: null,
  timeoutMs: 1000,
  maxResults: 6,
  allowPrivateHosts: false,
  maxPageChars: 5000,
};

describe("listing parsing for research and pitch grounding", () => {
  it("splits glued Lever headings, drops apply chrome and matches skills as whole words", () => {
    const units = listingUnits(LEVER_BLOB);
    expect(units.length).toBeGreaterThan(3);
    expect(units.some((unit) => /apply for this job|about us|what you'll do|requirements|benefits/i.test(unit))).toBe(false);
    expect(units.some((unit) => /^Senior Software Engineer \(Full-Stack\) San Francisco/i.test(unit))).toBe(false);
    expect(units.some((unit) => unit.includes("Every physical product you touch starts with raw materials"))).toBe(true);
    expect(mentionsSkill("digital marketing", "Git")).toBe(false);
    expect(mentionsSkill("Comfortable with Git, Supabase and Tailwind CSS", "Git")).toBe(true);
  });

  it("quotes requirement sentences for job needs instead of About-us marketing copy", async () => {
    const job: SourcedJob = {
      id: "job-valdera",
      organization_id: "org-1",
      source: "web_search",
      source_label: "Lever (firecrawl)",
      board: "Lever",
      vaultio_job_id: null,
      title: "Senior Software Engineer (Full-Stack)",
      company: "Valdera",
      location: "San Francisco, CA",
      url: "https://jobs.lever.co/valdera/abc",
      description: LEVER_BLOB,
      snippet: LEVER_BLOB.slice(0, 200),
      salary: null,
      job_type: null,
      required_skills: ["Git", "TypeScript", "Supabase"],
      match_score: null,
      match_reasons: [],
      confidence: "web_result_unverified",
      caveat: "Unverified.",
      listing_kind: "web_page",
      posted_at: null,
      retrieved_at: "2026-12-19T00:00:00.000Z",
    };
    const report = await buildCompanyResearch({
      organizationId: "org-1",
      job,
      talentReport: null,
      provider: null,
      search: SEARCH_CONFIG,
    });
    const needs = report.solution_angle.job_needs;
    expect(needs.map((need) => need.text)).toEqual(["Git", "TypeScript", "Supabase"]);
    const gitNeed = needs.find((need) => need.text === "Git")!;
    expect(gitNeed.quote).toContain("Git");
    expect(gitNeed.quote).not.toMatch(/soap|concrete sidewalk|Every physical product/i);
    const tsNeed = needs.find((need) => need.text === "TypeScript")!;
    expect(tsNeed.quote).toMatch(/TypeScript/);
    expect(tsNeed.quote).toMatch(/ship full-stack|production web applications/);
    expect(tsNeed.quote).not.toMatch(/soap|concrete sidewalk|Every physical product/i);
    // The About-us copy is not promoted into the solution angle.
    expect(report.solution_angle.summary).not.toMatch(/soap|concrete sidewalk|Every physical product/i);
    // Listing claims lead with requirement lines, not the metadata header.
    expect(report.sections[0].claims[0].quote).not.toMatch(/Full-time \/ Hybrid/);
  });
});

const COPY_CTX: PitchCopyContext = {
  talentName: "Nuela Okafor",
  provenSkills: ["TypeScript", "React"],
  partialSkills: ["Supabase"],
  unprovenSkills: ["Kubernetes"],
};

function goodCopy() {
  return {
    subject: "Full-stack engineer for Valdera's supplier catalogue",
    problem: "Valdera needs an engineer who can ship full-stack features and keep its supplier catalogue integration reliable.",
    approach: "I'd start with the catalogue integration, using TypeScript and React to ship one focused, measurable fix.",
    body: [
      "Hi Valdera hiring team,",
      "",
      "Valdera's listing puts the supplier catalogue and full-stack product work at the centre of this role. I'd start with the integration layer that connects supplier catalogues to the marketplace: making it observable, fixing the highest-friction handoff first, and measuring reliability before widening scope.",
      "",
      "I bring proven TypeScript and React from verified assessments, plus working knowledge of Supabase that is still in progress. That mix fits a team that needs someone who can ship across the stack without treating the integration layer as an afterthought.",
      "",
      "I'd welcome a short conversation about where the catalogue work hurts most today, and I'm happy to walk through how I'd approach the first few weeks.",
      "",
      "Best,",
      "Nuela Okafor",
    ].join("\n"),
  };
}

describe("model pitch copy guardrails", () => {
  it("accepts a specific, grounded pitch email", () => {
    const result = validatePitchCopy(goodCopy(), COPY_CTX);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.subject).toBe("Full-stack engineer for Valdera's supplier catalogue");

    // Citing a Vaultio Verified assessment as proof is allowed; a name-only
    // sign-off line ("Nuel") is a valid ending.
    const credential = goodCopy();
    credential.body = credential.body
      .replace("from verified assessments", "from a Vaultio Verified assessment")
      .replace(/Best,\nNuela Okafor$/, "Nuela");
    const credentialResult = validatePitchCopy(credential, COPY_CTX);
    expect(credentialResult.ok).toBe(true);
  });

  it("rejects generic openers, overclaims, URLs, markdown lists and missing sign-offs", () => {
    const generic = goodCopy();
    generic.body = generic.body.replace(
      /Valdera's listing puts[\s\S]*?widening scope\./,
      "I'd like to apply for the Senior Software Engineer role at Valdera. I'm passionate about building products and I believe I'm a perfect fit for your team.",
    );
    expect(validatePitchCopy(generic, COPY_CTX)).toEqual({ ok: false, reason: "generic_opener" });

    const applying = goodCopy();
    applying.body = applying.body.replace(/Valdera's listing puts[\s\S]*?widening scope\./, "I'm applying for this role because I'm excited about the team.");
    expect(validatePitchCopy(applying, COPY_CTX)).toEqual({ ok: false, reason: "generic_opener" });

    const cliche = goodCopy();
    cliche.body = cliche.body.replace("I bring proven TypeScript and React from verified assessments", "I'd love the opportunity to bring proven TypeScript and React from verified assessments");
    expect(validatePitchCopy(cliche, COPY_CTX)).toEqual({ ok: false, reason: "cliche" });

    const overclaim = goodCopy();
    overclaim.body = overclaim.body.replace(
      "I bring proven TypeScript and React from verified assessments",
      "I bring proven experience with Kubernetes and React from verified assessments",
    );
    expect(validatePitchCopy(overclaim, COPY_CTX)).toEqual({ ok: false, reason: "overclaim" });

    const unproven = goodCopy();
    unproven.body = unproven.body.replace(
      "I bring proven TypeScript and React from verified assessments",
      "I have expert Kubernetes skills and proven TypeScript from verified assessments",
    );
    expect(validatePitchCopy(unproven, COPY_CTX)).toEqual({ ok: false, reason: "unproven_claim" });

    const partialAsProven = goodCopy();
    partialAsProven.body = partialAsProven.body.replace(
      "I bring proven TypeScript and React from verified assessments",
      "I bring proven Supabase skills and proven TypeScript from verified assessments",
    );
    expect(validatePitchCopy(partialAsProven, COPY_CTX)).toEqual({ ok: false, reason: "overclaim" });

    const partialIsVerified = goodCopy();
    partialIsVerified.body = partialIsVerified.body.replace(
      "I bring proven TypeScript and React from verified assessments",
      "Supabase is verified in my work, alongside proven TypeScript",
    );
    expect(validatePitchCopy(partialIsVerified, COPY_CTX)).toEqual({ ok: false, reason: "overclaim" });

    const url = goodCopy();
    url.body = url.body.replace("Best,", "See https://example.com for more.\n\nBest,");
    expect(validatePitchCopy(url, COPY_CTX)).toEqual({ ok: false, reason: "contains_url" });

    const list = goodCopy();
    list.body = list.body.replace("I bring proven", "• Proven TypeScript\n• React\n\nI bring proven");
    expect(validatePitchCopy(list, COPY_CTX)).toEqual({ ok: false, reason: "bullet_list" });

    const noName = goodCopy();
    noName.body = noName.body.replace(/Best,\nNuela Okafor$/, "Best,\nAlex");
    expect(validatePitchCopy(noName, COPY_CTX)).toEqual({ ok: false, reason: "missing_signoff" });

    const draftMeta = goodCopy();
    draftMeta.body = draftMeta.body.replace("Best,", "This draft is not sent by Xeera.\n\nBest,");
    expect(validatePitchCopy(draftMeta, COPY_CTX)).toEqual({ ok: false, reason: "meta_language" });
  });

  it("falls back to the next model endpoint when the primary output breaks a rule, and returns null when all fail", async () => {
    const generic = JSON.stringify({ ...goodCopy(), body: "Hi Valdera hiring team,\n\nI'd like to apply for this role.\n\nBest,\nNuela Okafor" });
    const good = JSON.stringify(goodCopy());
    const fetchImpl = (async (url: any) => {
      const content = String(url).startsWith("https://primary.test") ? generic : good;
      return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;
    const model: XeeraConfig["model"] = {
      provider: "fireworks",
      apiKey: "fw_key",
      baseUrl: "https://primary.test/v1",
      name: "nexus",
      timeoutMs: 2000,
      fallback: { provider: "deepseek", apiKey: "ds_key", baseUrl: "https://fallback.test/v1", name: "deepseek-flash" },
    };
    const talentReport = sampleReport();
    const base = buildPitchDraft({
      organizationId: "org-1",
      userId: "user-1",
      research: sampleResearch(),
      talentReport,
      intake: emptyIntake(),
      talentName: "Nuela Okafor",
    });
    // No public verified profile URL → no link in the email, and a caveat explains why.
    expect(base.attachment?.url).toBeNull();
    expect(base.body).not.toMatch(/https?:\/\//);
    expect(base.caveats.join(" ")).toMatch(/No public Vaultio Verified profile link is attached yet/i);
    const copy = await writePitchWithModel({
      config: { model } as XeeraConfig,
      pitch: base,
      research: sampleResearch(),
      talentReport,
      intake: emptyIntake(),
      talentName: "Nuela Okafor",
      fetchImpl,
    });
    expect(copy?.model).toMatchObject({ provider: "deepseek", model: "deepseek-flash" });
    expect(copy?.subject).toBe("Full-stack engineer for Valdera's supplier catalogue");

    const alwaysBad = (async () => new Response(JSON.stringify({ choices: [{ message: { content: generic } }] }), { status: 200 })) as unknown as typeof fetch;
    const none = await writePitchWithModel({
      config: { model } as XeeraConfig,
      pitch: base,
      research: sampleResearch(),
      talentReport,
      intake: emptyIntake(),
      talentName: "Nuela Okafor",
      fetchImpl: alwaysBad,
    });
    expect(none).toBeNull();
  });
});

function sampleReport(): TalentVerificationReport {
  return {
    id: "report-1",
    organization_id: "org-1",
    generated_at: "2026-12-19T00:00:00.000Z",
    talent: {
      id: "talent-1",
      full_name: "Nuela Okafor",
      profession: "Software Engineer",
      bio: null,
      years_of_experience: 4,
      country: "UK",
      github_url: null,
      linkedin_url: null,
      website: null,
      is_verified: true,
      verified_profile_public: true,
      target_roles: ["Senior Software Engineer"],
      profile_skills: ["TypeScript", "React", "Supabase"],
    },
    verified_skills: [
      { skill: "TypeScript", status: "proven", summary: "Vaultio Verified assessment passed.", source: "vaultio", assessed_at: "2026-12-01T00:00:00.000Z" },
      { skill: "React", status: "proven", summary: "Vaultio Verified assessment passed.", source: "vaultio", assessed_at: "2026-12-01T00:00:00.000Z" },
      { skill: "Supabase", status: "partial", summary: "Partial evidence from public repositories.", source: "vaultio", assessed_at: null },
      { skill: "Kubernetes", status: "not_assessed", summary: "Not assessed yet.", source: "vaultio", assessed_at: null },
    ],
    assessment_checks: [],
    online_presence: null,
    strengths: [],
    gaps: [],
    verification_steps: [],
    notices: [],
    sources_consulted: [],
    evidence_schema: "v1",
  };
}

function sampleResearch() {
  return {
    id: "research-1",
    organization_id: "org-1",
    generated_at: "2026-12-19T00:00:00.000Z",
    job: {
      sourced_job_id: "job-1",
      title: "Senior Software Engineer (Full-Stack)",
      company: "Valdera",
      location: "San Francisco, CA",
      url: "https://jobs.lever.co/valdera/abc",
      source: "web_search" as const,
      job_description: LEVER_BLOB,
    },
    search_provider: "none",
    web_research_status: "not_configured" as const,
    notices: [],
    sections: [],
    unknowns: [],
    solution_angle: {
      summary: "Lead with your Vaultio-verified TypeScript for Valdera's role.",
      evidence_basis: [
        { skill: "TypeScript", status: "proven" as const, note: "Vaultio Verified assessment" },
        { skill: "React", status: "proven" as const, note: "Vaultio Verified assessment" },
      ],
      job_needs: [
        { text: "Git", quote: "Comfortable with Git, Supabase and Tailwind CSS in a fast-moving product team.", citation_id: "cit-1" },
      ],
      cautions: [],
    },
    citations: [
      {
        id: "cit-1",
        url: "https://jobs.lever.co/valdera/abc",
        title: "Valdera listing",
        quote: "Comfortable with Git, Supabase and Tailwind CSS in a fast-moving product team.",
        fetched_at: "2026-12-19T00:00:00.000Z",
        source_kind: "web_page" as const,
      },
    ],
    sources: [],
    disclosure: "Compiled only from cited pages.",
    model: { provider: "deterministic", model: "deterministic", used_for: "research" },
  };
}

function modelCopyJson(body: Record<string, string>): string {
  return JSON.stringify(body);
}

describe("pitch drafting with a configured model", () => {
  let env: TestEnv | null = null;
  let server: http.Server | null = null;
  afterEach(async () => {
    if (env) await env.cleanup();
    env = null;
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = null;
  });

  async function startPitchServer(handler: (body: any) => string): Promise<string> {
    server = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (chunk) => { raw += chunk; });
      req.on("end", () => {
        let body: any = null;
        try { body = JSON.parse(raw); } catch { /* ignore */ }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message: { content: handler(body) } }] }));
      });
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", () => resolve()));
    const port = (server!.address() as AddressInfo).port;
    return `http://127.0.0.1:${port}/v1`;
  }

  const initialCopy = {
    subject: "Own the full sales cycle at BrightSmile Software",
    problem: "BrightSmile Software needs an account executive who can own the full sales cycle and grow clinic revenue.",
    approach: "I'd focus first on the clinic segments with the strongest fit and build a measurable outbound motion.",
    body: [
      "Hi BrightSmile Software hiring team,",
      "",
      "BrightSmile's listing is clear that this role lives or dies on new business: owning the full sales cycle and turning dental clinics into long-term customers. I'd start by mapping the highest-intent clinic segments, tightening the qualification bar, and building a repeatable outbound motion the team can measure weekly.",
      "",
      "I bring proven B2B Sales from a verified assessment, plus working knowledge of CRM that is still in progress. That mix fits a team that needs someone who can run a disciplined pipeline without losing the human side of the sale.",
      "",
      "I'd welcome a short conversation about where the pipeline is leaking today, and I'm happy to walk through how I'd approach the first ninety days.",
      "",
      "Best,",
      "Maya Chen",
    ].join("\n"),
  };

  const revisedCopy = {
    subject: "New business at BrightSmile Software — a warmer hello",
    problem: "BrightSmile Software needs an account executive who can own the full sales cycle and grow clinic revenue.",
    approach: "I'd focus first on the clinic segments with the strongest fit and build a warm, measurable outbound motion.",
    body: [
      "Hi BrightSmile Software hiring team,",
      "",
      "I've been reading about how BrightSmile helps dental clinics run a calmer, better-organised practice, and the account executive role looks like the engine behind that growth. I'd begin by getting close to the clinics that get the most value from the product, then build a warm, measurable outbound motion around them.",
      "",
      "I bring proven B2B Sales from a verified assessment, plus working knowledge of CRM that is still in progress. I care about a sales process that feels human to a practice manager and still shows the team exactly what is working.",
      "",
      "If it's useful, I'd love a short chat about where new business stands today and what a strong first quarter would look like.",
      "",
      "Best,",
      "Maya Chen",
    ].join("\n"),
  };

  async function prepareTalent(target: TestEnv, cookie: string): Promise<{ researchId: string; jobId: string }> {
    target.fake.state.acceptedKeys.set(TALENT_API_KEY, { accountType: "talent", scopes: [...TALENT_SCOPES] });
    const answers: Array<[string, string]> = [
      ["desired_role", "Senior Account Executive at a SaaS company"],
      ["locations", "Remote in the UK"],
      ["seniority", "Senior, 6 years of experience"],
      ["skills", "B2B Sales, CRM and Negotiation"],
      ["preferences", "Remote-first company with a real product"],
      ["compensation", "£80k, available in a month"],
    ];
    for (const [field, value] of answers) {
      const saved = await target.json("/api/talent/intake", { method: "PUT", cookie, body: { field, value } });
      expect(saved.status).toBe(200);
    }
    await connectTalentVaultio(target);
    expect((await target.json("/api/talent/report", { method: "POST", cookie })).status).toBe(200);
    const run = await target.json("/api/talent/jobs/source", { method: "POST", cookie, body: { scope: "vaultio" } });
    expect(run.status).toBe(200);
    const jobId = run.body.data.jobs[0].id;
    const research = await target.json("/api/talent/research", { method: "POST", cookie, body: { sourced_job_id: jobId } });
    expect(research.status).toBe(201);
    return { researchId: research.body.data.id, jobId };
  }

  it("writes the pitch email with the model and reworks it when changes are requested", async () => {
    const baseUrl = await startPitchServer((body) => {
      const system = String(body?.messages?.[0]?.content ?? "");
      if (!/job-application email/i.test(system)) return "Sounds good.";
      const user = String(body?.messages?.[1]?.content ?? "");
      return modelCopyJson(user.includes("requested_changes") ? revisedCopy : initialCopy);
    });
    env = await createTestEnv({
      config: { model: { provider: "openai-compatible", apiKey: "test-key", baseUrl, name: "test-model", timeoutMs: 3000 } },
    });
    const maya = await env.login("maya@talent.xeera.dev");
    const { researchId } = await prepareTalent(env, maya);

    const drafted = await env.json("/api/talent/pitches", { method: "POST", cookie: maya, body: { research_report_id: researchId } });
    expect(drafted.status).toBe(201);
    const pitch = drafted.body.data;
    expect(pitch.model).toMatchObject({ provider: "openai-compatible", model: "test-model" });
    expect(pitch.subject).toBe(initialCopy.subject);
    // The model writes the email; the Vaultio Verified profile footer is attached below it.
    expect(pitch.body.startsWith(initialCopy.body)).toBe(true);
    expect(pitch.body).toContain("Vaultio Verified profile: https://vaultio.tech/v/maya-chen");
    expect(pitch.body).toContain("Verified on Vaultio: B2B Sales — 88/100, grade A");
    expect(pitch.body).toContain("In progress: CRM");
    expect(pitch.body.match(/https?:\/\//g)).toHaveLength(1);
    expect(pitch.attachment).toMatchObject({
      kind: "vaultio_verified_profile",
      label: "Vaultio Verified profile",
      url: "https://vaultio.tech/v/maya-chen",
      name: "Maya Chen",
      headline: "Account Executive",
      verified_skills: [{ skill: "B2B Sales", score: 88, grade: "A" }],
      partial_skills: ["CRM"],
    });
    expect(pitch.problem).toBe(initialCopy.problem);
    // Grounding stays on the draft, not in the email.
    expect(pitch.evidence_used.map((item: any) => item.skill)).toEqual(["B2B Sales", "CRM"]);
    expect(pitch.citations_used.length).toBeGreaterThan(0);
    expect(pitch.delivery_note).toMatch(/not sent by Xeera/i);

    const changed = await env.json(`/api/talent/pitches/${pitch.id}/request-changes`, {
      method: "POST",
      cookie: maya,
      body: { feedback: "Make it warmer" },
    });
    expect(changed.status).toBe(200);
    expect(changed.body.data.status).toBe("draft");
    expect(changed.body.data.subject).toBe(revisedCopy.subject);
    expect(changed.body.data.body.startsWith(revisedCopy.body)).toBe(true);
    expect(changed.body.data.body).toContain("Vaultio Verified profile: https://vaultio.tech/v/maya-chen");
    expect(changed.body.data.body).toContain("calmer, better-organised practice");
  });

  it("sends the candidate's saved solution answers and cited pain points to the pitching model", async () => {
    let capturedPayload: any = null;
    let capturedSystem = "";
    const baseUrl = await startPitchServer((body) => {
      const system = String(body?.messages?.[0]?.content ?? "");
      if (!/job-application email/i.test(system)) return "Sounds good.";
      capturedSystem = system;
      try {
        capturedPayload = JSON.parse(String(body?.messages?.[1]?.content ?? "{}"));
      } catch {
        capturedPayload = null;
      }
      return modelCopyJson(initialCopy);
    });
    env = await createTestEnv({
      config: { model: { provider: "openai-compatible", apiKey: "test-key", baseUrl, name: "test-model", timeoutMs: 3000 } },
    });
    const maya = await env.login("maya@talent.xeera.dev");
    const { researchId } = await prepareTalent(env, maya);
    const research = (await env.json(`/api/talent/research/${researchId}`, { cookie: maya })).body.data;
    const questions = research.candidate_questions ?? [];
    expect(questions.length).toBeGreaterThan(0);
    const answer = "I'd map the clinic's highest-friction handoff, tighten CRM qualification, and ship a weekly outbound experiment to grow pipeline.";
    const saved = await env.json(`/api/talent/research/${researchId}/answers`, {
      method: "POST",
      cookie: maya,
      body: { answers: { [questions[0].id]: answer } },
    });
    expect(saved.status).toBe(200);

    const drafted = await env.json("/api/talent/pitches", { method: "POST", cookie: maya, body: { research_report_id: researchId } });
    expect(drafted.status).toBe(201);
    expect(capturedPayload).toBeTruthy();
    expect(capturedSystem).toMatch(/candidate\.solution_answers/);
    expect(capturedPayload.candidate.solution_answers).toEqual([
      { question: questions[0].question, why: questions[0].why, answer },
    ]);
    expect(Array.isArray(capturedPayload.research.pain_points)).toBe(true);
    // The answer tailors the pitch but does not become verified evidence.
    expect(capturedPayload.evidence.proven.map((item: any) => item.skill)).toEqual(["B2B Sales"]);
    expect(capturedPayload.evidence.partial.map((item: any) => item.skill)).toEqual(["CRM"]);
    const pitch = drafted.body.data;
    expect(pitch.model).toMatchObject({ provider: "openai-compatible", model: "test-model" });
    expect(pitch.solution_answers_used).toEqual([{ question: questions[0].question, answer }]);
    expect(pitch.body).toContain("Vaultio Verified profile: https://vaultio.tech/v/maya-chen");
  });

  it("keeps the grounded deterministic draft when the model output breaks a rule", async () => {
    const baseUrl = await startPitchServer((body) => {
      const system = String(body?.messages?.[0]?.content ?? "");
      if (!/job-application email/i.test(system)) return "Sounds good.";
      return modelCopyJson({
        ...initialCopy,
        subject: "Application for Senior Account Executive",
        body: "Hi BrightSmile Software hiring team,\n\nI'd like to apply for this role and I'm passionate about sales.\n\nBest,\nMaya Chen",
      });
    });
    env = await createTestEnv({
      config: { model: { provider: "openai-compatible", apiKey: "test-key", baseUrl, name: "test-model", timeoutMs: 3000 } },
    });
    const maya = await env.login("maya@talent.xeera.dev");
    const { researchId } = await prepareTalent(env, maya);
    const drafted = await env.json("/api/talent/pitches", { method: "POST", cookie: maya, body: { research_report_id: researchId } });
    expect(drafted.status).toBe(201);
    const pitch = drafted.body.data;
    expect(pitch.model.provider).toBe("deterministic");
    expect(pitch.body).toContain("I'm Maya Chen. I've been looking closely at the Senior Account Executive role");
    expect(pitch.body).toContain("Vaultio Verified profile: https://vaultio.tech/v/maya-chen");
    expect(pitch.body.replace(/\n\nVaultio Verified profile:[\s\S]*$/, "")).not.toMatch(/https?:\/\//);
    expect(pitch.body).not.toMatch(/I'd like to apply/i);
    expect(pitch.body).not.toMatch(/Draft ready|not sent by Xeera/i);
  });
});
