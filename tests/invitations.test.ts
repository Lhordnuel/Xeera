import { afterEach, describe, expect, it } from "vitest";
import { APPOINTMENT_ROLE_ID, candidateId } from "./helpers/fakeVaultio";
import { connectVaultio, createTestEnv, drainWorker, type TestEnv } from "./helpers/testEnv";

let env: TestEnv | null = null;
afterEach(async () => {
  if (env) await env.cleanup();
  env = null;
});

const AVERY = candidateId(0); // already has a completed assessment attempt in the fake fixtures
const BLAKE = candidateId(1); // no assessment attempt yet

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

async function approveAndSendInvite(env: TestEnv, cookie: string, missionId: string, candidate: string) {
  const created = await env.json(`/api/missions/${missionId}/approvals`, {
    method: "POST",
    cookie,
    body: { candidate_id: candidate },
  });
  expect(created.status).toBe(201);
  const approvalId = created.body.data.id;
  const approved = await env.json(`/api/approvals/${approvalId}/approve`, {
    method: "POST",
    cookie,
    body: { consent_confirmed: true, consent_basis: "Candidate confirmed by phone" },
  });
  expect(approved.status).toBe(200);
  await drainWorker(env);
  return approvalId;
}

async function postChat(env: TestEnv, cookie: string, conversationId: string, content: string, action?: string) {
  const response = await env.json(`/api/conversations/${conversationId}/messages`, {
    method: "POST",
    cookie,
    body: { content, ...(action ? { action } : {}) },
  });
  expect(response.status).toBe(200);
  return response.body.data.messages.at(-1);
}

async function followUpApprovals(env: TestEnv) {
  return env.services.db.all<any>(`SELECT * FROM approvals WHERE action_type = 'assessment_follow_up' ORDER BY created_at`);
}

describe("assessment invitations by email + follow-ups", () => {
  it("emails the invite, then prepares and sends follow-ups only to candidates who haven't started", async () => {
    env = await createTestEnv();
    const { cookie, conversationId, missionId } = await completedScreen(env);

    // Invite both Avery (already completed an assessment in the fixtures) and Blake (not started).
    await approveAndSendInvite(env, cookie, missionId, AVERY);
    await approveAndSendInvite(env, cookie, missionId, BLAKE);
    expect(env.fake.state.sentInvitationEmails).toHaveLength(2);
    const deliveries = await env.services.db.all<any>(`SELECT * FROM invitation_deliveries ORDER BY candidate_id`);
    expect(deliveries).toHaveLength(2);
    expect(deliveries.every((row) => row.delivery_status === "sent" && row.follow_up_count === 0)).toBe(true);

    // Ask Xeera to follow up: she checks Vaultio for assessment attempts and drafts one approval.
    const prepared = await postChat(env, cookie, conversationId, "Follow up with candidates who haven't taken the assessment", "follow_up_pending");
    expect(prepared.role).toBe("assistant");
    expect(prepared.content).toMatch(/hasn't completed the \*\*Appointment Sitter\*\* assessment/i);
    expect(prepared.content).toContain("Blake Rivera");
    expect(prepared.content).not.toContain("Avery Stone");
    expect(prepared.metadata.actions).toEqual([expect.objectContaining({ kind: "open_approvals" })]);

    const pending = await followUpApprovals(env);
    expect(pending).toHaveLength(1);
    expect(pending[0].status).toBe("pending");
    const payload = JSON.parse(pending[0].action_payload);
    expect(payload.kind).toBe("assessment_follow_up");
    expect(payload.role_id).toBe(APPOINTMENT_ROLE_ID);
    expect(payload.role_title).toBe("Appointment Sitter");
    expect(payload.candidates).toHaveLength(1);
    expect(payload.candidates[0]).toMatchObject({ candidate_id: BLAKE, candidate_name: "Blake Rivera" });

    // Asking again while the approval is pending reuses it instead of creating duplicates.
    const repeated = await postChat(env, cookie, conversationId, "follow up with pending candidates", "follow_up_pending");
    expect(repeated.content).toContain("Blake Rivera");
    expect(await followUpApprovals(env)).toHaveLength(1);

    // Nothing has been sent yet.
    expect(env.fake.state.sentFollowUps).toHaveLength(0);

    // Human approval (no new consent needed; the original invitation recorded it).
    const approved = await env.json(`/api/approvals/${pending[0].id}/approve`, { method: "POST", cookie, body: {} });
    expect(approved.status).toBe(200);
    expect(approved.body.data).toMatchObject({ status: "approved", execution_status: "queued" });
    expect(approved.body.data.consent.basis).toBe("Original invitation consent on file");
    await drainWorker(env);

    const executed = (await env.json("/api/approvals", { cookie })).body.data.find((item: any) => item.id === pending[0].id);
    expect(executed).toMatchObject({ status: "executed", execution_status: "succeeded" });
    expect(executed.result).toMatchObject({ sent_count: 1, skipped_count: 0, failed_count: 0 });
    expect(executed.result.follow_ups.sent).toHaveLength(1);
    expect(executed.result.follow_ups.sent[0]).toMatchObject({
      candidate_id: BLAKE,
      candidate_name: "Blake Rivera",
      recipient_masked: expect.stringMatching(/^1\*+@example\.xeera\.dev$/),
    });

    expect(env.fake.state.sentFollowUps).toHaveLength(1);
    expect(env.fake.state.sentFollowUps[0]).toMatchObject({ candidateId: BLAKE, roleId: APPOINTMENT_ROLE_ID });
    expect(env.fake.state.sentFollowUps[0].idempotencyKey).toBe(`xeera-approval-${pending[0].id}:followup:${BLAKE}`);

    const blakeDelivery = await env.services.db.get<any>(`SELECT * FROM invitation_deliveries WHERE candidate_id = ?`, BLAKE);
    expect(blakeDelivery.follow_up_count).toBe(1);
    expect(blakeDelivery.last_follow_up_at).toBeTruthy();
    const averyDelivery = await env.services.db.get<any>(`SELECT * FROM invitation_deliveries WHERE candidate_id = ?`, AVERY);
    expect(averyDelivery.follow_up_count).toBe(0);

    const conversation = await env.json(`/api/conversations/${conversationId}`, { cookie });
    const sentMessage = conversation.body.data.messages.at(-1);
    expect(sentMessage.content).toMatch(/Follow-up sent to \*\*1\*\* candidate for \*\*Appointment Sitter\*\*/);
    expect(sentMessage.content).toContain("Blake Rivera");
    expect(sentMessage.content).toMatch(/1\*+@example\.xeera\.dev/);
    expect(sentMessage.metadata.approval_id).toBe(pending[0].id);

    const ledger = await env.json(`/api/ledger?mission_id=${missionId}`, { cookie });
    const followUpEntry = ledger.body.data.find((entry: any) => entry.action === "invitation.follow_ups_sent");
    expect(followUpEntry).toMatchObject({ target_type: "approval", target_id: pending[0].id, status: "succeeded" });
    expect(followUpEntry.evidence).toMatchObject({ role_id: APPOINTMENT_ROLE_ID });
    expect(followUpEntry.evidence.sent).toHaveLength(1);

    // Status question summarises everyone honestly.
    const status = await postChat(env, cookie, conversationId, "Who hasn't taken the assessment yet?", "follow_up_status");
    expect(status.content).toContain("Avery Stone");
    expect(status.content).toContain("completed");
    expect(status.content).toContain("Blake Rivera");
    expect(status.content).toContain("not started");
    expect(status.content).toMatch(/1 follow-up sent/);
    expect(status.content).toMatch(/followed up recently or reached the follow-up limit/);

    // Blake was just reminded, so a second immediate follow-up is not due.
    const tooSoon = await postChat(env, cookie, conversationId, "Follow up with candidates who haven't taken the assessment", "follow_up_pending");
    expect(tooSoon.content).toMatch(/nobody is due a reminder right now/i);
    expect(tooSoon.content).toMatch(/followed up recently/i);
    expect(await followUpApprovals(env)).toHaveLength(1);
  });

  it("enforces the follow-up cooldown and per-candidate cap, then allows another follow-up after the cooldown", async () => {
    const target = await createTestEnv({ config: { invitations: { followUpMaxPerCandidate: 2, followUpCooldownHours: 1 } } });
    env = target;
    const { cookie, conversationId, missionId } = await completedScreen(target);
    await approveAndSendInvite(target, cookie, missionId, BLAKE);

    async function requestAndSend() {
      const message = await postChat(target, cookie, conversationId, "Follow up with candidates who haven't taken the assessment", "follow_up_pending");
      const rows = await followUpApprovals(target);
      const latest = rows.at(-1);
      if (latest.status === "pending") {
        const approved = await target.json(`/api/approvals/${latest.id}/approve`, { method: "POST", cookie, body: {} });
        expect(approved.status).toBe(200);
        await drainWorker(target);
      }
      return message;
    }

    await requestAndSend();
    expect(target.fake.state.sentFollowUps).toHaveLength(1);
    expect((await target.services.db.get<any>(`SELECT follow_up_count FROM invitation_deliveries WHERE candidate_id = ?`, BLAKE)).follow_up_count).toBe(1);

    // Immediately again: cooldown blocks a new approval.
    const blocked = await postChat(target, cookie, conversationId, "follow up with pending candidates", "follow_up_pending");
    expect(blocked.content).toMatch(/nobody is due a reminder right now/i);
    expect(blocked.content).toMatch(/followed up recently/i);
    expect(await followUpApprovals(target)).toHaveLength(1);

    // After the cooldown the second (and final) follow-up is allowed.
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    await target.services.db.run(`UPDATE invitation_deliveries SET last_follow_up_at = ? WHERE candidate_id = ?`, twoHoursAgo, BLAKE);
    await requestAndSend();
    expect(target.fake.state.sentFollowUps).toHaveLength(2);
    expect((await target.services.db.get<any>(`SELECT follow_up_count FROM invitation_deliveries WHERE candidate_id = ?`, BLAKE)).follow_up_count).toBe(2);
    expect(await followUpApprovals(target)).toHaveLength(2);

    // Cap reached: no third follow-up even after the cooldown.
    await target.services.db.run(`UPDATE invitation_deliveries SET last_follow_up_at = ? WHERE candidate_id = ?`, twoHoursAgo, BLAKE);
    const capped = await postChat(target, cookie, conversationId, "follow up with pending candidates", "follow_up_pending");
    expect(capped.content).toMatch(/nobody is due a reminder right now/i);
    expect(capped.content).toMatch(/follow-up limit reached/i);
    expect(await followUpApprovals(target)).toHaveLength(2);
    expect(target.fake.state.sentFollowUps).toHaveLength(2);
  });

  it("keeps the verified link and lets the recruiter retry when Vaultio rejects the invitation email", async () => {
    env = await createTestEnv();
    const { cookie, conversationId, missionId } = await completedScreen(env);
    const created = await env.json(`/api/missions/${missionId}/approvals`, { method: "POST", cookie, body: { candidate_id: AVERY } });
    const approvalId = created.body.data.id;
    await env.json(`/api/approvals/${approvalId}/approve`, {
      method: "POST",
      cookie,
      body: { consent_confirmed: true, consent_basis: "Candidate agreed by email" },
    });

    env.fake.failNext("POST /assessment-invitations/:id/send", 409, 1);
    await drainWorker(env);

    let row = await env.services.db.get<any>(`SELECT * FROM approvals WHERE id = ?`, approvalId);
    expect(row.status).toBe("approved");
    expect(row.execution_status).toBe("failed");
    const failedResult = JSON.parse(row.result);
    expect(failedResult).toMatchObject({ verified: true, email_sent: false, delivery: "email_failed" });
    expect(failedResult.invite_url).toMatch(/^https:\/\/vaultio\.tech\/apply\//);
    expect(JSON.parse(row.last_error)).toMatchObject({ code: "injected_409" });
    expect((await env.services.db.get<any>(`SELECT COUNT(*) AS count FROM invitation_deliveries`))!.count).toBe(0);
    expect(env.fake.state.sentInvitationEmails).toHaveLength(0);

    const conversation = await env.json(`/api/conversations/${conversationId}`, { cookie });
    const failureMessage = conversation.body.data.messages.find((message: any) => message.metadata.approval_id === approvalId && /couldn't email it/i.test(message.content));
    expect(failureMessage).toBeTruthy();
    const ledger = await env.json(`/api/ledger?mission_id=${missionId}`, { cookie });
    expect(ledger.body.data.some((entry: any) => entry.action === "invitation.email_failed" && entry.status === "failed")).toBe(true);

    // Retry: invitation creation replays idempotently, then the email is sent.
    const retry = await env.json(`/api/approvals/${approvalId}/retry`, { method: "POST", cookie, body: {} });
    expect(retry.status).toBe(200);
    expect(retry.body.data).toMatchObject({ status: "approved", execution_status: "queued" });
    await drainWorker(env);

    row = await env.services.db.get<any>(`SELECT * FROM approvals WHERE id = ?`, approvalId);
    expect(row.status).toBe("executed");
    expect(row.execution_status).toBe("succeeded");
    const result = JSON.parse(row.result);
    expect(result).toMatchObject({ verified: true, email_sent: true, delivery: "email_sent" });
    expect(env.fake.state.sentInvitationEmails).toHaveLength(1);
    expect(env.fake.state.invitationsById.size).toBe(1);
    const sendRequests = env.fake.requests.filter((request) => request.route === "POST /assessment-invitations/:id/send");
    expect(sendRequests).toHaveLength(2);
    expect(sendRequests.map((request) => request.headers["idempotency-key"])).toEqual([
      `xeera-approval-${approvalId}:email:${AVERY}`,
      `xeera-approval-${approvalId}:email:${AVERY}`,
    ]);
    const delivery = await env.services.db.get<any>(`SELECT * FROM invitation_deliveries WHERE candidate_id = ?`, AVERY);
    expect(delivery).toMatchObject({ approval_id: approvalId, delivery_status: "sent", follow_up_count: 0 });
    const finalConversation = await env.json(`/api/conversations/${conversationId}`, { cookie });
    expect(finalConversation.body.data.messages.some((message: any) => message.metadata.approval_id === approvalId && /Invitation sent - Vaultio emailed/i.test(message.content))).toBe(true);
  });

  it("lets a recruiter invite a named candidate from chat and explains when no invitations exist yet", async () => {
    env = await createTestEnv();
    const { cookie, conversationId, missionId } = await completedScreen(env);

    const noneYet = await postChat(env, cookie, conversationId, "Follow up with candidates who haven't taken the assessment", "follow_up_pending");
    expect(noneYet.content).toMatch(/haven't emailed any assessment invitations for \*\*Appointment Sitter\*\*/i);
    expect(noneYet.metadata.actions).toEqual([expect.objectContaining({ kind: "open_report" })]);

    const invited = await postChat(env, cookie, conversationId, "Invite Blake");
    expect(invited.content).toMatch(/prepared an assessment invitation for \*\*Blake Rivera\*\*/i);
    expect(invited.content).toMatch(/Vaultio will create the invitation link and email it/i);
    const approvals = await env.json(`/api/missions/${missionId}`, { cookie });
    const pending = approvals.body.data.approvals.filter((item: any) => item.action_type === "assessment_invitation" && item.status === "pending");
    expect(pending).toHaveLength(1);
    expect(pending[0].action_payload).toMatchObject({ candidate_id: BLAKE, candidate_name: "Blake Rivera" });
    // Still no side effect until the recruiter approves and confirms consent.
    expect(env.fake.state.sentInvitationEmails).toHaveLength(0);
    expect(env.fake.requests.filter((request) => request.route === "POST /assessment-invitations")).toHaveLength(0);

    const unknown = await postChat(env, cookie, conversationId, "Invite Nobody");
    expect(unknown.content).toMatch(/Open the report and choose \*\*Prepare invitation\*\*/i);
    expect(unknown.metadata.actions).toEqual([expect.objectContaining({ kind: "open_report" }), expect.objectContaining({ kind: "open_approvals" })]);
  });
});
