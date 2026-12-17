import { afterEach, describe, expect, it } from "vitest";
import { claimEvents, enqueueEvent, markPublished, recoverStuckEvents } from "../src/server/worker/outbox";
import { APPOINTMENT_ROLE_ID, TEST_API_KEY } from "./helpers/fakeVaultio";
import { connectVaultio, createTestEnv, drainWorker, tickDue, type TestEnv } from "./helpers/testEnv";

let env: TestEnv | null = null;
afterEach(async () => {
  if (env) await env.cleanup();
  env = null;
});

const ORG_ID = "a1b2c3d4-0001-4000-8000-000000000001";

describe("durable mission execution", () => {
  it("resumes from a saved pagination checkpoint after a transient failure without re-reading completed pages", async () => {
    env = await createTestEnv();
    const cookie = await env.login("owner@acme.xeera.dev");
    await connectVaultio(env);
    const conversation = await env.json("/api/conversations", { method: "POST", cookie, body: {} });
    const queued = await env.json("/api/missions", {
      method: "POST",
      cookie,
      body: { role_id: APPOINTMENT_ROLE_ID, conversation_id: conversation.body.data.id },
    });
    const missionId = queued.body.data.id;

    // Page 2 (cursor off_10) is unavailable for the whole first worker
    // attempt: the initial request plus all three client retries fail.
    env.fake.failWhen("GET /roles/:id/applicants", (request) => request.query.cursor === "off_10", 503, 4);

    expect(await tickDue(env)).toBe(1);

    const mid = await env.json(`/api/missions/${missionId}`, { cookie });
    expect(mid.body.data.mission.status).toBe("queued");
    expect(mid.body.data.mission.report_id).toBeNull();
    expect(mid.body.data.report).toBeNull();
    expect(mid.body.data.mission.error).toMatchObject({ code: "injected_503", retryable: true });
    expect(mid.body.data.mission.progress.phase).toBe("retrying");
    expect(mid.body.data.mission.progress.label).toMatch(/retrying automatically/i);
    expect(mid.body.data.mission.finished_at).toBeNull();

    const checkpoint = JSON.parse((await env.services.db.get<any>(`SELECT checkpoint FROM missions WHERE id = ?`, missionId))!.checkpoint);
    expect(checkpoint.applicants).toHaveLength(10);
    expect(checkpoint.pages).toBe(1);
    expect(checkpoint.cursor).toBe("off_10");
    expect(checkpoint.applicantsComplete).toBeUndefined();
    expect(checkpoint.results).toEqual({});

    let event = await env.services.db.get<any>(`SELECT * FROM outbox_events WHERE event_type = 'mission.run'`);
    expect(event.status).toBe("pending");
    expect(event.attempts).toBe(1);
    expect(event.last_error).toMatch(/Injected failure/);

    const failedPage = await env.services.db.get<any>(
      `SELECT * FROM tool_executions WHERE idempotency_key = ?`,
      `mission:${missionId}:applicants:1`,
    );
    expect(failedPage.status).toBe("failed");
    expect(failedPage.attempt_count).toBe(1);
    expect(JSON.parse(failedPage.error)).toMatchObject({ code: "injected_503" });
    const firstPage = await env.services.db.get<any>(
      `SELECT * FROM tool_executions WHERE idempotency_key = ?`,
      `mission:${missionId}:applicants:0`,
    );
    expect(firstPage.status).toBe("succeeded");

    const ledgerAfterFailure = await env.json(`/api/ledger?mission_id=${missionId}`, { cookie });
    expect(ledgerAfterFailure.body.data.some((entry: any) => entry.action === "mission.retry_scheduled")).toBe(true);
    expect(ledgerAfterFailure.body.data.some((entry: any) => entry.action === "mission.completed")).toBe(false);

    await drainWorker(env);

    const cursors = env.fake.requests
      .filter((request) => request.route === "GET /roles/:id/applicants")
      .map((request) => request.query.cursor ?? null);
    expect(cursors).toEqual([null, "off_10", "off_10", "off_10", "off_10", "off_10", "off_20"]);
    // The role and first page were not requested again after resume.
    expect(env.fake.requests.filter((request) => request.route === "GET /roles/:id")).toHaveLength(1);

    const done = await env.json(`/api/missions/${missionId}`, { cookie });
    expect(done.body.data.mission.status).toBe("completed");
    expect(done.body.data.mission.error).toBeNull();
    expect(done.body.data.mission.report_id).toBe(done.body.data.report.id);
    expect(done.body.data.report.findings).toHaveLength(30);
    expect(done.body.data.report.summary.data_coverage).toMatchObject({
      applicants_retrieved: 30,
      applicants_reviewed: 30,
      pages_retrieved: 3,
      truncated: false,
    });
    expect(done.body.data.report.summary.label_counts).toEqual({ proven: 6, partial: 12, not_shown: 1, not_assessed: 11 });

    event = await env.services.db.get<any>(`SELECT * FROM outbox_events WHERE event_type = 'mission.run'`);
    expect(event.status).toBe("published");
    expect(event.attempts).toBe(2);
    expect(event.last_error).toBeNull();

    const executions = await env.json(`/api/missions/${missionId}/tool-executions`, { cookie });
    expect(executions.body.data).toHaveLength(64);
    expect(executions.body.data.every((execution: any) => execution.status === "succeeded" && execution.error === null)).toBe(true);
    const retriedPage = executions.body.data.find((execution: any) => execution.idempotency_key === `mission:${missionId}:applicants:1`);
    expect(retriedPage.attempt_count).toBe(2);
    expect(executions.body.data.filter((execution: any) => execution.tool_name === "vaultio.list_applicants")).toHaveLength(3);
    expect(executions.body.data.every((execution: any) => execution.idempotency_key.startsWith(`mission:${missionId}:`))).toBe(true);

    expect((await env.services.db.get<any>(`SELECT COUNT(*) AS count FROM screening_reports`))!.count).toBe(1);
    expect((await env.services.db.get<any>(`SELECT COUNT(*) AS count FROM screening_findings`))!.count).toBe(30);
    expect((await env.services.db.get<any>(`SELECT COUNT(*) AS count FROM candidate_refs`))!.count).toBe(30);
    expect((await env.services.db.get<any>(`SELECT COUNT(*) AS count FROM outbox_events`))!.count).toBe(1);
  });

  it("records retry exhaustion as failed (never completed) and can be resumed explicitly", async () => {
    env = await createTestEnv({ config: { worker: { maxAttempts: 2, baseBackoffMs: 10 } } });
    const cookie = await env.login("owner@acme.xeera.dev");
    await connectVaultio(env);
    const conversation = await env.json("/api/conversations", { method: "POST", cookie, body: {} });
    const queued = await env.json("/api/missions", {
      method: "POST",
      cookie,
      body: { role_id: APPOINTMENT_ROLE_ID, conversation_id: conversation.body.data.id },
    });
    const missionId = queued.body.data.id;

    env.fake.failWhen("GET /roles/:id", () => true, 503, 100);
    expect(await tickDue(env)).toBe(1);

    let detail = await env.json(`/api/missions/${missionId}`, { cookie });
    expect(detail.body.data.mission.status).toBe("queued");
    let event = await env.services.db.get<any>(`SELECT * FROM outbox_events WHERE event_type = 'mission.run'`);
    expect(event.status).toBe("pending");
    expect(event.attempts).toBe(1);

    expect(await tickDue(env)).toBe(1);

    detail = await env.json(`/api/missions/${missionId}`, { cookie });
    expect(detail.body.data.mission.status).toBe("failed");
    expect(detail.body.data.mission.report_id).toBeNull();
    expect(detail.body.data.report).toBeNull();
    expect(detail.body.data.mission.error).toMatchObject({ code: "retry_exhausted", retryable: true });
    expect(detail.body.data.mission.error.message).toMatch(/not complete/i);
    expect(detail.body.data.mission.error.recovery).toMatch(/Retrying is safe/i);
    expect(detail.body.data.mission.progress.phase).toBe("failed");
    expect(detail.body.data.mission.progress.label).toMatch(/Retries exhausted/i);
    expect(detail.body.data.mission.finished_at).toBeTruthy();

    event = await env.services.db.get<any>(`SELECT * FROM outbox_events WHERE event_type = 'mission.run'`);
    expect(event.status).toBe("failed");
    expect(event.attempts).toBe(2);
    expect(event.last_error).toMatch(/Injected failure/);
    expect((await env.services.db.get<any>(`SELECT COUNT(*) AS count FROM screening_reports`))!.count).toBe(0);
    expect((await env.services.db.get<any>(`SELECT COUNT(*) AS count FROM candidate_refs`))!.count).toBe(0);

    const roleExecutions = await env.services.db.all<any>(`SELECT * FROM tool_executions WHERE tool_name = 'vaultio.get_role'`);
    expect(roleExecutions).toHaveLength(1);
    expect(roleExecutions[0].status).toBe("failed");
    expect(roleExecutions[0].attempt_count).toBe(2);
    expect(roleExecutions[0].input_hash).toBeTruthy();

    const ledger = await env.json(`/api/ledger?mission_id=${missionId}`, { cookie });
    expect(ledger.body.data.some((entry: any) => entry.action === "mission.retry_exhausted" && entry.status === "failed")).toBe(true);
    expect(ledger.body.data.some((entry: any) => entry.action === "mission.completed")).toBe(false);

    // Retrying is explicit and safe: the same tool idempotency key is reused.
    env.fake.resetFailures();
    const resumed = await env.json(`/api/missions/${missionId}/resume`, { method: "POST", cookie });
    expect(resumed.status).toBe(200);
    expect(resumed.body.data).toMatchObject({ status: "queued", error: null, finished_at: null });
    await drainWorker(env);

    detail = await env.json(`/api/missions/${missionId}`, { cookie });
    expect(detail.body.data.mission.status).toBe("completed");
    expect(detail.body.data.report.findings).toHaveLength(30);
    expect((await env.services.db.get<any>(`SELECT COUNT(*) AS count FROM outbox_events`))!.count).toBe(2);
    const resumedRole = await env.services.db.get<any>(`SELECT * FROM tool_executions WHERE tool_name = 'vaultio.get_role'`);
    expect(resumedRole.status).toBe("succeeded");
    expect(resumedRole.attempt_count).toBe(3);
    expect(resumedRole.error).toBeNull();
    expect(env.fake.requests.filter((request) => request.route === "GET /roles/:id")).toHaveLength(9); // 4 + 4 failed, 1 succeeded

    const completedResume = await env.json(`/api/missions/${missionId}/resume`, { method: "POST", cookie });
    expect(completedResume.status).toBe(409);
    expect(completedResume.body.error.code).toBe("mission_not_resumable");
  });

  it("cancels queued work and never writes a report for it", async () => {
    env = await createTestEnv();
    const cookie = await env.login("owner@acme.xeera.dev");
    await connectVaultio(env);
    const queued = await env.json("/api/missions", { method: "POST", cookie, body: { role_id: APPOINTMENT_ROLE_ID } });
    const missionId = queued.body.data.id;

    const cancelled = await env.json(`/api/missions/${missionId}/cancel`, { method: "POST", cookie });
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.data.status).toBe("cancelled");
    expect(cancelled.body.data.progress.phase).toBe("cancelled");
    expect(cancelled.body.data.finished_at).toBeTruthy();

    await drainWorker(env);
    const detail = await env.json(`/api/missions/${missionId}`, { cookie });
    expect(detail.body.data.mission.status).toBe("cancelled");
    expect(detail.body.data.report).toBeNull();
    expect((await env.services.db.get<any>(`SELECT COUNT(*) AS count FROM screening_reports`))!.count).toBe(0);
    expect((await env.services.db.get<any>(`SELECT COUNT(*) AS count FROM tool_executions`))!.count).toBe(0);
    expect(env.fake.requests.filter((request) => request.route !== "GET /me")).toEqual([]);
    // The queued event is consumed but produces no work.
    const event = await env.services.db.get<any>(`SELECT * FROM outbox_events WHERE event_type = 'mission.run'`);
    expect(event.status).toBe("published");

    const again = await env.json(`/api/missions/${missionId}/cancel`, { method: "POST", cookie });
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe("mission_not_cancellable");
  });
});

describe("reauthorization and credential safety", () => {
  it("blocks chat, new missions, resumes and running work when Vaultio rejects the key", async () => {
    env = await createTestEnv();
    const cookie = await env.login("owner@acme.xeera.dev");
    await connectVaultio(env);
    const conversation = await env.json("/api/conversations", { method: "POST", cookie, body: {} });
    const conversationId = conversation.body.data.id;
    const queued = await env.json("/api/missions", {
      method: "POST",
      cookie,
      body: { role_id: APPOINTMENT_ROLE_ID, conversation_id: conversationId },
    });
    const missionId = queued.body.data.id;

    // The provider rotates/invalidates the stored key.
    env.fake.state.expectedApiKey = "vltio_live_" + "ef".repeat(24);
    const verify = await env.json("/api/integrations/vaultio/verify", { method: "POST", cookie });
    expect(verify.status).toBe(409);
    expect((await env.json("/api/integrations/vaultio", { cookie })).body.data.status).toBe("reauthorization_required");

    const requestsBefore = env.fake.requests.length;

    const chat = await env.json(`/api/conversations/${conversationId}/messages`, {
      method: "POST",
      cookie,
      body: { content: "Screen Appointment Sitter applicants" },
    });
    expect(chat.status).toBe(200);
    expect(chat.body.data.mission).toBeNull();
    const assistant = chat.body.data.messages.at(-1);
    expect(assistant.content).toMatch(/connection needs attention/i);
    expect(assistant.content).toMatch(/Reconnect with a current API key/i);
    expect(assistant.metadata.actions.map((action: any) => action.kind)).toEqual(["connect", "open_approvals"]);

    const newMission = await env.json("/api/missions", { method: "POST", cookie, body: { role_id: APPOINTMENT_ROLE_ID } });
    expect(newMission.status).toBe(409);
    expect(newMission.body.error.code).toBe("reauthorization_required");

    const resume = await env.json(`/api/missions/${missionId}/resume`, { method: "POST", cookie });
    expect(resume.status).toBe(409);
    expect(resume.body.error.code).toBe("reauthorization_required");
    expect((await env.services.db.get<any>(`SELECT COUNT(*) AS count FROM outbox_events`))!.count).toBe(1);

    // The already-queued event runs, discovers the bad connection and blocks
    // without calling Vaultio or retrying blindly.
    expect(await tickDue(env)).toBe(1);
    expect(env.fake.requests.length).toBe(requestsBefore);

    let detail = await env.json(`/api/missions/${missionId}`, { cookie });
    expect(detail.body.data.mission.status).toBe("blocked");
    expect(detail.body.data.mission.error).toMatchObject({ code: "reauthorization_required" });
    expect(detail.body.data.mission.error.recovery).toMatch(/Reconnect Vaultio in Settings/i);
    expect(detail.body.data.mission.report_id).toBeNull();
    expect(detail.body.data.report).toBeNull();
    const event = await env.services.db.get<any>(`SELECT * FROM outbox_events WHERE event_type = 'mission.run'`);
    expect(event.status).toBe("published");
    expect(event.attempts).toBe(1);

    const ledger = await env.json(`/api/ledger?mission_id=${missionId}`, { cookie });
    const failure = ledger.body.data.find((entry: any) => entry.action === "mission.failed");
    expect(failure.status).toBe("blocked");
    expect(failure.evidence.code).toBe("reauthorization_required");

    // Reconnect, then resume the blocked mission.
    env.fake.state.expectedApiKey = TEST_API_KEY;
    const verified = await env.json("/api/integrations/vaultio/verify", { method: "POST", cookie });
    expect(verified.status).toBe(200);
    expect(verified.body.data.status).toBe("active");
    const resumed = await env.json(`/api/missions/${missionId}/resume`, { method: "POST", cookie });
    expect(resumed.status).toBe(200);
    expect(resumed.body.data.status).toBe("queued");
    await drainWorker(env);
    detail = await env.json(`/api/missions/${missionId}`, { cookie });
    expect(detail.body.data.mission.status).toBe("completed");
    expect(detail.body.data.report.findings).toHaveLength(30);
  });

  it("fails closed when the encrypted credential cannot be decrypted", async () => {
    env = await createTestEnv();
    const cookie = await env.login("owner@acme.xeera.dev");
    await connectVaultio(env);
    await env.services.db.run(`UPDATE integration_secrets SET ciphertext = 'corrupted-ciphertext'`);

    let thrown: any = null;
    try {
      await env.services.integrations.clientFor(ORG_ID);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toMatchObject({ code: "reauthorization_required", status: 409 });
    const row = await env.services.db.get<any>(`SELECT status, last_error_code FROM integrations WHERE organization_id = ?`, ORG_ID);
    expect(row).toEqual({ status: "reauthorization_required", last_error_code: "credential_unreadable" });

    const roles = await env.json("/api/integrations/vaultio/roles", { cookie });
    expect(roles.status).toBe(409);
    expect(roles.body.error.code).toBe("reauthorization_required");
    expect(env.fake.requests.filter((request) => request.route !== "GET /me")).toEqual([]);

    // Reconnecting stores a fresh, usable credential.
    await connectVaultio(env);
    const restored = await env.json("/api/integrations/vaultio/roles", { cookie });
    expect(restored.status).toBe(200);
  });
});

describe("outbox primitives", () => {
  it("deduplicates enqueue, claims atomically, and recovers orphaned processing rows", async () => {
    env = await createTestEnv();
    const db = env.services.db;
    const base = { organizationId: ORG_ID, aggregateType: "mission", aggregateId: "m1", eventType: "mission.run", payload: { mission_id: "m1" }, maxAttempts: 3 };

    const first = await enqueueEvent(db, { ...base, dedupeKey: "dedupe-1" });
    const second = await enqueueEvent(db, { ...base, dedupeKey: "dedupe-1" });
    expect(second).toBe(first);
    expect((await db.get<any>(`SELECT COUNT(*) AS count FROM outbox_events`))!.count).toBe(1);

    const claimed = await claimEvents(db, 5);
    expect(claimed).toHaveLength(1);
    expect(claimed[0]).toMatchObject({ id: first, status: "processing", attempts: 1 });
    expect(await db.get<any>(`SELECT * FROM outbox_events WHERE id = ?`, first)).toMatchObject({ status: "processing", attempts: 1 });
    expect(await claimEvents(db, 5)).toEqual([]);

    await markPublished(db, first);
    expect(await db.get<any>(`SELECT * FROM outbox_events WHERE id = ?`, first)).toMatchObject({ status: "published", locked_at: null });
    expect(await claimEvents(db, 5)).toEqual([]);

    const third = await enqueueEvent(db, { ...base, aggregateId: "m2", dedupeKey: "dedupe-2" });
    const fourth = await enqueueEvent(db, { ...base, aggregateId: "m3", dedupeKey: "dedupe-3" });
    expect((await claimEvents(db, 1)).map((row) => row.id)).toEqual([third]);
    await db.run(`UPDATE outbox_events SET locked_at = ? WHERE id = ?`, new Date(Date.now() - 120_000).toISOString(), third);
    expect(await recoverStuckEvents(db, 60_000)).toBe(1);
    expect(await db.get<any>(`SELECT * FROM outbox_events WHERE id = ?`, third)).toMatchObject({ status: "pending", locked_at: null, attempts: 0 });
    // The fresh pending row was never orphaned and is not touched.
    expect(await db.get<any>(`SELECT * FROM outbox_events WHERE id = ?`, fourth)).toMatchObject({ status: "pending", attempts: 0 });

    const reclaimed = (await claimEvents(db, 5)).map((row) => row.id).sort();
    expect(reclaimed).toEqual([third, fourth].sort());
  });

  it("marks an unknown event type failed without touching missions or throwing", async () => {
    env = await createTestEnv();
    const id = await enqueueEvent(env.services.db, {
      organizationId: ORG_ID,
      aggregateType: "test",
      aggregateId: "unknown",
      eventType: "mystery.event",
      payload: {},
      dedupeKey: "mystery",
    });
    expect(await tickDue(env)).toBe(1);
    const row = await env.services.db.get<any>(`SELECT * FROM outbox_events WHERE id = ?`, id);
    expect(row.status).toBe("failed");
    expect(row.last_error).toBe("unknown_event: Unknown outbox event type: mystery.event");
    expect((await env.services.db.get<any>(`SELECT COUNT(*) AS count FROM missions`))!.count).toBe(0);
  });
});
