import { afterEach, describe, expect, it } from "vitest";
import { CONSENT_TEXT } from "../src/server/approvals/service";
import { APPOINTMENT_ROLE_ID, candidateId, TEST_API_KEY } from "./helpers/fakeVaultio";
import { connectVaultio, createTestEnv, drainWorker, tickDue, type TestEnv } from "./helpers/testEnv";

let env: TestEnv | null = null;
afterEach(async () => {
  if (env) await env.cleanup();
  env = null;
});

const ORG_ID = "a1b2c3d4-0001-4000-8000-000000000001";
const ACME_OWNER_ID = "b1b2c3d4-0001-4000-8000-000000000001";
const AVERY = candidateId(0);
const BLAKE = candidateId(1);

async function completedScreen(env: TestEnv) {
  const cookie = await env.login("owner@acme.xeera.dev");
  await connectVaultio(env);
  const conversation = await env.json("/api/conversations", { method: "POST", cookie, body: {} });
  const conversationId = conversation.body.data.id;
  const message = await env.json(`/api/conversations/${conversationId}/messages`, {
    method: "POST",
    cookie,
    body: { content: "Screen Appointment Sitter applicants" },
  });
  const missionId = message.body.data.mission.id;
  await drainWorker(env);
  const detail = await env.json(`/api/missions/${missionId}`, { cookie });
  expect(detail.body.data.mission.status).toBe("completed");
  return { cookie, conversationId, missionId };
}

async function prepareApproval(env: TestEnv, cookie: string, missionId: string, candidate = AVERY, extra: Record<string, unknown> = {}) {
  return env.json(`/api/missions/${missionId}/approvals`, {
    method: "POST",
    cookie,
    body: { candidate_id: candidate, ...extra },
  });
}

describe("preparing an assessment invitation", () => {
  it("requires a completed report, a candidate from that report, and the invite scope", async () => {
    env = await createTestEnv();
    const cookie = await env.login("owner@acme.xeera.dev");
    await connectVaultio(env);
    const conversation = await env.json("/api/conversations", { method: "POST", cookie, body: {} });
    const queued = await env.json("/api/missions", { method: "POST", cookie, body: { role_id: APPOINTMENT_ROLE_ID, conversation_id: conversation.body.data.id } });
    const missionId = queued.body.data.id;

    const beforeReport = await prepareApproval(env, cookie, missionId);
    expect(beforeReport.status).toBe(409);
    expect(beforeReport.body.error.code).toBe("report_not_ready");
    expect((await env.services.db.get<any>(`SELECT COUNT(*) AS count FROM approvals`))!.count).toBe(0);

    await drainWorker(env);
    const badCandidate = await prepareApproval(env, cookie, missionId, "not-a-uuid");
    expect(badCandidate.status).toBe(400);
    expect(badCandidate.body.error.code).toBe("validation_error");

    const missingCandidate = await prepareApproval(env, cookie, missionId, "10000000-0000-4000-8000-000000000099");
    expect(missingCandidate.status).toBe(404);
    expect(missingCandidate.body.error.code).toBe("candidate_not_in_report");

    const unknownMission = await prepareApproval(env, cookie, "30000000-0000-4000-8000-000000000000");
    expect(unknownMission.status).toBe(404);

    const tooLongMessage = await prepareApproval(env, cookie, missionId, AVERY, { custom_message: "x".repeat(2001) });
    expect(tooLongMessage.status).toBe(400);
    expect(tooLongMessage.body.error.code).toBe("validation_error");

    const badDeadline = await prepareApproval(env, cookie, missionId, AVERY, { deadline_at: "next Tuesday" });
    expect(badDeadline.status).toBe(400);
    expect(badDeadline.body.error.code).toBe("validation_error");

    // A key without assessment:invite cannot even prepare the action.
    env.fake.state.scopes = ["roles:read", "applicants:read", "candidates:read", "evidence:read"];
    await connectVaultio(env);
    const noInviteScope = await prepareApproval(env, cookie, missionId, AVERY);
    expect(noInviteScope.status).toBe(409);
    expect(noInviteScope.body.error.code).toBe("missing_scope");
    expect(noInviteScope.body.error.message).toMatch(/assessment:invite/);
    expect((await env.services.db.get<any>(`SELECT COUNT(*) AS count FROM approvals`))!.count).toBe(0);
  });

  it("creates one pending, consent-gated approval per candidate and announces it in chat", async () => {
    env = await createTestEnv();
    const { cookie, conversationId, missionId } = await completedScreen(env);

    const created = await prepareApproval(env, cookie, missionId, AVERY, {
      custom_message: "  Please complete this short assessment.  ",
      deadline_at: "2026-12-31T23:59:59+00:00",
    });
    expect(created.status).toBe(201);
    const approval = created.body.data;
    expect(approval).toMatchObject({
      mission_id: missionId,
      organization_id: ORG_ID,
      action_type: "assessment_invitation",
      status: "pending",
      execution_status: "not_started",
      execution_error: null,
      decided_by: null,
      decided_at: null,
      consent: null,
      result: null,
    });
    expect(approval.action_payload).toMatchObject({
      role_id: APPOINTMENT_ROLE_ID,
      role_title: "Appointment Sitter",
      candidate_id: AVERY,
      candidate_name: "Avery Stone",
      custom_message: "Please complete this short assessment.",
      deadline_at: "2026-12-31T23:59:59.000Z",
      consent_required: true,
      consent_text: CONSENT_TEXT,
    });
    expect(approval.action_payload.delivery_note).toMatch(/emails it to the candidate/i);
    expect(approval.action_payload.consent_text).toMatch(/candidate has been informed/i);
    expect(approval.action_payload.consent_text).toMatch(/by email/i);

    const row = await env.services.db.get<any>(`SELECT * FROM approvals WHERE id = ?`, approval.id);
    expect(row.idempotency_key).toBe(`xeera-approval-${approval.id}`);
    expect(row.decided_by).toBeNull();
    expect(row.consent).toBeNull();

    // Repeating the request returns the same pending approval.
    const repeat = await prepareApproval(env, cookie, missionId, AVERY);
    expect(repeat.status).toBe(201);
    expect(repeat.body.data.id).toBe(approval.id);
    expect((await env.services.db.get<any>(`SELECT COUNT(*) AS count FROM approvals`))!.count).toBe(1);

    const second = await prepareApproval(env, cookie, missionId, BLAKE);
    expect(second.status).toBe(201);
    expect(second.body.data.id).not.toBe(approval.id);
    expect((await env.services.db.get<any>(`SELECT COUNT(*) AS count FROM approvals`))!.count).toBe(2);

    const pending = await env.json("/api/approvals?status=pending", { cookie });
    expect(pending.body.data.map((item: any) => item.id).sort()).toEqual([approval.id, second.body.data.id].sort());

    const missionDetail = await env.json(`/api/missions/${missionId}`, { cookie });
    expect(missionDetail.body.data.approvals).toHaveLength(2);

    const conversation = await env.json(`/api/conversations/${conversationId}`, { cookie });
    const announcement = conversation.body.data.messages.find(
      (message: any) => message.role === "assistant" && /prepared an assessment invitation for \*\*Avery Stone\*\*/i.test(message.content),
    );
    expect(announcement).toBeTruthy();
    expect(announcement.content).toMatch(/Once you approve it and confirm the candidate has consented, Vaultio will create the invitation link and email it/i);
    expect(announcement.metadata.mission_id).toBe(missionId);
    expect(announcement.metadata.actions).toEqual([expect.objectContaining({ kind: "open_approvals" })]);

    // No side effect has happened yet.
    expect(env.fake.requests.filter((request) => request.route === "POST /assessment-invitations")).toHaveLength(0);
    const ledger = await env.json(`/api/ledger?mission_id=${missionId}`, { cookie });
    expect(ledger.body.data.filter((entry: any) => entry.action === "approval.requested")).toHaveLength(2);
    expect((await env.services.db.get<any>(`SELECT COUNT(*) AS count FROM outbox_events`))!.count).toBe(1); // only the mission event so far
  });
});

describe("human approval and candidate consent gate", () => {
  it("refuses approval without explicit confirmed consent and a non-empty basis", async () => {
    env = await createTestEnv();
    const { cookie, missionId } = await completedScreen(env);
    const approval = (await prepareApproval(env, cookie, missionId)).body.data;

    for (const body of [
      {},
      { consent_confirmed: false, consent_basis: "Candidate said yes" },
      { consent_confirmed: "true", consent_basis: "Candidate said yes" },
      { consent_confirmed: true },
      { consent_confirmed: true, consent_basis: "   " },
      { consent_confirmed: true, consent_basis: "no" },
    ]) {
      const response = await env.json(`/api/approvals/${approval.id}/approve`, { method: "POST", cookie, body });
      expect([400, 422]).toContain(response.status);
      expect(["consent_required", "validation_error"]).toContain(response.body.error.code);
    }
    const missingConsent = await env.json(`/api/approvals/${approval.id}/approve`, { method: "POST", cookie, body: {} });
    expect(missingConsent.status).toBe(422);
    expect(missingConsent.body.error.code).toBe("consent_required");

    const after = await env.json(`/api/approvals/${approval.id}`, { cookie }).catch(() => null);
    // There is no single-approval GET; check through the list.
    void after;
    const listed = await env.json("/api/approvals", { cookie });
    expect(listed.body.data[0]).toMatchObject({ id: approval.id, status: "pending", execution_status: "not_started", consent: null });
    expect((await env.services.db.get<any>(`SELECT COUNT(*) AS count FROM outbox_events WHERE event_type = 'approval.execute'`))!.count).toBe(0);
    expect(env.fake.requests.filter((request) => request.route === "POST /assessment-invitations")).toHaveLength(0);
  });

  it("rejects an approval without executing it and refuses later decisions", async () => {
    env = await createTestEnv();
    const { cookie, missionId } = await completedScreen(env);
    const approval = (await prepareApproval(env, cookie, missionId)).body.data;

    const rejected = await env.json(`/api/approvals/${approval.id}/reject`, {
      method: "POST",
      cookie,
      body: { reason: "Candidate asked to wait until January" },
    });
    expect(rejected.status).toBe(200);
    expect(rejected.body.data).toMatchObject({ status: "rejected", execution_status: "not_started", result: null });
    expect(rejected.body.data.last_error).toMatchObject({ code: "rejected_by_recruiter" });
    expect(rejected.body.data.decided_by).toBe(ACME_OWNER_ID);
    expect(rejected.body.data.decided_at).toBeTruthy();
    expect(rejected.body.data.consent).toBeNull();

    const approveAfterReject = await env.json(`/api/approvals/${approval.id}/approve`, {
      method: "POST",
      cookie,
      body: { consent_confirmed: true, consent_basis: "Candidate consented by phone" },
    });
    expect(approveAfterReject.status).toBe(409);
    expect(approveAfterReject.body.error.code).toBe("approval_not_pending");

    const rejectAgain = await env.json(`/api/approvals/${approval.id}/reject`, { method: "POST", cookie, body: {} });
    expect(rejectAgain.status).toBe(409);
    expect(rejectAgain.body.error.code).toBe("approval_not_pending");

    await drainWorker(env);
    expect(env.fake.requests.filter((request) => request.route === "POST /assessment-invitations")).toHaveLength(0);
    expect((await env.services.db.get<any>(`SELECT COUNT(*) AS count FROM outbox_events WHERE event_type = 'approval.execute'`))!.count).toBe(0);
    const ledger = await env.json(`/api/ledger?mission_id=${missionId}`, { cookie });
    expect(ledger.body.data.some((entry: any) => entry.action === "approval.rejected" && entry.status === "rejected")).toBe(true);
  });

  it("executes only after approval: creates with an Idempotency-Key, verifies by GET, then marks executed", async () => {
    env = await createTestEnv();
    const { cookie, conversationId, missionId } = await completedScreen(env);
    const approval = (await prepareApproval(env, cookie, missionId, AVERY, {
      custom_message: "Please complete the assessment.",
      deadline_at: "2026-12-31T23:59:59Z",
    })).body.data;

    const approved = await env.json(`/api/approvals/${approval.id}/approve`, {
      method: "POST",
      cookie,
      body: { consent_confirmed: true, consent_basis: "  Candidate confirmed by phone on 16 Dec; note saved.  " },
    });
    expect(approved.status).toBe(200);
    expect(approved.body.data).toMatchObject({
      status: "approved",
      execution_status: "queued",
      result: null,
      decided_by: ACME_OWNER_ID,
    });
    expect(approved.body.data.consent).toMatchObject({
      confirmed: true,
      basis: "Candidate confirmed by phone on 16 Dec; note saved.",
      confirmed_by: ACME_OWNER_ID,
    });
    expect(approved.body.data.consent.confirmed_at).toBeTruthy();
    expect(approved.body.data.consent.text).toBe(CONSENT_TEXT);

    // Persisted before dispatch: the action is queued, not claimed done.
    const queuedRow = await env.services.db.get<any>(`SELECT * FROM approvals WHERE id = ?`, approval.id);
    expect(queuedRow.status).toBe("approved");
    expect(queuedRow.execution_status).toBe("queued");
    expect(queuedRow.result).toBeNull();
    expect(env.fake.requests.filter((request) => request.route === "POST /assessment-invitations")).toHaveLength(0);

    const doubleApprove = await env.json(`/api/approvals/${approval.id}/approve`, {
      method: "POST",
      cookie,
      body: { consent_confirmed: true, consent_basis: "Second attempt" },
    });
    expect(doubleApprove.status).toBe(409);
    const doubleReject = await env.json(`/api/approvals/${approval.id}/reject`, { method: "POST", cookie, body: {} });
    expect(doubleReject.status).toBe(409);

    await drainWorker(env);

    const executionRequests = env.fake.requests.filter(
      (request) =>
        request.route === "POST /assessment-invitations" ||
        request.route === "GET /assessment-invitations/:id" ||
        request.route === "POST /assessment-invitations/:id/send",
    );
    expect(executionRequests.map((request) => request.route)).toEqual([
      "POST /assessment-invitations",
      "GET /assessment-invitations/:id",
      "POST /assessment-invitations/:id/send",
    ]);
    const send = executionRequests[2];
    expect(send.path).toBe(`/assessment-invitations/${env.fake.state.invitationsById.values().next().value!.id}/send`);
    expect(send.headers["idempotency-key"]).toBe(`xeera-approval-${approval.id}:email:${AVERY}`);
    expect(send.body).toEqual({
      candidate_id: AVERY,
      consent: { confirmed: true, basis: "Candidate confirmed by phone on 16 Dec; note saved." },
      custom_message: "Please complete the assessment.",
    });
    expect(env.fake.state.sentInvitationEmails).toHaveLength(1);
    expect(env.fake.state.sentInvitationEmails[0]).toMatchObject({
      invitationId: env.fake.state.invitationsById.values().next().value!.id,
      candidateId: AVERY,
    });
    const post = executionRequests[0];
    expect(post.headers["idempotency-key"]).toBe(`xeera-approval-${approval.id}`);
    expect(post.headers.authorization).toBe(`Bearer ${TEST_API_KEY}`);
    expect(post.headers["content-type"]).toBe("application/json");
    expect(post.body).toEqual({
      role_id: APPOINTMENT_ROLE_ID,
      candidate_id: AVERY,
      custom_message: "Please complete the assessment.",
      deadline_at: "2026-12-31T23:59:59.000Z",
      consent: { confirmed: true, basis: "Candidate confirmed by phone on 16 Dec; note saved." },
    });

    expect(env.fake.state.invitationsById.size).toBe(1);
    // The consent attestation is forwarded and recorded by Vaultio.
    const recorded = env.fake.state.invitationsById.values().next().value!;
    expect(recorded.consent_recorded).toMatchObject({ confirmed: true, basis: "Candidate confirmed by phone on 16 Dec; note saved." });
    expect(executionRequests[1].path).toBe(`/assessment-invitations/${recorded.id}`);

    const listed = await env.json("/api/approvals", { cookie });
    const executed = listed.body.data.find((item: any) => item.id === approval.id);
    expect(executed.status).toBe("executed");
    expect(executed.execution_status).toBe("succeeded");
    expect(executed.last_error).toBeNull();
    expect(executed.result).toMatchObject({
      invitation_id: recorded.id,
      invite_url: recorded.invite_url,
      role_id: APPOINTMENT_ROLE_ID,
      role_title: "Appointment Sitter",
      verified: true,
      delivery: "email_sent",
      email_sent: true,
      recipient_masked: expect.stringMatching(/^1\*+@example\.xeera\.dev$/),
    });
    expect(executed.result.verified_at).toBeTruthy();
    expect(executed.result.email_sent_at).toBeTruthy();
    expect(executed.result.delivery_note).toMatch(/emailed the invitation/i);

    const deliveryRow = await env.services.db.get<any>(`SELECT * FROM invitation_deliveries WHERE approval_id = ?`, approval.id);
    expect(deliveryRow).toMatchObject({
      organization_id: ORG_ID,
      mission_id: missionId,
      role_id: APPOINTMENT_ROLE_ID,
      candidate_id: AVERY,
      invitation_id: recorded.id,
      delivery_status: "sent",
      follow_up_count: 0,
    });
    expect(deliveryRow.recipient_masked).toBe(executed.result.recipient_masked);

    const onlyApproval = await env.json("/api/missions/" + missionId, { cookie });
    expect(onlyApproval.body.data.approvals[0]).toMatchObject({ id: approval.id, status: "executed", execution_status: "succeeded" });

    const conversation = await env.json(`/api/conversations/${conversationId}`, { cookie });
    const completion = conversation.body.data.messages.find((message: any) => message.metadata.approval_id === approval.id && message.role === "assistant");
    expect(completion).toBeTruthy();
    expect(completion.content).toContain(recorded.invite_url);
    expect(completion.content).toMatch(/Invitation sent - Vaultio emailed \*\*Avery Stone\*\*/i);
    expect(completion.content).toMatch(/verified the link is active/i);
    expect(completion.content).toMatch(/follow up with pending candidates/i);
    expect(completion.metadata.actions).toEqual([
      expect.objectContaining({ kind: "open_approvals" }),
      expect.objectContaining({ kind: "follow_up_pending" }),
    ]);

    // Ledger ties approval, tool calls and the verified invitation together.
    const ledger = await env.json(`/api/ledger?mission_id=${missionId}`, { cookie });
    const actions = ledger.body.data.map((entry: any) => entry.action);
    expect(actions).toEqual(
      expect.arrayContaining([
        "approval.requested",
        "approval.approved",
        "tool_call",
        "tool_result",
        "invitation.created_and_verified",
        "invitation.email_sent",
      ]),
    );
    const verifiedEntry = ledger.body.data.find((entry: any) => entry.action === "invitation.created_and_verified");
    expect(verifiedEntry).toMatchObject({
      actor_type: "integration",
      target_type: "invitation",
      target_id: recorded.id,
      status: "succeeded",
    });
    expect(verifiedEntry.evidence).toMatchObject({ approval_id: approval.id, verified: true, delivery: "email_sent" });
    const emailEntry = ledger.body.data.find((entry: any) => entry.action === "invitation.email_sent");
    expect(emailEntry).toMatchObject({ target_type: "invitation", target_id: recorded.id, status: "succeeded" });
    expect(emailEntry.evidence).toMatchObject({ approval_id: approval.id, candidate_id: AVERY });
    const approvedEntry = ledger.body.data.find((entry: any) => entry.action === "approval.approved");
    expect(approvedEntry.actor_id).toBe(ACME_OWNER_ID);
    expect(approvedEntry.evidence).toMatchObject({ consent_confirmed: true, consent_basis: "Candidate confirmed by phone on 16 Dec; note saved." });

    // Completed actions cannot be retried or executed again.
    const retry = await env.json(`/api/approvals/${approval.id}/retry`, { method: "POST", cookie });
    expect(retry.status).toBe(409);
    await env.services.approvals.execute(approval.id);
    expect(env.fake.requests.filter((request) => request.route === "POST /assessment-invitations")).toHaveLength(1);
    expect(env.fake.requests.filter((request) => request.route === "POST /assessment-invitations/:id/send")).toHaveLength(1);
    expect((await env.services.db.get<any>(`SELECT COUNT(*) AS count FROM outbox_events WHERE event_type = 'approval.execute'`))!.count).toBe(1);
    expect((await env.services.db.get<any>(`SELECT status FROM outbox_events WHERE event_type = 'approval.execute'`))!.status).toBe("published");
    void ORG_ID;
  });
});

describe("approval execution resilience", () => {
  it("retries a transient create failure with the same Idempotency-Key and never duplicates the invitation", async () => {
    env = await createTestEnv();
    const { cookie, missionId } = await completedScreen(env);
    const approval = (await prepareApproval(env, cookie, missionId)).body.data;
    await env.json(`/api/approvals/${approval.id}/approve`, {
      method: "POST",
      cookie,
      body: { consent_confirmed: true, consent_basis: "Candidate agreed by email" },
    });

    env.fake.failNext("POST /assessment-invitations", 503, 1);
    expect(await tickDue(env)).toBe(1);

    let row = await env.services.db.get<any>(`SELECT * FROM approvals WHERE id = ?`, approval.id);
    expect(row.status).toBe("approved");
    expect(row.execution_status).toBe("retrying");
    expect(row.result).toBeNull();
    expect(JSON.parse(row.last_error)).toMatchObject({ code: "injected_503" });
    let event = await env.services.db.get<any>(`SELECT * FROM outbox_events WHERE event_type = 'approval.execute'`);
    expect(event.status).toBe("pending");
    expect(event.attempts).toBe(1);
    expect(event.last_error).toMatch(/Injected failure/);
    expect(Date.parse(event.available_at)).toBeGreaterThan(Date.now() - 1000);
    expect(env.fake.state.invitationsById.size).toBe(0);

    await drainWorker(env);
    row = await env.services.db.get<any>(`SELECT * FROM approvals WHERE id = ?`, approval.id);
    event = await env.services.db.get<any>(`SELECT * FROM outbox_events WHERE event_type = 'approval.execute'`);
    expect(row.status).toBe("executed");
    expect(row.execution_status).toBe("succeeded");
    expect(event.status).toBe("published");
    expect(event.attempts).toBe(2);
    expect(env.fake.state.invitationsById.size).toBe(1);

    const posts = env.fake.requests.filter((request) => request.route === "POST /assessment-invitations");
    expect(posts).toHaveLength(2);
    expect(posts.every((request) => request.headers["idempotency-key"] === `xeera-approval-${approval.id}`)).toBe(true);
    expect(JSON.stringify(posts[0].body)).toBe(JSON.stringify(posts[1].body));
    const ledger = await env.json(`/api/ledger?mission_id=${missionId}`, { cookie });
    expect(ledger.body.data.some((entry: any) => entry.action === "invitation.execution_retrying")).toBe(true);
    expect(ledger.body.data.filter((entry: any) => entry.action === "invitation.created_and_verified")).toHaveLength(1);
  });

  it("reuses the idempotency key after a created invitation fails verification, adopting the same link", async () => {
    env = await createTestEnv();
    const { cookie, missionId } = await completedScreen(env);
    const approval = (await prepareApproval(env, cookie, missionId)).body.data;
    await env.json(`/api/approvals/${approval.id}/approve`, {
      method: "POST",
      cookie,
      body: { consent_confirmed: true, consent_basis: "Candidate agreed on a recorded call" },
    });

    // The create succeeds, but the independent verification read (and the
    // client's own retries) are unavailable for this worker attempt.
    env.fake.failNext("GET /assessment-invitations/:id", 503, 4);
    expect(await tickDue(env)).toBe(1);
    let row = await env.services.db.get<any>(`SELECT * FROM approvals WHERE id = ?`, approval.id);
    expect(row.status).toBe("approved");
    expect(row.execution_status).toBe("retrying");
    expect(row.result).toBeNull();
    // Side effect happened at Vaultio, but Xeera has NOT claimed completion.
    expect(env.fake.state.invitationsById.size).toBe(1);

    await drainWorker(env);
    row = await env.services.db.get<any>(`SELECT * FROM approvals WHERE id = ?`, approval.id);
    expect(row.status).toBe("executed");
    expect(row.execution_status).toBe("succeeded");
    const result = JSON.parse(row.result);
    const created = env.fake.state.invitationsById.values().next().value!;
    expect(result.invitation_id).toBe(created.id);
    expect(result.created).toBe(false); // Vaultio replayed the existing invitation
    expect(result.verified).toBe(true);

    const posts = env.fake.requests.filter((request) => request.route === "POST /assessment-invitations");
    expect(posts).toHaveLength(2);
    expect(posts.map((request) => request.headers["idempotency-key"])).toEqual([
      `xeera-approval-${approval.id}`,
      `xeera-approval-${approval.id}`,
    ]);
    expect(env.fake.state.invitationsById.size).toBe(1);
    const createdInvites = (await env.json("/api/approvals", { cookie })).body.data.filter((item: any) => item.id === approval.id);
    expect(createdInvites).toHaveLength(1);
    expect((await env.services.db.get<any>(`SELECT COUNT(*) AS count FROM approvals`))!.count).toBe(1);
  });

  it("marks a permanent provider failure as failed, and allows an explicit safe retry", async () => {
    env = await createTestEnv();
    const { cookie, missionId } = await completedScreen(env);
    const approval = (await prepareApproval(env, cookie, missionId)).body.data;
    await env.json(`/api/approvals/${approval.id}/approve`, {
      method: "POST",
      cookie,
      body: { consent_confirmed: true, consent_basis: "Candidate agreed by email" },
    });

    env.fake.failNext("POST /assessment-invitations", 409, 1);
    expect(await tickDue(env)).toBe(1);
    let row = await env.services.db.get<any>(`SELECT * FROM approvals WHERE id = ?`, approval.id);
    expect(row.status).toBe("approved");
    expect(row.execution_status).toBe("failed");
    expect(row.result).toBeNull();
    expect(JSON.parse(row.last_error)).toMatchObject({ code: "injected_409" });
    expect((await env.services.db.get<any>(`SELECT status FROM outbox_events WHERE event_type = 'approval.execute'`))!.status).toBe("published");
    expect(env.fake.state.invitationsById.size).toBe(0);

    const ledger = await env.json(`/api/ledger?mission_id=${missionId}`, { cookie });
    expect(ledger.body.data.some((entry: any) => entry.action === "invitation.execution_failed" && entry.status === "failed")).toBe(true);

    const retry = await env.json(`/api/approvals/${approval.id}/retry`, { method: "POST", cookie });
    expect(retry.status).toBe(200);
    expect(retry.body.data).toMatchObject({ status: "approved", execution_status: "queued", last_error: null });

    await drainWorker(env);
    row = await env.services.db.get<any>(`SELECT * FROM approvals WHERE id = ?`, approval.id);
    expect(row.status).toBe("executed");
    expect(row.execution_status).toBe("succeeded");
    expect(env.fake.state.invitationsById.size).toBe(1);
    const posts = env.fake.requests.filter((request) => request.route === "POST /assessment-invitations");
    expect(posts.map((request) => request.headers["idempotency-key"])).toEqual([
      `xeera-approval-${approval.id}`,
      `xeera-approval-${approval.id}`,
    ]);
    expect((await env.services.db.get<any>(`SELECT COUNT(*) AS count FROM outbox_events WHERE event_type = 'approval.execute'`))!.count).toBe(2);
  });

  it("blocks execution when the connection is revoked, and resumes with the same key after reconnecting", async () => {
    env = await createTestEnv();
    const { cookie, missionId } = await completedScreen(env);
    const approval = (await prepareApproval(env, cookie, missionId)).body.data;
    await env.json(`/api/approvals/${approval.id}/approve`, {
      method: "POST",
      cookie,
      body: { consent_confirmed: true, consent_basis: "Candidate agreed by email" },
    });

    const revoked = await env.json("/api/integrations/vaultio", { method: "DELETE", cookie });
    expect(revoked.status).toBe(200);
    expect(await tickDue(env)).toBe(1);

    let row = await env.services.db.get<any>(`SELECT * FROM approvals WHERE id = ?`, approval.id);
    expect(row.status).toBe("approved");
    expect(row.execution_status).toBe("blocked");
    expect(row.result).toBeNull();
    expect(JSON.parse(row.last_error)).toMatchObject({ code: "integration_revoked" });
    expect(JSON.parse(row.last_error).recovery).toMatch(/Reconnect Vaultio, then retry/i);
    expect(env.fake.requests.filter((request) => request.route === "POST /assessment-invitations")).toHaveLength(0);
    expect((await env.services.db.get<any>(`SELECT status FROM outbox_events WHERE event_type = 'approval.execute'`))!.status).toBe("published");

    const retryWhileRevoked = await env.json(`/api/approvals/${approval.id}/retry`, { method: "POST", cookie });
    expect(retryWhileRevoked.status).toBe(409);
    expect(retryWhileRevoked.body.error.code).toBe("integration_revoked");

    await connectVaultio(env);
    const retry = await env.json(`/api/approvals/${approval.id}/retry`, { method: "POST", cookie });
    expect(retry.status).toBe(200);
    expect(retry.body.data.execution_status).toBe("queued");
    await drainWorker(env);
    row = await env.services.db.get<any>(`SELECT * FROM approvals WHERE id = ?`, approval.id);
    expect(row.status).toBe("executed");
    expect(row.execution_status).toBe("succeeded");
    expect(row.result).not.toBeNull();
    expect(env.fake.state.invitationsById.size).toBe(1);
    const posts = env.fake.requests.filter((request) => request.route === "POST /assessment-invitations");
    expect(posts).toHaveLength(1);
    expect(posts[0].headers["idempotency-key"]).toBe(`xeera-approval-${approval.id}`);
  });

  it("blocks when the key loses the invite scope between approval and execution", async () => {
    env = await createTestEnv();
    const { cookie, missionId } = await completedScreen(env);
    const approval = (await prepareApproval(env, cookie, missionId)).body.data;
    await env.json(`/api/approvals/${approval.id}/approve`, {
      method: "POST",
      cookie,
      body: { consent_confirmed: true, consent_basis: "Candidate agreed by email" },
    });

    env.fake.state.scopes = ["roles:read", "applicants:read", "candidates:read", "evidence:read"];
    await connectVaultio(env); // reconnected with a key that can no longer invite
    expect(await tickDue(env)).toBe(1);

    let row = await env.services.db.get<any>(`SELECT * FROM approvals WHERE id = ?`, approval.id);
    expect(row.execution_status).toBe("blocked");
    expect(JSON.parse(row.last_error)).toMatchObject({ code: "missing_scope" });
    expect(env.fake.requests.filter((request) => request.route === "POST /assessment-invitations")).toHaveLength(0);
    expect(row.result).toBeNull();

    env.fake.state.scopes = ["roles:read", "applicants:read", "candidates:read", "evidence:read", "assessment:invite"];
    await connectVaultio(env);
    await env.json(`/api/approvals/${approval.id}/retry`, { method: "POST", cookie });
    await drainWorker(env);
    row = await env.services.db.get<any>(`SELECT * FROM approvals WHERE id = ?`, approval.id);
    expect(row.status).toBe("executed");
    expect(row.execution_status).toBe("succeeded");
  });
});
