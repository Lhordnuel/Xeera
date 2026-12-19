import { afterEach, describe, expect, it } from "vitest";
import {
  connectTalentVaultio,
  connectVaultio,
  createTestEnv,
  drainWorker,
  type TestEnv,
} from "./helpers/testEnv";
import { TALENT_API_KEY, TALENT_SCOPES } from "./helpers/fakeVaultio";

/**
 * Live Postgres integration checks (Supabase). Skipped unless
 * XEERA_TEST_DATABASE_URL is set; run with:
 *   XEERA_TEST_DATABASE_URL=postgresql://… npx vitest run tests/pg.integration.test.ts --no-file-parallelism
 * The test harness truncates Xeera tables before each environment, so only
 * point this at the dedicated Xeera project, never at real data.
 */
const RUN = Boolean(process.env.XEERA_TEST_DATABASE_URL);
const TIMEOUT = 300_000;

let env: TestEnv | null = null;
afterEach(async () => {
  if (env) await env.cleanup();
  env = null;
});

function registerTalentKey(target: TestEnv): void {
  target.fake.state.acceptedKeys.set(TALENT_API_KEY, { accountType: "talent", scopes: [...TALENT_SCOPES] });
}

describe.skipIf(!RUN)("Postgres (Supabase) runtime", () => {
  it("runs the talent flow, schedules, activity and account management on Postgres", async () => {
    env = await createTestEnv();
    registerTalentKey(env);
    const maya = await env.login("maya@talent.xeera.dev");

    // Registration + password/profile management.
    const other = await env.json("/api/auth/register", {
      method: "POST",
      body: { email: "pg.talent@example.com", password: "correct-horse-battery", display_name: "PG Talent", account_type: "talent" },
    });
    expect(other.status).toBe(201);
    const otherCookie = other.response.headers.get("set-cookie")!.match(/xeera_session=[^;]+/)![0];
    const renamed = await env.json("/api/auth/profile", { method: "PATCH", cookie: otherCookie, body: { display_name: "PG Talent Renamed" } });
    expect(renamed.status).toBe(200);
    expect(renamed.body.data.user.display_name).toBe("PG Talent Renamed");
    const pw = await env.json("/api/auth/password", { method: "POST", cookie: otherCookie, body: { current_password: "correct-horse-battery", new_password: "new-password-123" } });
    expect(pw.status).toBe(200);
    expect((await env.json("/api/auth/login", { method: "POST", body: { email: "pg.talent@example.com", password: "new-password-123" } })).status).toBe(200);

    // Intake through chat.
    const conversation = await env.json("/api/conversations", { method: "POST", cookie: maya, body: {} });
    const conversationId = conversation.body.data.id;
    for (const answer of [
      "Senior Account Executive at a SaaS company",
      "Remote in the UK",
      "Senior, 6 years of experience",
      "B2B Sales, CRM and Negotiation",
      "Remote-first company with a real product",
      "£80k, available in a month",
    ]) {
      const response = await env.json(`/api/conversations/${conversationId}/messages`, { method: "POST", cookie: maya, body: { content: answer } });
      expect(response.status).toBe(200);
    }
    let profile = await env.json("/api/talent/profile", { cookie: maya });
    expect(profile.body.data.step).toBe("connect");
    expect(profile.body.data.intake.desired_role).toContain("Senior Account Executive");

    // Connect fake Vaultio talent key + verified report.
    await connectTalentVaultio(env);
    const refresh = await env.json(`/api/conversations/${conversationId}/messages`, { method: "POST", cookie: maya, body: { content: "refresh my report" } });
    expect(refresh.status).toBe(200);
    const reportMessage = refresh.body.data.messages.at(-1);
    const report = reportMessage.metadata.cards.find((card: any) => card.type === "verification_report").report;
    expect(report.verified_skills).toEqual(expect.arrayContaining([
      expect.objectContaining({ skill: "B2B Sales", status: "proven" }),
      expect.objectContaining({ skill: "CRM", status: "partial" }),
    ]));
    expect(report.gaps).toEqual(expect.arrayContaining([expect.objectContaining({ skill: "Pipeline Management", status: "not_shown" })]));
    profile = await env.json("/api/talent/profile", { cookie: maya });
    expect(profile.body.data.step).toBe("jobs");

    // Jobs → research → pitch → edit → approve → export.
    const jobsResponse = await env.json(`/api/conversations/${conversationId}/messages`, {
      method: "POST",
      cookie: maya,
      body: { content: "find jobs", action: "source_jobs", job_scope: "vaultio" },
    });
    const jobsCard = jobsResponse.body.data.messages.at(-1).metadata.cards.find((card: any) => card.type === "jobs");
    expect(jobsCard.run.jobs).toHaveLength(2);
    const jobId = jobsCard.run.jobs[0].id;
    const researchResponse = await env.json(`/api/conversations/${conversationId}/messages`, { method: "POST", cookie: maya, body: { content: "Research this job", action: "research_job", job_id: jobId } });
    const research = researchResponse.body.data.messages.at(-1).metadata.cards.find((card: any) => card.type === "company_research").report;
    expect(research.web_research_status).toBe("not_configured");
    expect(research.citations.length).toBeGreaterThan(0);
    expect(research.solution_angle.summary).toMatch(/Vaultio-verified B2B Sales/);

    const pitchResponse = await env.json(`/api/conversations/${conversationId}/messages`, { method: "POST", cookie: maya, body: { content: "draft my pitch" } });
    const pitch = pitchResponse.body.data.messages.at(-1).metadata.cards.find((card: any) => card.type === "pitch").pitch;
    expect(pitch).toMatchObject({ status: "draft", delivery: "draft_ready_not_sent", sent_by_xeera: false });
    const edited = await env.json(`/api/talent/pitches/${pitch.id}`, { method: "PATCH", cookie: maya, body: { subject: "PG edited subject" } });
    expect(edited.status).toBe(200);
    expect((await env.json(`/api/talent/pitches/${pitch.id}/export?format=text`, { cookie: maya })).status).toBe(409);
    const approved = await env.json(`/api/talent/pitches/${pitch.id}/approve`, { method: "POST", cookie: maya });
    expect(approved.body.data.status).toBe("approved");
    const exported = await env.json(`/api/talent/pitches/${pitch.id}/export?format=text`, { cookie: maya });
    expect(exported.status).toBe(200);
    expect(exported.body.data.content).toContain("Subject: PG edited subject");
    expect(exported.body.data.content).toMatch(/not sent by Xeera/i);
    const mailto = await env.json(`/api/talent/pitches/${pitch.id}/export?format=mailto`, { cookie: maya });
    expect(mailto.body.data.mailto_url).toMatch(/^mailto:\?subject=/);

    // Schedules: create, make due, run through the worker (fresh conversation).
    const schedule = await env.json("/api/schedules", {
      method: "POST",
      cookie: maya,
      body: { title: "PG schedule", prompt: "find jobs", kind: "job_scan", cadence: "daily", time_of_day: "09:00", timezone_offset_minutes: 0 },
    });
    expect(schedule.status).toBe(201);
    const scheduleId = schedule.body.data.id;
    await env.services.db.run(`UPDATE schedules SET next_run_at = ? WHERE id = ?`, new Date(Date.now() - 60_000).toISOString(), scheduleId);
    expect(await env.services.worker.tickSchedules(new Date())).toBe(1);
    const schedules = await env.json("/api/schedules", { cookie: maya });
    expect(schedules.body.data[0]).toMatchObject({ id: scheduleId, last_status: "ok" });
    expect(schedules.body.data[0].last_result).toMatch(/I hand-picked \*\*2\*\* roles/i);
    const conversations = await env.json("/api/conversations", { cookie: maya });
    expect(conversations.body.data.some((item: any) => item.title === "Scheduled: PG schedule")).toBe(true);

    // Activity + computer snapshot + ledger reflect real rows.
    const computer = await env.json("/api/computer", { cookie: maya });
    expect(computer.body.data.counts).toMatchObject({ research_reports: 1, sourced_jobs: 2, schedules: 1 });
    expect(computer.body.data.activity.map((event: any) => event.kind)).toEqual(expect.arrayContaining([
      "talent.intake_completed", "talent.report_generated", "talent.jobs_sourced", "talent.research_completed",
      "talent.pitch_approved", "schedule.ran",
    ]));
    const ledger = await env.json("/api/ledger", { cookie: maya });
    expect(ledger.body.data.map((entry: any) => entry.action)).toEqual(expect.arrayContaining(["pitch.edited", "pitch.approved", "pitch.exported"]));
    expect((await env.json("/api/demo/accounts", { cookie: maya })).status).toBe(404);
  }, TIMEOUT);

  it("runs a recruiter screening mission and the consent-gated approval gate on Postgres", async () => {
    env = await createTestEnv();
    await connectVaultio(env);
    const owner = await env.login("owner@acme.xeera.dev");
    const conversation = await env.json("/api/conversations", { method: "POST", cookie: owner, body: {} });
    const id = conversation.body.data.id;

    const message = await env.json(`/api/conversations/${id}/messages`, {
      method: "POST",
      cookie: owner,
      body: { content: "Screen the applicants for Senior Sales Closer" },
    });
    expect(message.status).toBe(200);
    expect(message.body.data.mission.status).toBe("queued");
    const missionId = message.body.data.mission.id;

    await drainWorker(env);
    const detail = await env.json(`/api/missions/${missionId}`, { cookie: owner });
    expect(detail.status).toBe(200);
    expect(detail.body.data.mission.status).toBe("completed");
    expect(detail.body.data.report.findings).toHaveLength(1);
    const finding = detail.body.data.report.findings[0];
    expect(finding.candidate_name).toBe("Jordan Blake");
    expect(["proven", "partial", "not_shown", "not_assessed"]).toContain(finding.evidence_status);

    // Prepare invitation → consent gate → worker execution + verification.
    const prepared = await env.json(`/api/missions/${missionId}/approvals`, { method: "POST", cookie: owner, body: { candidate_id: finding.candidate_id } });
    expect(prepared.status).toBe(201);
    const approvalId = prepared.body.data.id;
    expect(prepared.body.data.status).toBe("pending");

    const noConsent = await env.json(`/api/approvals/${approvalId}/approve`, { method: "POST", cookie: owner, body: { consent_confirmed: false } });
    expect(noConsent.status).toBe(422);
    expect(noConsent.body.error.code).toBe("consent_required");

    const approved = await env.json(`/api/approvals/${approvalId}/approve`, {
      method: "POST",
      cookie: owner,
      body: { consent_confirmed: true, consent_basis: "Candidate confirmed consent on a call on 16 Dec" },
    });
    expect(approved.status).toBe(200);
    expect(approved.body.data.status).toBe("approved");

    await drainWorker(env);
    const approvals = await env.json("/api/approvals", { cookie: owner });
    const executed = approvals.body.data.find((item: any) => item.id === approvalId);
    expect(executed).toMatchObject({ status: "executed", execution_status: "succeeded" });
    expect(executed.result).toMatchObject({ verified: true, delivery: "link_only_not_sent" });
    expect(executed.result.invite_url).toMatch(/^https:\/\/vaultio\.tech\/apply\//);

    const ledger = await env.json("/api/ledger", { cookie: owner });
    expect(ledger.body.data.map((entry: any) => entry.action)).toEqual(expect.arrayContaining([
      "mission.created", "mission.completed", "approval.requested", "approval.approved", "invitation.created_and_verified",
    ]));

    // Messages in the conversation include the completion + approval announcements.
    const convo = await env.json(`/api/conversations/${id}`, { cookie: owner });
    expect(convo.body.data.messages.some((item: any) => item.role === "assistant" && /Screening report ready/i.test(item.content))).toBe(true);
    expect(convo.body.data.messages.some((item: any) => item.role === "assistant" && /has not sent or confirmed delivery/i.test(item.content))).toBe(true);

    // Outbox row was marked published.
    const outbox = await env.services.db.all<any>(`SELECT status FROM outbox_events`);
    expect(outbox.every((row) => row.status === "published")).toBe(true);
  }, TIMEOUT);
});
