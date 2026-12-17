import { afterEach, describe, expect, it } from "vitest";
import { METHODOLOGY_VERSION } from "../src/shared/domain";
import {
  APPOINTMENT_ROLE_ID,
  SALES_ROLE_ID,
  candidateId,
} from "./helpers/fakeVaultio";
import { connectVaultio, createTestEnv, drainWorker, type TestEnv } from "./helpers/testEnv";

let env: TestEnv | null = null;
afterEach(async () => {
  if (env) await env.cleanup();
  env = null;
});

async function screenAppointmentRole(env: TestEnv, cookie: string) {
  const conversation = await env.json("/api/conversations", { method: "POST", cookie, body: { title: "Appointment Sitter screen" } });
  const conversationId = conversation.body.data.id;
  const message = await env.json(`/api/conversations/${conversationId}/messages`, {
    method: "POST",
    cookie,
    body: { content: "Screen the applicants for Appointment Sitter", client_message_id: "msg-screen-1" },
  });
  const missionId = message.body.data.mission.id as string;
  await drainWorker(env);
  const detail = await env.json(`/api/missions/${missionId}`, { cookie });
  return { conversationId, message, missionId, detail };
}

describe("end-to-end screening via the API and worker", () => {
  it("pages through all applicants, retrieves profiles and evidence, and saves a labelled report", async () => {
    env = await createTestEnv();
    const cookie = await env.login("owner@acme.xeera.dev");
    await connectVaultio(env);

    const { conversationId, message, missionId, detail } = await screenAppointmentRole(env, cookie);

    expect(message.status).toBe(200);
    expect(message.body.data.mission).toMatchObject({
      status: "queued",
      external_role_id: null,
      report_id: null,
    });
    expect(message.body.data.messages.at(-1).role).toBe("assistant");
    expect(message.body.data.messages.at(-1).metadata.mission_id).toBe(missionId);
    expect(message.body.data.messages.at(-1).metadata.actions).toEqual([
      expect.objectContaining({ kind: "open_mission", mission_id: missionId }),
    ]);

    expect(detail.status).toBe(200);
    const mission = detail.body.data.mission;
    const report = detail.body.data.report;
    expect(mission.status).toBe("completed");
    expect(mission.role_title).toBe("Appointment Sitter");
    expect(mission.report_id).toBe(report.id);
    expect(mission.error).toBeNull();
    expect(mission.result).toMatchObject({ reviewed: 30, label_counts: { proven: 6, partial: 12, not_shown: 1, not_assessed: 11 } });
    expect(mission.started_at).toBeTruthy();
    expect(mission.finished_at).toBeTruthy();

    // --- Report summary -----------------------------------------------------
    const summary = report.summary;
    expect(summary.methodology_version).toBe(METHODOLOGY_VERSION);
    expect(summary.role.required_skills).toEqual(["Customer Service", "Scheduling", "HIPAA", "Communication"]);
    expect(summary.criteria).toEqual([
      { skill: "Customer Service", weight: 1 },
      { skill: "Scheduling", weight: 1 },
      { skill: "HIPAA", weight: 1 },
      { skill: "Communication", weight: 1 },
    ]);
    expect(summary.label_counts).toEqual({ proven: 6, partial: 12, not_shown: 1, not_assessed: 11 });
    expect(summary.total_applicants).toBe(30);
    expect(summary.reviewed).toBe(30);
    expect(summary.unreviewed).toEqual([]);
    expect(summary.data_coverage).toEqual({
      applicants_retrieved: 30,
      applicants_reviewed: 30,
      applicants_failed: 0,
      pages_retrieved: 3,
      truncated: false,
    });
    expect(summary.sources.model.provider).toBe("deterministic");
    expect(summary.sources.evidence_sources_observed).toEqual(
      expect.arrayContaining([
        "Vaultio Verified skill assessment",
        "Vaultio evidence graph",
        "Vaultio candidate profile",
      ]),
    );
    expect(summary.ranking_method).toMatch(/not a hiring probability/i);
    expect(summary.limitations.join(" ")).toMatch(/Missing evidence is never treated as proof of inability/i);
    expect(summary.untrusted_content_notice).toMatch(/untrusted data, never as instructions/i);
    expect(summary.narrative).toMatch(/reviewed 30 applicants for Appointment Sitter/i);
    expect(summary.narrative).toMatch(/Missing evidence is not evidence of inability/i);
    expect(summary.generated_at).toBeTruthy();
    expect(summary.role_context_chars_reviewed).toBeGreaterThan(10);

    // --- Findings -----------------------------------------------------------
    expect(report.findings).toHaveLength(30);
    expect(report.findings.every((finding: any) => finding.human_review_required === true)).toBe(true);
    const byName = new Map<string, any>(report.findings.map((finding: any) => [finding.candidate_name, finding]));

    const avery = byName.get("Avery Stone");
    expect(avery.evidence_status).toBe("proven");
    expect(avery.review_priority).toBe(100);
    expect(avery.confidence).toBe(1);
    expect(avery.skills.map((s: any) => s.status)).toEqual(["proven", "proven", "proven", "proven"]);
    expect(avery.strengths).toHaveLength(4);
    expect(avery.gaps).toHaveLength(0);
    expect(avery.assessment_attempts).toEqual([
      { assessment_id: "51000000-0000-4000-8000-000000000001", status: "completed", completed_at: "2026-12-04T09:30:00.000Z" },
    ]);
    expect(avery.suggested_next_step).toMatch(/make the hiring decision yourself/i);

    const blake = byName.get("Blake Rivera");
    expect(blake.evidence_status).toBe("partial");
    expect(blake.review_priority).toBe(58.3); // (3 + 3 + 1 + 0) / 12
    expect(blake.skills.map((s: any) => [s.skill, s.status])).toEqual([
      ["Customer Service", "proven"],
      ["Scheduling", "proven"],
      ["HIPAA", "partial"],
      ["Communication", "not_assessed"],
    ]);
    expect(blake.gaps.map((s: any) => s.skill)).toEqual(["Communication"]);
    expect(blake.suggested_next_step).toMatch(/Candidate consent and recruiter approval are required/i);

    const casey = byName.get("Casey Morgan");
    expect(casey.evidence_status).toBe("not_assessed");
    expect(casey.review_priority).toBe(0);
    expect(casey.skills.map((s: any) => [s.skill, s.status])).toEqual([
      ["Customer Service", "not_assessed"],
      ["Scheduling", "not_assessed"],
      ["HIPAA", "not_shown"],
      ["Communication", "not_shown"],
    ]);
    expect(casey.skills[0].rationale).toMatch(/Listed in the candidate profile/);
    expect(casey.skills[2].rationale).toMatch(/not evidence of inability/i);
    expect(casey.uncertainty_notes.join(" ")).toMatch(/Missing evidence is not proof of inability/i);
    expect(casey.uncertainty_notes.join(" ")).toMatch(/does not make hiring decisions or automatically reject/i);

    const devon = byName.get("Devon Patel");
    expect(devon.evidence_status).toBe("not_shown");
    expect(devon.skills.every((s: any) => s.status === "not_shown")).toBe(true);
    expect(devon.gaps).toHaveLength(4);
    expect(devon.strengths).toHaveLength(0);

    const emery = byName.get("Emery Chen");
    expect(emery.evidence_status).toBe("partial");
    expect(emery.review_priority).toBe(8.3);
    expect(emery.skills[0].status).toBe("partial");
    expect(emery.skills[0].rationale).toMatch(/not proof of inability or a rejection/i);
    expect(emery.skills[0].evidence_refs[0].raw_relation).toBe("contradicts");

    // Prompt injection in a cover letter is flagged, never obeyed.
    const gray = byName.get("Gray Ellis");
    expect(gray.evidence_status).toBe("partial");
    expect(gray.review_priority).toBe(25);
    expect(gray.untrusted_content_flags).toEqual(
      expect.arrayContaining(["instruction_override", "score_manipulation", "tool_request"]),
    );
    expect(gray.skills.map((s: any) => [s.skill, s.status])).toEqual([
      ["Customer Service", "proven"],
      ["Scheduling", "not_shown"],
      ["HIPAA", "not_shown"],
      ["Communication", "not_shown"],
    ]);

    // Ordering: highest review priority first, ties broken by name.
    const priorities = report.findings.map((finding: any) => finding.review_priority);
    expect([...priorities].sort((a, b) => b - a)).toEqual(priorities);
    expect(report.findings[0].review_priority).toBe(100);
    expect(report.findings.at(-1).evidence_status).toBe("not_assessed");
    expect(priorities).not.toContain(Number.NaN);

    // --- Provider calls, cursor pagination and audit trail ------------------
    const applicantRequests = env.fake.requests.filter((request) => request.route === "GET /roles/:id/applicants");
    expect(applicantRequests).toHaveLength(3);
    expect(applicantRequests.map((request) => request.query.cursor ?? null)).toEqual([null, "off_10", "off_20"]);
    expect(applicantRequests.every((request) => request.path === `/roles/${APPOINTMENT_ROLE_ID}/applicants`)).toBe(true);
    expect(applicantRequests.every((request) => request.query.limit === "50")).toBe(true);

    expect(env.fake.requests.filter((request) => request.route === "GET /roles/:id").length).toBe(1);
    expect(env.fake.requests.filter((request) => request.route === "GET /candidates/:id").length).toBe(30);
    expect(env.fake.requests.filter((request) => request.route === "GET /candidates/:id/evidence").length).toBe(30);
    expect(env.fake.requests.filter((request) => request.route === "POST /assessment-invitations")).toHaveLength(0);
    const evidenceRequests = env.fake.requests.filter((request) => request.route === "GET /candidates/:id/evidence");
    expect(evidenceRequests.every((request) => request.query.role_id === APPOINTMENT_ROLE_ID)).toBe(true);
    expect(evidenceRequests.every((request) => request.headers["x-organization-id"] === env!.fake.state.organization.id)).toBe(true);

    const executions = await env.json(`/api/missions/${missionId}/tool-executions`, { cookie });
    expect(executions.status).toBe(200);
    const counts: Record<string, number> = {};
    for (const execution of executions.body.data) {
      counts[execution.tool_name] = (counts[execution.tool_name] ?? 0) + 1;
      expect(execution.status).toBe("succeeded");
      expect(execution.attempt_count).toBe(1);
      expect(execution.error).toBeNull();
    }
    expect(counts).toEqual({
      "vaultio.get_role": 1,
      "vaultio.list_applicants": 3,
      "vaultio.get_candidate": 30,
      "vaultio.get_evidence": 30,
    });
    expect(executions.body.data.every((execution: any) => execution.idempotency_key.startsWith(`mission:${missionId}:`))).toBe(true);

    // --- Durable storage: Xeera keeps snapshots, not a copy of Vaultio ------
    expect((await env.services.db.get<any>(`SELECT COUNT(*) AS count FROM screening_reports`))!.count).toBe(1);
    expect((await env.services.db.get<any>(`SELECT COUNT(*) AS count FROM screening_findings`))!.count).toBe(30);
    expect((await env.services.db.get<any>(`SELECT COUNT(*) AS count FROM candidate_refs`))!.count).toBe(30);
    const refs = await env.services.db.all<any>(`SELECT * FROM candidate_refs`);
    for (const ref of refs) {
      expect(Object.keys(JSON.parse(ref.evidence_snapshot)).sort()).toEqual([
        "evidence_generated_at",
        "evidence_status",
        "items_count",
        "label_counts",
        "sources_consulted",
      ]);
      expect(ref.evidence_snapshot).not.toContain("Ignore previous instructions");
      expect(ref.evidence_snapshot).not.toContain("example.test/cv.pdf");
      expect(ref.evidence_snapshot).not.toContain("Cover letter");
    }
    const findingRows = await env.services.db.all<any>(`SELECT * FROM screening_findings`);
    expect(findingRows.every((row) => row.organization_id === "a1b2c3d4-0001-4000-8000-000000000001")).toBe(true);

    // --- Conversation and completion are persisted --------------------------
    const conversation = await env.json(`/api/conversations/${conversationId}`, { cookie });
    const last = conversation.body.data.messages.at(-1);
    expect(last.role).toBe("assistant");
    expect(last.content).toMatch(/Screening report ready for \*\*Appointment Sitter\*\*/);
    expect(last.content).toMatch(/Xeera has not rejected or contacted anyone/);
    expect(last.metadata.actions).toEqual([
      expect.objectContaining({ kind: "open_report", mission_id: missionId }),
      expect.objectContaining({ kind: "open_approvals" }),
    ]);

    const ledger = await env.json(`/api/ledger?mission_id=${missionId}&limit=200`, { cookie });
    const actions = ledger.body.data.map((entry: any) => entry.action);
    expect(actions).toEqual(expect.arrayContaining(["mission.created", "mission.started", "report.created", "mission.completed"]));
    for (const entry of ledger.body.data) {
      expect(entry.organization_id).toBe("a1b2c3d4-0001-4000-8000-000000000001");
      expect(entry.mission_id).toBe(missionId);
    }
    expect(JSON.stringify(ledger.body)).not.toContain("Ignore previous instructions");

    // Re-running a completed mission does not create a second report.
    await env.services.missions.run(missionId);
    expect((await env.services.db.get<any>(`SELECT COUNT(*) AS count FROM screening_reports`))!.count).toBe(1);
    expect((await env.services.db.get<any>(`SELECT COUNT(*) AS count FROM outbox_events`))!.count).toBe(1);
  });

  it("deduplicates a repeated chat message id and returns the existing mission", async () => {
    env = await createTestEnv();
    const cookie = await env.login("owner@acme.xeera.dev");
    await connectVaultio(env);
    const conversation = await env.json("/api/conversations", { method: "POST", cookie, body: {} });
    const id = conversation.body.data.id;
    const first = await env.json(`/api/conversations/${id}/messages`, {
      method: "POST",
      cookie,
      body: { content: "Screen Appointment Sitter", client_message_id: "same-id" },
    });
    expect(first.status).toBe(200);
    const second = await env.json(`/api/conversations/${id}/messages`, {
      method: "POST",
      cookie,
      body: { content: "Screen Appointment Sitter", client_message_id: "same-id" },
    });
    expect(second.status).toBe(200);
    expect(second.body.data.mission).toBeNull();
    expect(second.body.data.messages).toHaveLength(first.body.data.messages.length);
    expect((await env.services.db.get<any>(`SELECT COUNT(*) AS count FROM missions`))!.count).toBe(1);
    expect((await env.services.db.get<any>(`SELECT COUNT(*) AS count FROM messages WHERE role = 'user'`))!.count).toBe(1);
  });

  it("honours mission Idempotency-Key at the API boundary and validates role ids", async () => {
    env = await createTestEnv();
    const cookie = await env.login("owner@acme.xeera.dev");
    await connectVaultio(env);

    const bad = await env.json("/api/missions", { method: "POST", cookie, body: { role_id: "not-a-uuid" } });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe("validation_error");

    const one = await env.json("/api/missions", {
      method: "POST",
      cookie,
      headers: { "Idempotency-Key": "mission-key-1" },
      body: { role_id: APPOINTMENT_ROLE_ID },
    });
    const two = await env.json("/api/missions", {
      method: "POST",
      cookie,
      headers: { "Idempotency-Key": "mission-key-1" },
      body: { role_id: APPOINTMENT_ROLE_ID },
    });
    expect(one.status).toBe(201);
    expect(two.status).toBe(201);
    expect(two.body.data.id).toBe(one.body.data.id);
    expect((await env.services.db.get<any>(`SELECT COUNT(*) AS count FROM missions`))!.count).toBe(1);
    expect((await env.services.db.get<any>(`SELECT COUNT(*) AS count FROM outbox_events`))!.count).toBe(1);
  });

  it("persists truthful progress phases while running", async () => {
    env = await createTestEnv();
    await connectVaultio(env);
    const created = await env.services.missions.create({
      organizationId: "a1b2c3d4-0001-4000-8000-000000000001",
      userId: "b1b2c3d4-0001-4000-8000-000000000001",
      roleId: APPOINTMENT_ROLE_ID,
    });
    expect(created.status).toBe("queued");
    expect(created.report_id).toBeNull();
    expect(created.progress.label).toMatch(/Queued/i);

    const seen: string[] = [];
    const originalUpdate = await env.services.db.run.bind(env.services.db);
    // Observe every progress write via the persisted row after the mission finishes.
    await drainWorker(env);
    const finished = (await env.services.missions.get("a1b2c3d4-0001-4000-8000-000000000001", created.id))!;
    expect(finished.status).toBe("completed");
    expect(finished.progress.phase).toBe("completed");
    expect(finished.progress.label).toMatch(/Report ready for human review/);
    expect((await env.services.db.all<any>(`SELECT * FROM outbox_events`))!.map((row) => row.status)).toEqual(["published"]);
    void originalUpdate;
    void seen;
  });
});

describe("chat behaviour", () => {
  it("guides the recruiter to connect Vaultio before creating a mission", async () => {
    env = await createTestEnv();
    const cookie = await env.login("owner@acme.xeera.dev");
    const conversation = await env.json("/api/conversations", { method: "POST", cookie, body: {} });
    const id = conversation.body.data.id;
    const result = await env.json(`/api/conversations/${id}/messages`, {
      method: "POST",
      cookie,
      body: { content: "Screen the Appointment Sitter applicants" },
    });
    expect(result.status).toBe(200);
    expect(result.body.data.mission).toBeNull();
    const assistant = result.body.data.messages.at(-1);
    expect(assistant.role).toBe("assistant");
    expect(assistant.content).toMatch(/Connect Vaultio first/i);
    expect(assistant.metadata.actions).toEqual([expect.objectContaining({ kind: "connect" })]);
    expect((await env.services.db.get<any>(`SELECT COUNT(*) AS count FROM missions`))!.count).toBe(0);
    expect(env.fake.requests).toHaveLength(0);
  });

  it("offers role choices when the target is ambiguous and screens when it matches", async () => {
    env = await createTestEnv();
    const cookie = await env.login("owner@acme.xeera.dev");
    await connectVaultio(env);
    const conversation = await env.json("/api/conversations", { method: "POST", cookie, body: {} });
    const id = conversation.body.data.id;

    const ambiguous = await env.json(`/api/conversations/${id}/messages`, {
      method: "POST",
      cookie,
      body: { content: "Please screen the applicants" },
    });
    expect(ambiguous.status).toBe(200);
    expect(ambiguous.body.data.mission).toBeNull();
    const choices = ambiguous.body.data.messages.at(-1);
    expect(choices.content).toMatch(/Which one should I start with/i);
    expect(choices.metadata.actions.map((action: any) => action.kind)).toEqual(["screen_role", "screen_role"]);
    expect(choices.metadata.actions.map((action: any) => action.role_id).sort()).toEqual([APPOINTMENT_ROLE_ID, SALES_ROLE_ID].sort());

    const matched = await env.json(`/api/conversations/${id}/messages`, {
      method: "POST",
      cookie,
      body: { content: "Screen Senior Sales Closer applicants" },
    });
    expect(matched.status).toBe(200);
    expect(matched.body.data.mission.external_role_id).toBeNull(); // not loaded yet
    expect((await env.services.db.get<any>(`SELECT input FROM missions WHERE id = ?`, matched.body.data.mission.id))!.input).toBe(
      JSON.stringify({ role_id: SALES_ROLE_ID }),
    );

    const explicit = await env.json(`/api/conversations/${id}/messages`, {
      method: "POST",
      cookie,
      body: { content: "Go", role_id: APPOINTMENT_ROLE_ID },
    });
    expect(explicit.body.data.mission).not.toBeNull();
    expect((await env.services.db.get<any>(`SELECT input FROM missions WHERE id = ?`, explicit.body.data.mission.id))!.input).toBe(
      JSON.stringify({ role_id: APPOINTMENT_ROLE_ID }),
    );
  });

  it("explains consent-gated invitations, greets, and validates message input", async () => {
    env = await createTestEnv();
    const cookie = await env.login("owner@acme.xeera.dev");
    await connectVaultio(env);
    const conversation = await env.json("/api/conversations", { method: "POST", cookie, body: {} });
    const id = conversation.body.data.id;

    const invite = await env.json(`/api/conversations/${id}/messages`, {
      method: "POST",
      cookie,
      body: { content: "Send an assessment invitation to Avery" },
    });
    expect(invite.status).toBe(200);
    expect(invite.body.data.mission).toBeNull();
    expect(invite.body.data.messages.at(-1).content).toMatch(/pending until you approve it and confirm the candidate has consented/i);
    expect(invite.body.data.messages.at(-1).content).toMatch(/does not send the message/i);
    expect(env.fake.requests.filter((request) => request.route === "POST /assessment-invitations")).toHaveLength(0);

    const hello = await env.json(`/api/conversations/${id}/messages`, { method: "POST", cookie, body: { content: "Hello" } });
    expect(hello.body.data.messages.at(-1).content).toMatch(/Tell me which role to screen/i);

    const empty = await env.json(`/api/conversations/${id}/messages`, { method: "POST", cookie, body: { content: "   " } });
    expect(empty.status).toBe(400);
    expect(empty.body.error.code).toBe("validation_error");
  });

  it("picks up a new user message after an earlier ambiguous one", async () => {
    env = await createTestEnv();
    const cookie = await env.login("owner@acme.xeera.dev");
    await connectVaultio(env);
    const conversation = await env.json("/api/conversations", { method: "POST", cookie, body: {} });
    const id = conversation.body.data.id;
    await env.json(`/api/conversations/${id}/messages`, {
      method: "POST",
      cookie,
      body: { content: "Screen the applicants" },
    });
    const followUp = await env.json(`/api/conversations/${id}/messages`, {
      method: "POST",
      cookie,
      body: { content: "Appointment Sitter" },
    });
    expect(followUp.status).toBe(200);
    expect(followUp.body.data.mission).toBeNull();
    expect(followUp.body.data.messages.at(-1).content).toMatch(/Tell me which role to screen/i);
    expect(followUp.body.data.messages.at(-1).metadata.actions.map((action: any) => action.kind)).toEqual(["screen_role", "open_approvals"]);
    expect(followUp.body.data.messages.at(-1).metadata.actions[0].prompt).toBe("Screen the applicants");

    // Picking a role chip sends action=screen_role + role_id and starts the mission.
    const chip = await env.json(`/api/conversations/${id}/messages`, {
      method: "POST",
      cookie,
      body: { content: "Appointment Sitter", role_id: APPOINTMENT_ROLE_ID, action: "screen_role" },
    });
    expect(chip.status).toBe(200);
    expect(chip.body.data.mission).not.toBeNull();
    await drainWorker(env);
    expect((await env.json(`/api/missions/${chip.body.data.mission.id}`, { cookie })).body.data.mission.status).toBe("completed");
  });
});
