import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import type { CompanyResearchReport, FocusSolutionPlan, WeeklyFocusView } from "../src/shared/domain";
import { renderBriefHtml } from "../src/server/briefs/service";
import { emptyIntake } from "../src/server/talent/intake";
import { matchOpportunityForTalent, opportunityFingerprint, publicOpportunityFromJob } from "../src/server/talent/opportunities";
import {
  ACME_ORG_ID,
  ACME_OWNER_ID,
  ACME_RECRUITER_ID,
  MAYA_ID,
  TALENT_ORG_ID,
  connectTalentVaultio,
  createTestEnv,
  type TestEnv,
} from "./helpers/testEnv";
import { TALENT_API_KEY, TALENT_SCOPES } from "./helpers/fakeVaultio";

let env: TestEnv | null = null;
afterEach(async () => {
  if (env) await env.cleanup();
  env = null;
});

function registerTalentKey(target: TestEnv, scopes: string[] = [...TALENT_SCOPES]): void {
  target.fake.state.acceptedKeys.set(TALENT_API_KEY, { accountType: "talent", scopes });
}

function cookieFrom(response: Response): string {
  const setCookie = response.headers.get("set-cookie") ?? "";
  const match = setCookie.match(/xeera_session=[^;]+/);
  if (!match) throw new Error("missing session cookie");
  return match[0];
}

async function seedResearch(
  target: TestEnv,
  organizationId: string,
  userId: string,
  input: { title: string; company: string; url: string; skill?: string; createdAt?: string },
): Promise<{ id: string; report: CompanyResearchReport }> {
  const id = randomUUID();
  const createdAt = input.createdAt ?? new Date().toISOString();
  const skill = input.skill ?? "B2B Sales";
  const citation = {
    id: `${id}-cit`,
    url: input.url,
    title: `${input.company} careers`,
    quote: `We need strong ${skill} experience for this role.`,
    fetched_at: createdAt,
    source_kind: "web_page" as const,
  };
  const report: CompanyResearchReport = {
    id,
    organization_id: organizationId,
    generated_at: createdAt,
    job: {
      sourced_job_id: null,
      title: input.title,
      company: input.company,
      location: "Remote",
      url: input.url,
      source: "web_search",
      job_description: `${input.company} is hiring a ${input.title}.`,
    },
    search_provider: "none",
    web_research_status: "not_configured",
    notices: [],
    sections: [
      {
        heading: "What the listing asks for",
        claims: [
          {
            id: `${id}-claim`,
            text: `The listing names ${skill} as a requirement.`,
            quote: citation.quote,
            citation_ids: [citation.id],
          },
        ],
      },
    ],
    unknowns: [],
    solution_angle: {
      summary: `Lead with proven ${skill} evidence and tie it to the listing.`,
      evidence_basis: [],
      job_needs: [{ text: skill, quote: citation.quote, citation_id: citation.id }],
      cautions: ["Only cite what is verified."],
    },
    citations: [citation],
    sources: [],
    disclosure: "Compiled only from cited pages.",
    model: { provider: "deterministic", model: "deterministic", used_for: "research" },
  };
  await target.services.db.run(
    `INSERT INTO research_reports (id, organization_id, user_id, sourced_job_id, company, role_title, report, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    organizationId,
    userId,
    null,
    input.company,
    input.title,
    JSON.stringify(report),
    createdAt,
  );
  return { id, report };
}

async function completeMayaIntake(target: TestEnv): Promise<void> {
  const answers: Array<[string, string]> = [
    ["desired_role", "Senior Account Executive"],
    ["locations", "Remote in the UK"],
    ["seniority", "Senior, 6 years"],
    ["skills", "B2B Sales, CRM and Negotiation"],
    ["preferences", "Remote-first company with a real product"],
    ["compensation", "£80k, available in a month"],
  ];
  for (const [field, value] of answers) {
    await target.services.talent.saveIntakeAnswer(TALENT_ORG_ID, MAYA_ID, field, value);
  }
}

async function seedSharedOpportunity(
  target: TestEnv,
  organizationId: string,
  userId: string,
  input: { title: string; company: string; location: string; url: string; reasons: string[] },
): Promise<string> {
  const poolId = randomUUID();
  const now = new Date().toISOString();
  await target.services.db.run(
    `INSERT INTO opportunity_pool (id, fingerprint, title, company, location, url, snippet, description, salary, job_type,
       required_skills, source_label, board, source_kind, confidence, posted_at, retrieved_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, NULL, 'web_search', 'web_result_unverified', NULL, ?, ?)`,
    poolId,
    `test:${poolId}`,
    input.title,
    input.company,
    input.location,
    input.url,
    `Snippet for ${input.title}`,
    `Description for ${input.title}`,
    JSON.stringify(["B2B Sales"]),
    "Shared test listing",
    now,
    now,
  );
  await target.services.db.run(
    `INSERT INTO talent_opportunities (id, organization_id, user_id, opportunity_id, match_score, match_reasons, status, shared_at, created_at)
     VALUES (?, ?, ?, ?, 8, ?, 'new', ?, ?)`,
    randomUUID(),
    organizationId,
    userId,
    poolId,
    JSON.stringify(input.reasons),
    now,
    now,
  );
  return poolId;
}

describe("public opportunity matching", () => {
  it("scores only from the recipient's own brief/evidence and carries only public listing fields", () => {
    const fakeJob = {
      id: "job-1",
      organization_id: "org-secret",
      source: "web_search" as const,
      source_label: "Wellfound (test)",
      board: "Wellfound",
      vaultio_job_id: null,
      title: "Senior Backend Engineer",
      company: "Acme Cloud",
      location: "Remote (UK)",
      url: "https://jobs.example.test/acme-backend?utm_source=x",
      description: "We need TypeScript, Node.js and PostgreSQL experience.",
      snippet: "Backend role",
      salary: "£90k",
      job_type: "full_time",
      required_skills: ["TypeScript", "PostgreSQL"],
      match_score: 80,
      fit_score: 91,
      match_reasons: ["Finder-private reason"],
      confidence: "web_result_unverified" as const,
      caveat: "Unverified listing",
      posted_at: null,
      retrieved_at: "2026-12-19T08:00:00.000Z",
    };
    const opportunity = publicOpportunityFromJob(fakeJob);
    // No workspace-private fields leak into the shared opportunity.
    expect(opportunity).not.toHaveProperty("organization_id");
    expect(opportunity).not.toHaveProperty("match_reasons");
    expect(JSON.stringify(opportunity)).not.toContain("Finder-private");
    expect(JSON.stringify(opportunity)).not.toContain("org-secret");
    expect(opportunityFingerprint(fakeJob)).toBe("url:jobs.example.test/acme-backend");

    const match = matchOpportunityForTalent(opportunity, {
      intake: { ...emptyIntake(), desired_role: "Senior Backend Engineer", locations: "Remote", skills: "TypeScript, Node.js" },
      skills: [{ skill: "TypeScript", status: "proven" }],
    });
    expect(match).not.toBeNull();
    expect(match!.reasons.join(" ")).toMatch(/Matches your target role/);
    expect(match!.reasons.join(" ")).toMatch(/proven skill: TypeScript/);
    expect(match!.reasons.join(" ")).toMatch(/Location fits your brief/);

    // A different talent with an unrelated brief does not match.
    expect(matchOpportunityForTalent(opportunity, {
      intake: { ...emptyIntake(), desired_role: "Registered Nurse", locations: "Lagos", skills: "Patient care" },
      skills: [{ skill: "Patient care", status: "proven" }],
    })).toBeNull();
  });

  it("uses whole-word skill matching and ignores generic location words", () => {
    const base = {
      title: "Backend Engineer",
      company: "Acme",
      location: "Remote",
      snippet: "Build excellent JavaScript services for a new market",
      description: "Build excellent JavaScript services for a new market.",
      required_skills: [],
      job_type: null,
    };
    // "Java" must not match "JavaScript" and "Excel" must not match "excellent".
    expect(matchOpportunityForTalent(base, {
      intake: { ...emptyIntake(), desired_role: "Account Executive", locations: "London", skills: "Java, Excel" },
      skills: [{ skill: "Java", status: "proven" }, { skill: "Excel", status: "proven" }],
    })).toBeNull();
    // A New York brief must not claim a location match just because the text says "new".
    const ny = matchOpportunityForTalent(base, {
      intake: { ...emptyIntake(), desired_role: "Backend Engineer", locations: "New York", skills: "" },
      skills: [],
    });
    expect(ny).not.toBeNull();
    expect(ny!.reasons.join(" ")).not.toMatch(/Location fits/);
  });
});

describe("autonomous opportunity sharing", () => {
  it("shares public job listings with another talent, never private data, and lets them research it", async () => {
    env = await createTestEnv();
    registerTalentKey(env);
    const maya = await env.login("maya@talent.xeera.dev");
    await connectTalentVaultio(env);

    // Talent B exists with their own brief before Maya's search runs.
    const registered = await env!.json("/api/auth/register", {
      method: "POST",
      body: { email: "talent.b@example.com", password: "correct-horse-battery", display_name: "Talent B", account_type: "talent" },
    });
    expect(registered.status).toBe(201);
    const talentB = cookieFrom(registered.response);
    const orgB = registered.body.data.organization.id as string;
    const userB = registered.body.data.user.id as string;
    await env!.services.talent.saveIntakeAnswer(orgB, userB, "desired_role", "Senior Account Executive");
    await env!.services.talent.saveIntakeAnswer(orgB, userB, "locations", "Remote");
    await env!.services.talent.saveIntakeAnswer(orgB, userB, "skills", "B2B Sales, CRM");

    // Maya searches her Vaultio jobs — one of them fits Talent B.
    const sourced = await env!.json("/api/talent/jobs/source", { method: "POST", cookie: maya, body: { scope: "vaultio" } });
    expect(sourced.status).toBe(200);
    expect(sourced.body.data.jobs.length).toBeGreaterThan(0);

    // The shared pool has no tenant/user columns at all.
    const poolColumns = await env!.services.db.all<{ name: string }>(`PRAGMA table_info(opportunity_pool)`);
    expect(poolColumns.map((column) => column.name)).not.toEqual(expect.arrayContaining(["organization_id"]));
    expect(poolColumns.map((column) => column.name)).not.toContain("user_id");

    // Talent B receives the public opportunity, matched from B's own brief.
    const listB = await env!.json("/api/talent/opportunities", { cookie: talentB });
    expect(listB.status).toBe(200);
    expect(listB.body.data.length).toBeGreaterThanOrEqual(1);
    const shared = listB.body.data[0];
    expect(shared).toMatchObject({
      title: "Senior Account Executive",
      shared: true,
      status: "new",
    });
    expect(shared.match_reasons.join(" ")).toMatch(/Matches your target role: Senior Account Executive/);
    // No private data from Maya's workspace appears in B's response.
    const serialized = JSON.stringify(listB.body.data);
    expect(serialized).not.toContain("Maya");
    expect(serialized).not.toContain(TALENT_ORG_ID);
    expect(serialized).not.toContain(MAYA_ID);
    expect(serialized).not.toContain("maya@talent.xeera.dev");
    expect(shared).not.toHaveProperty("organization_id");
    expect(shared).not.toHaveProperty("user_id");

    // Maya does not get her own sourced jobs shared back to her.
    const listMaya = await env!.json("/api/talent/opportunities", { cookie: maya });
    expect(listMaya.body.data).toHaveLength(0);

    // Talent B can research the shared opportunity, reusing the cited research flow.
    const researched = await env!.json(`/api/talent/opportunities/${shared.opportunity_id}/research`, { method: "POST", cookie: talentB });
    expect(researched.status).toBe(201);
    expect(researched.body.data.job.title).toBe("Senior Account Executive");
    const after = await env!.json("/api/talent/opportunities", { cookie: talentB });
    expect(after.body.data.find((item: any) => item.opportunity_id === shared.opportunity_id).status).toBe("researched");

    // The sharing event is recorded without any cross-tenant action on Maya's side.
    const activityB = await env!.services.activity.list(orgB, 20);
    expect(activityB.map((event) => event.kind)).toContain("talent.opportunity_researched");
  });
});

describe("weekly 3-company focus", () => {
  it("proposes 3 researched companies with solution plans, confirms, refines and swaps", async () => {
    env = await createTestEnv();
    registerTalentKey(env);
    const maya = await env.login("maya@talent.xeera.dev");
    await connectTalentVaultio(env);
    await completeMayaIntake(env);

    const seeded = [
      await seedResearch(env, TALENT_ORG_ID, MAYA_ID, { title: "Senior Account Executive", company: "Alpha Co", url: "https://alpha.example.test/jobs/1", createdAt: "2026-12-15T10:00:00.000Z" }),
      await seedResearch(env, TALENT_ORG_ID, MAYA_ID, { title: "Enterprise Account Executive", company: "Beta Co", url: "https://beta.example.test/jobs/2", createdAt: "2026-12-16T10:00:00.000Z" }),
      await seedResearch(env, TALENT_ORG_ID, MAYA_ID, { title: "Sales Closer", company: "Gamma Co", url: "https://gamma.example.test/jobs/3", createdAt: "2026-12-17T10:00:00.000Z" }),
      await seedResearch(env, TALENT_ORG_ID, MAYA_ID, { title: "Account Executive", company: "Delta Co", url: "https://delta.example.test/jobs/4", createdAt: "2026-12-18T10:00:00.000Z" }),
    ];

    const proposed = await env.json("/api/talent/focus/propose", { method: "POST", cookie: maya, body: { timezone_offset_minutes: 0 } });
    expect(proposed.status).toBe(200);
    const focus = proposed.body.data as WeeklyFocusView;
    expect(focus.status).toBe("proposed");
    expect(focus.items).toHaveLength(3);
    expect(focus.focus_size).toBe(3);
    expect(focus.pitch_cap).toBe(10);
    expect(focus.pitches_this_week).toBe(0);
    expect(focus.message).toMatch(/well-researched companies/i);
    for (const item of focus.items) {
      expect(item.status).toBe("proposed");
      expect(item.research_report_id).toBeTruthy();
      expect(item.solution_plan).toBeTruthy();
      const plan = item.solution_plan as FocusSolutionPlan;
      expect(plan.proposed_approach.length).toBeGreaterThan(5);
      expect(plan.outreach_angle.length).toBeGreaterThan(5);
      expect(plan.company_need.length).toBeGreaterThan(0);
      expect(plan.citations.length).toBeGreaterThan(0);
    }

    const conversation = await env.json("/api/conversations", { method: "POST", cookie: maya, body: {} });
    const conversationId = conversation.body.data.id;

    // Show solution for focus 1.
    const solutionMessage = await env.json(`/api/conversations/${conversationId}/messages`, {
      method: "POST",
      cookie: maya,
      body: { content: "Show solution for focus 1" },
    });
    expect(solutionMessage.status).toBe(200);
    const solutionText = solutionMessage.body.data.messages.at(-1).content;
    expect(solutionText).toMatch(/What the listing asks for/);
    expect(solutionText).toMatch(/Outreach angle/);
    expect(solutionText).toMatch(/changes for focus 1/);

    // Refine the solution collaboratively.
    const refinedMessage = await env.json(`/api/conversations/${conversationId}/messages`, {
      method: "POST",
      cookie: maya,
      body: { content: "changes for focus 1: lead with the enterprise migration story" },
    });
    expect(refinedMessage.status).toBe(200);
    expect(refinedMessage.body.data.messages.at(-1).content).toMatch(/lead with the enterprise migration story/);
    const afterRefine = (await env.json("/api/talent/focus", { cookie: maya })).body.data as WeeklyFocusView;
    expect(afterRefine.items[0].solution_plan?.refinements).toContain("lead with the enterprise migration story");

    // Confirm the week's 3 in chat.
    const confirmMessage = await env.json(`/api/conversations/${conversationId}/messages`, {
      method: "POST",
      cookie: maya,
      body: { content: "Confirm this week's 3 companies" },
    });
    expect(confirmMessage.status).toBe(200);
    const confirmText = confirmMessage.body.data.messages.at(-1).content;
    expect(confirmText).toMatch(/Status: locked in/);
    expect(confirmText).toMatch(/Pitch drafts this week: 0 of 10/);
    const confirmed = (await env.json("/api/talent/focus", { cookie: maya })).body.data as WeeklyFocusView;
    expect(confirmed.status).toBe("confirmed");
    expect(confirmed.items.every((item) => item.status === "confirmed")).toBe(true);

    // Swap slot 3 for the remaining good-fit company (keeps the focus confirmed).
    const swapped = await env.json("/api/talent/focus/replace", {
      method: "POST",
      cookie: maya,
      body: { position: 3, timezone_offset_minutes: 0 },
    });
    expect(swapped.status).toBe(200);
    const updated = swapped.body.data as WeeklyFocusView;
    expect(updated.status).toBe("confirmed");
    expect(updated.items).toHaveLength(3);
    const used = new Set(seeded.filter((entry) => focus.items.some((item) => item.research_report_id === entry.id)).map((entry) => entry.id));
    const remaining = seeded.find((entry) => !used.has(entry.id))!;
    const slot3 = updated.items.find((item) => item.position === 3)!;
    expect(slot3.research_report_id).toBe(remaining.id);
    expect(slot3.status).toBe("confirmed");
    expect(slot3.solution_plan).toBeTruthy();
    expect(updated.items.map((item) => item.company).sort()).toEqual(
      [focus.items[0].company, focus.items[1].company, remaining.report.job.company].sort(),
    );
  });
});

describe("strict pitch rules (3 focus, hard cap 10, no mass pitches)", () => {
  it("warns beyond the focus, allows one pitch per company, hard-caps at 10 a week and refuses mass pitches", async () => {
    env = await createTestEnv();
    registerTalentKey(env);
    const maya = await env.login("maya@talent.xeera.dev");
    await connectTalentVaultio(env);
    await completeMayaIntake(env);

    const focusResearch: Array<{ id: string; report: CompanyResearchReport }> = [];
    for (let index = 1; index <= 3; index += 1) {
      focusResearch.push(await seedResearch(env, TALENT_ORG_ID, MAYA_ID, {
        title: `Account Executive ${index}`,
        company: `Focus ${index} Co`,
        url: `https://focus${index}.example.test/jobs`,
        createdAt: `2026-12-1${index}T10:00:00.000Z`,
      }));
    }
    const outside = await seedResearch(env, TALENT_ORG_ID, MAYA_ID, {
      title: "Sales Closer",
      company: "Outside Co",
      url: "https://outside.example.test/jobs",
      createdAt: "2026-12-01T10:00:00.000Z",
    });

    const proposed = await env.services.talent.ensureWeeklyFocus(TALENT_ORG_ID, MAYA_ID, { timezone_offset_minutes: 0 });
    expect(proposed?.items).toHaveLength(3);
    await env.services.talent.confirmWeeklyFocus(TALENT_ORG_ID, MAYA_ID, { timezone_offset_minutes: 0 });

    // First pitch for a focus company: no warning, linked to the focus.
    const first = await env.json("/api/talent/pitches", {
      method: "POST",
      cookie: maya,
      body: { research_report_id: focusResearch[0].id, timezone_offset_minutes: 0 },
    });
    expect(first.status).toBe(201);
    expect(first.body.data.focus_company).toBe(true);
    expect(first.body.data.focus_warning).toBeNull();
    expect(first.body.data.weekly_pitch_count).toBe(1);
    expect(first.body.data.weekly_pitch_cap).toBe(10);
    const focusAfterPitch = (await env.json("/api/talent/focus", { cookie: maya })).body.data as WeeklyFocusView;
    expect(focusAfterPitch.items.find((item) => item.research_report_id === focusResearch[0].id)?.pitch_id).toBe(first.body.data.id);

    // Same company again this week: returns the existing draft (no duplicate).
    const duplicate = await env.json("/api/talent/pitches", {
      method: "POST",
      cookie: maya,
      body: { research_report_id: focusResearch[0].id, timezone_offset_minutes: 0 },
    });
    expect(duplicate.status).toBe(201);
    expect(duplicate.body.data.id).toBe(first.body.data.id);
    expect((await env.json("/api/talent/pitches", { cookie: maya })).body.data).toHaveLength(1);

    // A company outside the focus: allowed, but Xeera explains the consequences.
    const offFocus = await env.json("/api/talent/pitches", {
      method: "POST",
      cookie: maya,
      body: { research_report_id: outside.id, timezone_offset_minutes: 0 },
    });
    expect(offFocus.status).toBe(201);
    expect(offFocus.body.data.focus_company).toBe(false);
    expect(offFocus.body.data.focus_warning).toMatch(/Reality check/i);
    expect(offFocus.body.data.focus_warning).toMatch(/hard weekly cap of 10/i);
    expect(offFocus.body.data.weekly_pitch_count).toBe(2);

    // Fill up to the hard cap of 10 pitches across distinct companies.
    for (let index = 1; index <= 8; index += 1) {
      const extra = await seedResearch(env, TALENT_ORG_ID, MAYA_ID, {
        title: `Account Executive Extra ${index}`,
        company: `Extra ${index} Co`,
        url: `https://extra${index}.example.test/jobs`,
        createdAt: `2026-12-0${index}T10:00:00.000Z`,
      });
      const drafted = await env.json("/api/talent/pitches", {
        method: "POST",
        cookie: maya,
        body: { research_report_id: extra.id, timezone_offset_minutes: 0 },
      });
      expect(drafted.status).toBe(201);
      expect(drafted.body.data.weekly_pitch_count).toBe(index + 2);
    }
    const capped = await env.json("/api/talent/pitches", { cookie: maya });
    expect(capped.body.data).toHaveLength(10);

    const eleventh = await seedResearch(env, TALENT_ORG_ID, MAYA_ID, {
      title: "Account Executive Eleven",
      company: "Eleven Co",
      url: "https://eleven.example.test/jobs",
      createdAt: "2026-12-01T10:00:00.000Z",
    });
    const blocked = await env.json("/api/talent/pitches", {
      method: "POST",
      cookie: maya,
      body: { research_report_id: eleventh.id, timezone_offset_minutes: 0 },
    });
    expect(blocked.status).toBe(429);
    expect(blocked.body.error.code).toBe("weekly_pitch_limit");
    expect(blocked.body.error.message).toMatch(/hard cap of 10/i);
    expect((await env.json("/api/talent/pitches", { cookie: maya })).body.data).toHaveLength(10);

    // Mass pitch / mass application requests are refused in chat, creating nothing.
    const conversation = await env.json("/api/conversations", { method: "POST", cookie: maya, body: {} });
    const mass = await env.json(`/api/conversations/${conversation.body.data.id}/messages`, {
      method: "POST",
      cookie: maya,
      body: { content: "Draft pitches for all jobs and apply to everything for me" },
    });
    expect(mass.status).toBe(200);
    const massReply = mass.body.data.messages.at(-1).content;
    expect(massReply).toMatch(/don't do mass pitches or mass applications/i);
    expect(massReply).toMatch(/never send anything or apply on your behalf/i);
    expect((await env.json("/api/talent/pitches", { cookie: maya })).body.data).toHaveLength(10);
  });
});

describe("morning briefs", () => {
  it("renders brief HTML safely", () => {
    const html = renderBriefHtml("Good morning\n\n## Focus\n• **Acme** — Role\n<script>alert(1)</script>");
    expect(html).toContain("<strong>Acme</strong>");
    expect(html).toContain("<li>");
    expect(html).toContain("&lt;script&gt;");
    expect(html).not.toContain("<script>");
  });

  it("delivers a Monday talent brief in-app and by email once per day, proposes focus, and runs for recruiters via schedules", async () => {
    env = await createTestEnv({
      config: { email: { resendApiKey: "re_test_key", from: "Xeera <hello@xeera.vaultio.tech>", exposeResetLink: false } },
    });
    await env.services.talent.saveIntakeAnswer(TALENT_ORG_ID, MAYA_ID, "desired_role", "Senior Account Executive");
    await env.services.talent.saveIntakeAnswer(TALENT_ORG_ID, MAYA_ID, "locations", "Remote");
    for (let index = 1; index <= 3; index += 1) {
      await seedResearch(env, TALENT_ORG_ID, MAYA_ID, {
        title: `Account Executive ${index}`,
        company: `Brief ${index} Co`,
        url: `https://brief${index}.example.test/jobs`,
        createdAt: `2026-12-1${index}T10:00:00.000Z`,
      });
    }
    await seedSharedOpportunity(env, TALENT_ORG_ID, MAYA_ID, {
      title: "Senior Account Executive — Payments",
      company: "Shared Opp Co",
      location: "Remote (UK)",
      url: "https://shared.example.test/jobs/1",
      reasons: ["Matches your target role: Senior Account Executive"],
    });

    const emailCalls: Array<{ url: string; body: any }> = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (url: any, init: any) => {
      emailCalls.push({ url: String(url), body: init?.body ? JSON.parse(String(init.body)) : null });
      return { ok: true, status: 200, json: async () => ({ id: "email_1" }) } as unknown as Response;
    }) as typeof fetch;
    try {
      const monday = new Date("2026-12-21T08:05:00.000Z");
      const result = await env.services.briefs.runForUser({ organizationId: TALENT_ORG_ID, userId: MAYA_ID, now: monday });
      expect(result.skipped).toBeUndefined();
      expect(result.brief?.email_status).toBe("sent");
      expect(result.brief?.brief_date).toBe("2026-12-21");
      expect(result.conversation_id).toBeTruthy();

      // Email went through Resend from the Xeera sender domain.
      expect(emailCalls).toHaveLength(1);
      expect(emailCalls[0].url).toBe("https://api.resend.com/emails");
      expect(emailCalls[0].body.from).toBe("Xeera <hello@xeera.vaultio.tech>");
      expect(emailCalls[0].body.to).toEqual(["maya@talent.xeera.dev"]);
      expect(emailCalls[0].body.subject).toMatch(/morning brief/i);
      expect(emailCalls[0].body.text).toMatch(/Your focus this week/);
      expect(emailCalls[0].body.text).toMatch(/New opportunities shared with you/);
      expect(emailCalls[0].body.text).toContain("Senior Account Executive — Payments");

      // Monday proposed the week's 3 companies with solution plans.
      const focus = (await env.services.talent.getWeeklyFocus(TALENT_ORG_ID, MAYA_ID, { now: monday, timezone_offset_minutes: 0 })) as WeeklyFocusView;
      expect(focus.status).toBe("proposed");
      expect(focus.week_start).toBe("2026-12-21");
      expect(focus.items).toHaveLength(3);
      expect(focus.items.every((item) => item.solution_plan !== null)).toBe(true);

      // In-app: a fresh conversation with the brief message and action chips.
      const maya = await env.login("maya@talent.xeera.dev");
      const conversations = await env.json("/api/conversations", { cookie: maya });
      const briefConversation = conversations.body.data.find((item: any) => item.title === "Morning brief · 2026-12-21");
      expect(briefConversation).toBeTruthy();
      const detail = await env.json(`/api/conversations/${briefConversation.id}`, { cookie: maya });
      const message = detail.body.data.messages[0];
      expect(message.role).toBe("assistant");
      expect(message.content).toMatch(/Good morning, Maya/);
      expect(message.content).toMatch(/Your focus this week/);
      expect(message.content).toMatch(/New opportunities shared with you/);
      expect(message.metadata.morning_brief).toBe(true);
      expect(message.metadata.actions).toEqual(expect.arrayContaining([
        expect.objectContaining({ label: "Confirm this week's 3", kind: "confirm_focus" }),
      ]));
      expect(detail.body.data.messages).toHaveLength(1);

      // Same day again: skipped, no duplicate email or conversation.
      const second = await env.services.briefs.runForUser({ organizationId: TALENT_ORG_ID, userId: MAYA_ID, now: monday });
      expect(second.skipped).toBe(true);
      expect(emailCalls).toHaveLength(1);
      const conversationsAfter = await env.json("/api/conversations", { cookie: maya });
      expect(conversationsAfter.body.data.filter((item: any) => item.title?.startsWith("Morning brief"))).toHaveLength(1);

      // Recruiter brief covers missions/approvals and is delivered in-app + email.
      const ownerResult = await env.services.briefs.runForUser({
        organizationId: ACME_ORG_ID,
        userId: ACME_OWNER_ID,
        now: new Date("2026-12-19T08:05:00.000Z"),
      });
      expect(ownerResult.brief?.account_type).toBe("company");
      expect(ownerResult.brief?.email_status).toBe("sent");
      expect(ownerResult.brief?.content).toMatch(/Screening missions/);
      expect(ownerResult.brief?.content).toMatch(/Waiting on you/);
      expect(ownerResult.brief?.content).toMatch(/Vaultio isn't connected yet/);
      const owner = await env.login("owner@acme.xeera.dev");
      const ownerConversations = await env.json("/api/conversations", { cookie: owner });
      expect(ownerConversations.body.data.some((item: any) => item.title === "Morning brief · 2026-12-19")).toBe(true);
      expect(emailCalls.at(-1)?.body.to).toEqual(["owner@acme.xeera.dev"]);

      // Schedules: the morning brief schedule is auto-created at 08:00 local and runs through the worker.
      const recruiter = await env.login("recruiter@acme.xeera.dev");
      const schedules = await env.json("/api/schedules", { cookie: recruiter });
      const briefSchedule = schedules.body.data.find((item: any) => item.kind === "morning_brief");
      expect(briefSchedule).toMatchObject({ cadence: "daily", time_of_day: "08:00", status: "active" });
      // Cannot delete the auto brief — pause/reschedule instead.
      expect((await env.json(`/api/schedules/${briefSchedule.id}`, { method: "DELETE", cookie: recruiter })).status).toBe(409);
      await env.services.db.run(`UPDATE schedules SET next_run_at = ? WHERE id = ?`, new Date(Date.now() - 60_000).toISOString(), briefSchedule.id);
      const processed = await env.services.worker.tickSchedules(new Date());
      expect(processed).toBe(1);
      const ran = (await env.json("/api/schedules", { cookie: recruiter })).body.data.find((item: any) => item.id === briefSchedule.id);
      expect(ran.last_status).toBe("ok");
      expect(ran.last_result).toMatch(/Good morning/);

      // Timezone preference updates the auto brief schedule.
      const tz = await env.json("/api/preferences/timezone", { method: "PUT", cookie: recruiter, body: { timezone_offset_minutes: 60 } });
      expect(tz.status).toBe(200);
      expect(tz.body.data.timezone_offset_minutes).toBe(60);
      const afterTz = (await env.json("/api/schedules", { cookie: recruiter })).body.data.find((item: any) => item.id === briefSchedule.id);
      expect(afterTz.timezone_offset_minutes).toBe(60);
      expect((await env.json("/api/session", { cookie: recruiter })).body.data.user.timezone_offset_minutes).toBe(60);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
