import { afterEach, describe, expect, it } from "vitest";
import { hashJson } from "../src/server/crypto";
import { roleCreateInputSchema, roleUpdateInputSchema } from "../src/server/agent/registry";
import { APPOINTMENT_ROLE_ID, SALES_ROLE_ID } from "./helpers/fakeVaultio";
import { connectVaultio, createTestEnv, drainWorker, tickDue, type TestEnv } from "./helpers/testEnv";

let env: TestEnv | null = null;
afterEach(async () => {
  if (env) await env.cleanup();
  env = null;
});

const ROLE_SCOPES = ["roles:read", "applicants:read", "candidates:read", "evidence:read", "assessment:invite", "roles:write"];
const NEW_ROLE = {
  kind: "role_post",
  title: "  Senior Backend Engineer  ",
  description: "Build and maintain our backend services and public APIs.",
  required_skills: [" TypeScript ", "typescript", "Node.js"],
  location: "Berlin",
  is_remote: false,
  job_type: "full_time",
  experience_level: "senior",
  role_domain: "engineering",
  budget: 120000,
  deadline: "2027-01-31",
  benefits: ["Equity", "equity", "Health insurance"],
};

async function prepareRole(env: TestEnv, cookie: string, body: Record<string, unknown>) {
  return env.json("/api/roles/approvals", { method: "POST", cookie, body });
}

async function approve(env: TestEnv, cookie: string, id: string, body: Record<string, unknown> = { note: "Approved after reviewing the exact details" }) {
  return env.json(`/api/approvals/${id}/approve`, { method: "POST", cookie, body });
}

describe("preparing role approvals", () => {
  it("validates the role payload, requires roles:write, and never writes to Vaultio before approval", async () => {
    env = await createTestEnv();
    const cookie = await env.login("owner@acme.xeera.dev");
    await connectVaultio(env);

    const unknownKind = await prepareRole(env, cookie, { ...NEW_ROLE, kind: "role_delete" });
    expect(unknownKind.status).toBe(400);
    expect(unknownKind.body.error.code).toBe("validation_error");

    const unknownField = await prepareRole(env, cookie, { ...NEW_ROLE, owner_id: "someone-else" });
    expect(unknownField.status).toBe(400);
    expect(unknownField.body.error.code).toBe("validation_error");

    const shortDescription = await prepareRole(env, cookie, { ...NEW_ROLE, description: "too short" });
    expect(shortDescription.status).toBe(400);
    expect(shortDescription.body.error.code).toBe("validation_error");

    const missingTitle = await prepareRole(env, cookie, { ...NEW_ROLE, title: undefined });
    expect(missingTitle.status).toBe(400);
    expect(missingTitle.body.error.code).toBe("validation_error");

    const badBudget = await prepareRole(env, cookie, { ...NEW_ROLE, budget: 12.345 });
    expect(badBudget.status).toBe(400);

    const badDeadline = await prepareRole(env, cookie, { ...NEW_ROLE, deadline: "31 Jan 2027" });
    expect(badDeadline.status).toBe(400);

    const badStatusOnCreate = await prepareRole(env, cookie, { ...NEW_ROLE, status: "open" });
    expect(badStatusOnCreate.status).toBe(400);

    // Optional scope missing: preparation is rejected with a reconnect message.
    env.fake.state.scopes = ["roles:read", "applicants:read", "candidates:read", "evidence:read", "assessment:invite"];
    await connectVaultio(env);
    const noScope = await prepareRole(env, cookie, NEW_ROLE);
    expect(noScope.status).toBe(409);
    expect(noScope.body.error.code).toBe("missing_scope");
    expect(noScope.body.error.message).toMatch(/roles:write/);
    expect((await env.services.db.get<any>(`SELECT COUNT(*) AS count FROM approvals`))!.count).toBe(0);
    expect(env.fake.state.roleWrites).toHaveLength(0);

    // Existing invitation wording still works without roles:write: only role
    // writes need the new optional scope.
    env.fake.state.scopes = ROLE_SCOPES.filter((scope) => scope !== "roles:write");
    await connectVaultio(env);
    const conversation = await env.json("/api/conversations", { method: "POST", cookie, body: {} });
    const queued = await env.json("/api/missions", {
      method: "POST",
      cookie,
      body: { role_id: APPOINTMENT_ROLE_ID, conversation_id: conversation.body.data.id },
    });
    expect(queued.status).toBe(201);
  });

  it("creates one pending approval bound to the normalised payload hash and dedupes repeats", async () => {
    env = await createTestEnv();
    const cookie = await env.login("owner@acme.xeera.dev");
    await connectVaultio(env);
    const conversation = await env.json("/api/conversations", { method: "POST", cookie, body: {} });
    const conversationId = conversation.body.data.id;

    const created = await prepareRole(env, cookie, { ...NEW_ROLE, conversation_id: conversationId });
    expect(created.status).toBe(201);
    const approval = created.body.data;
    const normalised = roleCreateInputSchema.parse({
      title: NEW_ROLE.title,
      description: NEW_ROLE.description,
      required_skills: NEW_ROLE.required_skills,
      location: NEW_ROLE.location,
      is_remote: NEW_ROLE.is_remote,
      job_type: NEW_ROLE.job_type,
      experience_level: NEW_ROLE.experience_level,
      role_domain: NEW_ROLE.role_domain,
      budget: NEW_ROLE.budget,
      deadline: NEW_ROLE.deadline,
      benefits: NEW_ROLE.benefits,
    });
    const expectedHash = hashJson(normalised);

    expect(approval).toMatchObject({
      action_type: "role_post",
      status: "pending",
      execution_status: "not_started",
      decided_by: null,
      consent: null,
      result: null,
    });
    expect(approval.action_payload).toMatchObject({
      kind: "role_post",
      payload_hash: expectedHash,
      role_title: "Senior Backend Engineer",
      role: normalised,
      consent_required: false,
    });
    expect(approval.action_payload.role.required_skills).toEqual(["TypeScript", "Node.js"]);
    expect(approval.action_payload.role.benefits).toEqual(["Equity", "Health insurance"]);
    expect(approval.action_payload.role).not.toHaveProperty("kind");
    expect(approval.action_payload.role).not.toHaveProperty("conversation_id");

    const missionRow = await env.services.db.get<any>(`SELECT * FROM missions WHERE id = (SELECT mission_id FROM approvals WHERE id = ?)`, approval.id);
    expect(missionRow).toMatchObject({
      organization_id: "a1b2c3d4-0001-4000-8000-000000000001",
      mission_type: "role_management",
      status: "completed",
      conversation_id: conversationId,
      role_title: "Senior Backend Engineer",
    });

    // No Vaultio write happened yet.
    expect(env.fake.state.roleWrites).toHaveLength(0);
    expect(env.fake.requests.filter((request) => request.route === "POST /roles")).toHaveLength(0);

    // Same normalised payload returns the same pending approval.
    const repeat = await prepareRole(env, cookie, {
      ...NEW_ROLE,
      title: "Senior Backend Engineer",
      required_skills: ["TypeScript", "Node.js"],
      benefits: ["Equity", "Health insurance"],
      conversation_id: conversationId,
    });
    expect(repeat.status).toBe(201);
    expect(repeat.body.data.id).toBe(approval.id);
    expect((await env.services.db.get<any>(`SELECT COUNT(*) AS count FROM approvals`))!.count).toBe(1);

    // A different payload creates a separate approval.
    const different = await prepareRole(env, cookie, { ...NEW_ROLE, title: "Staff Backend Engineer" });
    expect(different.status).toBe(201);
    expect(different.body.data.id).not.toBe(approval.id);
    expect(different.body.data.action_payload.payload_hash).not.toBe(expectedHash);

    // Rejecting one leaves Vaultio untouched and cannot later be approved.
    const rejected = await env.json(`/api/approvals/${approval.id}/reject`, { method: "POST", cookie, body: { reason: "Not ready to post" } });
    expect(rejected.status).toBe(200);
    expect(rejected.body.data).toMatchObject({ status: "rejected", execution_status: "not_started" });
    expect((await approve(env, cookie, approval.id)).status).toBe(409);
    await drainWorker(env);
    expect(env.fake.state.roleWrites).toHaveLength(0);
  });

  it("requires a recruiter note only optionally and records approval without candidate consent", async () => {
    env = await createTestEnv();
    const cookie = await env.login("owner@acme.xeera.dev");
    await connectVaultio(env);
    const approval = (await prepareRole(env, cookie, NEW_ROLE)).body.data;

    const approved = await env.json(`/api/approvals/${approval.id}/approve`, {
      method: "POST",
      cookie,
      body: { note: "  Reviewed with hiring manager  " },
    });
    expect(approved.status).toBe(200);
    expect(approved.body.data).toMatchObject({ status: "approved", execution_status: "queued", result: null });
    expect(approved.body.data.consent).toMatchObject({
      confirmed: true,
      basis: "Reviewed with hiring manager",
      confirmed_by: "b1b2c3d4-0001-4000-8000-000000000001",
    });
    expect(approved.body.data.consent.text).toMatch(/approves posting the exact role/i);

    const ledger = await env.services.db.all<any>(`SELECT * FROM action_ledger WHERE action = 'approval.approved' ORDER BY rowid DESC LIMIT 1`);
    expect(JSON.parse(ledger[0].evidence)).toMatchObject({
      kind: "role_post",
      role_title: "Senior Backend Engineer",
      payload_hash: approval.action_payload.payload_hash,
      consent_confirmed: true,
    });

    // A second role approval can be accepted with no note at all.
    const second = (await prepareRole(env, cookie, { ...NEW_ROLE, title: "Platform Engineer" })).body.data;
    const approvedNoNote = await env.json(`/api/approvals/${second.id}/approve`, { method: "POST", cookie, body: {} });
    expect(approvedNoNote.status).toBe(200);
    expect(approvedNoNote.body.data.consent.basis).toBe("Role change approved by a recruiter in Xeera");
  });
});

describe("role approval execution", () => {
  it("posts the approved role with a stable Idempotency-Key, verifies it with a GET, and records the ledger", async () => {
    env = await createTestEnv();
    const cookie = await env.login("owner@acme.xeera.dev");
    await connectVaultio(env);
    const conversation = await env.json("/api/conversations", { method: "POST", cookie, body: {} });
    const conversationId = conversation.body.data.id;
    const approval = (await prepareRole(env, cookie, { ...NEW_ROLE, conversation_id: conversationId })).body.data;
    const rolesBefore = env.fake.state.roles.length;

    await approve(env, cookie, approval.id);
    expect(env.fake.state.roleWrites).toHaveLength(0);
    await drainWorker(env);

    expect(env.fake.state.roles.length).toBe(rolesBefore + 1);
    const created = env.fake.state.roles.find((item) => item.title === "Senior Backend Engineer")!;
    expect(created).toMatchObject({
      status: "open",
      location: "Berlin",
      is_remote: false,
      job_type: "full_time",
      experience_level: "senior",
      role_domain: "engineering",
      budget: 120000,
      required_skills: ["TypeScript", "Node.js"],
    });
    expect(env.fake.state.questionPoolTriggers).toContain(created.id);

    const post = env.fake.requests.filter((request) => request.route === "POST /roles");
    expect(post).toHaveLength(1);
    expect(post[0].headers["idempotency-key"]).toBe(`xeera-approval-${approval.id}`);
    expect(post[0].body).toEqual(roleCreateInputSchema.parse({
      title: NEW_ROLE.title,
      description: NEW_ROLE.description,
      required_skills: NEW_ROLE.required_skills,
      location: NEW_ROLE.location,
      is_remote: NEW_ROLE.is_remote,
      job_type: NEW_ROLE.job_type,
      experience_level: NEW_ROLE.experience_level,
      role_domain: NEW_ROLE.role_domain,
      budget: NEW_ROLE.budget,
      deadline: NEW_ROLE.deadline,
      benefits: NEW_ROLE.benefits,
    }));
    // Independent verification read after the write.
    const verifyGets = env.fake.requests.filter((request) => request.route === "GET /roles/:id" && request.path === `/roles/${created.id}`);
    expect(verifyGets).toHaveLength(1);

    const listed = await env.json("/api/approvals", { cookie });
    const executed = listed.body.data.find((item: any) => item.id === approval.id);
    expect(executed).toMatchObject({ status: "executed", execution_status: "succeeded", last_error: null });
    expect(executed.result).toMatchObject({
      operation: "created",
      role_id: created.id,
      role_title: "Senior Backend Engineer",
      status: "open",
      role_domain: "engineering",
      verified: true,
    });
    expect(executed.result.verified_at).toBeTruthy();

    const roster = await env.json(`/api/conversations/${conversationId}`, { cookie });
    const completion = roster.body.data.messages.find((message: any) => message.metadata?.approval_id === approval.id && message.role === "assistant");
    expect(completion).toBeTruthy();
    expect(completion.content).toMatch(/Role posted - \*\*Senior Backend Engineer\*\* is \*\*open\*\* in Vaultio/i);
    expect(completion.content).toMatch(/verified the saved role matches what you approved/i);

    const ledger = await env.json(`/api/ledger?mission_id=${executed.mission_id}`, { cookie });
    const actions = ledger.body.data.map((entry: any) => entry.action);
    expect(actions).toEqual(expect.arrayContaining([
      "approval.requested",
      "approval.approved",
      "tool_call",
      "tool_result",
      "role.created_and_verified",
    ]));
    const createdLedger = ledger.body.data.find((entry: any) => entry.action === "role.created_and_verified");
    expect(createdLedger).toMatchObject({ actor_type: "integration", target_type: "role", target_id: created.id, status: "succeeded" });
    expect(createdLedger.evidence).toMatchObject({
      approval_id: approval.id,
      role_id: created.id,
      payload_hash: approval.action_payload.payload_hash,
      verified: true,
      status: "open",
    });

    // Re-running the worker or execute is a no-op.
    await env.services.approvals.execute(approval.id);
    expect(env.fake.requests.filter((request) => request.route === "POST /roles")).toHaveLength(1);
    expect(env.fake.state.roles.length).toBe(rolesBefore + 1);
  });

  it("updates only the approved fields, shows the change, and verifies the saved role", async () => {
    env = await createTestEnv();
    const cookie = await env.login("owner@acme.xeera.dev");
    await connectVaultio(env);
    const conversation = await env.json("/api/conversations", { method: "POST", cookie, body: {} });
    const conversationId = conversation.body.data.id;

    const prepared = await prepareRole(env, cookie, {
      kind: "role_update",
      role_id: APPOINTMENT_ROLE_ID,
      title: "Senior Appointment Sitter",
      status: "completed",
      location: "London",
      budget: 55000,
      deadline: "2027-02-15",
      conversation_id: conversationId,
    });
    expect(prepared.status).toBe(201);
    const approval = prepared.body.data;
    const expectedMutation = roleUpdateInputSchema.parse({
      role_id: APPOINTMENT_ROLE_ID,
      title: "Senior Appointment Sitter",
      status: "completed",
      location: "London",
      budget: 55000,
      deadline: "2027-02-15",
    });
    expect(approval.action_type).toBe("role_update");
    expect(approval.action_payload).toMatchObject({
      kind: "role_update",
      role_id: APPOINTMENT_ROLE_ID,
      role_title: "Senior Appointment Sitter",
      role: {
        title: "Senior Appointment Sitter",
        status: "completed",
        location: "London",
        budget: 55000,
        deadline: "2027-02-15",
      },
      payload_hash: hashJson(expectedMutation),
    });
    expect(approval.action_payload.role).not.toHaveProperty("role_id");
    expect(approval.action_payload.changes).toEqual({
      title: { from: "Appointment Sitter", to: "Senior Appointment Sitter" },
      status: { from: "active", to: "completed" },
      location: { from: "Remote", to: "London" },
      budget: { from: null, to: 55000 },
      deadline: { from: null, to: "2027-02-15", previous_known: false },
    });

    // Same update (including normalised equivalents) returns the same approval.
    const repeat = await prepareRole(env, cookie, {
      kind: "role_update",
      role_id: APPOINTMENT_ROLE_ID,
      status: "completed",
      title: "Senior Appointment Sitter",
      budget: 55000,
      location: "London",
      deadline: "2027-02-15",
    });
    expect(repeat.status).toBe(201);
    expect(repeat.body.data.id).toBe(approval.id);

    // Nothing changed before approval.
    expect(env.fake.state.roles.find((item) => item.id === APPOINTMENT_ROLE_ID)!.title).toBe("Appointment Sitter");
    expect(env.fake.state.roleWrites).toHaveLength(0);

    await approve(env, cookie, approval.id);
    await drainWorker(env);

    const patches = env.fake.requests.filter((request) => request.route === "PATCH /roles/:id");
    expect(patches).toHaveLength(1);
    expect(patches[0].path).toBe(`/roles/${APPOINTMENT_ROLE_ID}`);
    expect(patches[0].headers["idempotency-key"]).toBe(`xeera-approval-${approval.id}`);
    expect(patches[0].body).toEqual({
      title: "Senior Appointment Sitter",
      status: "completed",
      location: "London",
      budget: 55000,
      deadline: "2027-02-15",
    });
    const updated = env.fake.state.roles.find((item) => item.id === APPOINTMENT_ROLE_ID)!;
    expect(updated).toMatchObject({ title: "Senior Appointment Sitter", status: "completed", location: "London", budget: 55000 });
    // Unapproved fields were untouched.
    expect(updated.required_skills).toEqual(["Customer Service", "Scheduling", "HIPAA", "Communication"]);
    expect(updated.description).toMatch(/Book and confirm patient appointments/i);

    const listed = await env.json("/api/approvals", { cookie });
    const executed = listed.body.data.find((item: any) => item.id === approval.id);
    expect(executed).toMatchObject({ status: "executed", execution_status: "succeeded" });
    expect(executed.result).toMatchObject({
      operation: "updated",
      role_id: APPOINTMENT_ROLE_ID,
      role_title: "Senior Appointment Sitter",
      status: "completed",
      verified: true,
    });
    expect(executed.result.changes).toEqual(["title", "location", "budget", "status", "deadline"]);
    const ledger = await env.json(`/api/ledger?mission_id=${executed.mission_id}`, { cookie });
    expect(ledger.body.data.some((entry: any) => entry.action === "role.updated_and_verified" && entry.status === "succeeded")).toBe(true);
  });

  it("reports a missing role as role_not_found without creating an approval", async () => {
    env = await createTestEnv();
    const cookie = await env.login("owner@acme.xeera.dev");
    await connectVaultio(env);
    const missing = await prepareRole(env, cookie, { kind: "role_update", role_id: "20000000-0000-4000-8000-000000000099", status: "completed" });
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe("role_not_found");
    expect((await env.services.db.get<any>(`SELECT COUNT(*) AS count FROM approvals`))!.count).toBe(0);
  });

  it("rejects updates with unknown fields, no changes, or invalid values", async () => {
    env = await createTestEnv();
    const cookie = await env.login("owner@acme.xeera.dev");
    await connectVaultio(env);
    const unknown = await prepareRole(env, cookie, { kind: "role_update", role_id: APPOINTMENT_ROLE_ID, status: "completed", foo: "bar" });
    expect(unknown.status).toBe(400);
    const empty = await prepareRole(env, cookie, { kind: "role_update", role_id: APPOINTMENT_ROLE_ID });
    expect(empty.status).toBe(400);
    const badStatus = await prepareRole(env, cookie, { kind: "role_update", role_id: APPOINTMENT_ROLE_ID, status: "archived" });
    expect(badStatus.status).toBe(400);
    const missingId = await prepareRole(env, cookie, { kind: "role_update", status: "completed" });
    expect(missingId.status).toBe(400);
    expect((await env.services.db.get<any>(`SELECT COUNT(*) AS count FROM approvals`))!.count).toBe(0);
  });
});

describe("role approval resilience and isolation", () => {
  it("retries a transient create failure with the same key and posts only one role", async () => {
    env = await createTestEnv();
    const cookie = await env.login("owner@acme.xeera.dev");
    await connectVaultio(env);
    const approval = (await prepareRole(env, cookie, NEW_ROLE)).body.data;
    await approve(env, cookie, approval.id);

    env.fake.failNext("POST /roles", 503, 1);
    expect(await tickDue(env)).toBe(1);
    let row = await env.services.db.get<any>(`SELECT * FROM approvals WHERE id = ?`, approval.id);
    expect(row.status).toBe("approved");
    expect(row.execution_status).toBe("retrying");
    expect(JSON.parse(row.last_error)).toMatchObject({ code: "injected_503" });
    expect(env.fake.state.roleWrites).toHaveLength(0);

    await drainWorker(env);
    row = await env.services.db.get<any>(`SELECT * FROM approvals WHERE id = ?`, approval.id);
    expect(row.status).toBe("executed");
    expect(row.execution_status).toBe("succeeded");
    expect(env.fake.state.roles.filter((item) => item.title === "Senior Backend Engineer")).toHaveLength(1);
    const posts = env.fake.requests.filter((request) => request.route === "POST /roles");
    expect(posts).toHaveLength(2);
    expect(posts.every((request) => request.headers["idempotency-key"] === `xeera-approval-${approval.id}`)).toBe(true);
    const ledger = await env.json(`/api/ledger?mission_id=${row.mission_id}`, { cookie });
    expect(ledger.body.data.some((entry: any) => entry.action === "role.execution_retrying")).toBe(true);
    expect(ledger.body.data.filter((entry: any) => entry.action === "role.created_and_verified")).toHaveLength(1);
  });

  it("reuses the idempotency key after a created role fails verification, adopting the same role", async () => {
    env = await createTestEnv();
    const cookie = await env.login("owner@acme.xeera.dev");
    await connectVaultio(env);
    const approval = (await prepareRole(env, cookie, NEW_ROLE)).body.data;
    await approve(env, cookie, approval.id);

    // POST /roles succeeds; the verification read fails for this attempt. The
    // client retries transient GET failures (3 retries = 4 attempts), so
    // exhaust them all for this worker attempt.
    env.fake.failNext("GET /roles/:id", 503, 4);
    expect(await tickDue(env)).toBe(1);
    let row = await env.services.db.get<any>(`SELECT * FROM approvals WHERE id = ?`, approval.id);
    expect(row.status).toBe("approved");
    expect(row.execution_status).toBe("retrying");
    expect(row.result).toBeNull();
    expect(env.fake.state.roles.filter((item) => item.title === "Senior Backend Engineer")).toHaveLength(1);

    await drainWorker(env);
    row = await env.services.db.get<any>(`SELECT * FROM approvals WHERE id = ?`, approval.id);
    expect(row.status).toBe("executed");
    expect(row.execution_status).toBe("succeeded");
    const created = env.fake.state.roles.find((item) => item.title === "Senior Backend Engineer")!;
    expect(JSON.parse(row.result).role_id).toBe(created.id);
    expect(env.fake.state.roles.filter((item) => item.title === "Senior Backend Engineer")).toHaveLength(1);
    const posts = env.fake.requests.filter((request) => request.route === "POST /roles");
    expect(posts.length).toBeGreaterThanOrEqual(2);
    expect(posts.every((request) => request.headers["idempotency-key"] === `xeera-approval-${approval.id}`)).toBe(true);
  });

  it("marks a permanent provider failure as failed and supports explicit retry", async () => {
    env = await createTestEnv();
    const cookie = await env.login("owner@acme.xeera.dev");
    await connectVaultio(env);
    const approval = (await prepareRole(env, cookie, NEW_ROLE)).body.data;
    await approve(env, cookie, approval.id);

    env.fake.failNext("POST /roles", 409, 1);
    expect(await tickDue(env)).toBe(1);
    let row = await env.services.db.get<any>(`SELECT * FROM approvals WHERE id = ?`, approval.id);
    expect(row.status).toBe("approved");
    expect(row.execution_status).toBe("failed");
    expect(JSON.parse(row.last_error)).toMatchObject({ code: "injected_409" });
    expect(env.fake.state.roles.filter((item) => item.title === "Senior Backend Engineer")).toHaveLength(0);

    const retry = await env.json(`/api/approvals/${approval.id}/retry`, { method: "POST", cookie });
    expect(retry.status).toBe(200);
    await drainWorker(env);
    row = await env.services.db.get<any>(`SELECT * FROM approvals WHERE id = ?`, approval.id);
    expect(row.status).toBe("executed");
    expect(row.execution_status).toBe("succeeded");
    expect(env.fake.state.roles.filter((item) => item.title === "Senior Backend Engineer")).toHaveLength(1);
  });

  it("blocks execution when the key loses roles:write after approval, and resumes after reconnecting", async () => {
    env = await createTestEnv();
    const cookie = await env.login("owner@acme.xeera.dev");
    await connectVaultio(env);
    const approval = (await prepareRole(env, cookie, NEW_ROLE)).body.data;
    await approve(env, cookie, approval.id);

    env.fake.state.scopes = ROLE_SCOPES.filter((scope) => scope !== "roles:write");
    await connectVaultio(env);
    expect(await tickDue(env)).toBe(1);
    let row = await env.services.db.get<any>(`SELECT * FROM approvals WHERE id = ?`, approval.id);
    expect(row.execution_status).toBe("blocked");
    expect(JSON.parse(row.last_error)).toMatchObject({ code: "missing_scope" });
    expect(env.fake.state.roleWrites).toHaveLength(0);

    env.fake.state.scopes = [...ROLE_SCOPES];
    await connectVaultio(env);
    const retry = await env.json(`/api/approvals/${approval.id}/retry`, { method: "POST", cookie });
    expect(retry.status).toBe(200);
    await drainWorker(env);
    row = await env.services.db.get<any>(`SELECT * FROM approvals WHERE id = ?`, approval.id);
    expect(row.status).toBe("executed");
    expect(row.execution_status).toBe("succeeded");
    expect(env.fake.state.roles.some((item) => item.title === "Senior Backend Engineer")).toBe(true);
  });

  it("fails permanently if the stored approval payload no longer matches its approved hash", async () => {
    env = await createTestEnv();
    const cookie = await env.login("owner@acme.xeera.dev");
    await connectVaultio(env);
    const approval = (await prepareRole(env, cookie, NEW_ROLE)).body.data;
    await approve(env, cookie, approval.id);

    // Tamper with the stored payload after approval but before execution.
    const row = await env.services.db.get<any>(`SELECT action_payload FROM approvals WHERE id = ?`, approval.id);
    const payload = JSON.parse(row.action_payload);
    payload.role.title = "Tampered Title";
    await env.services.db.run(`UPDATE approvals SET action_payload = ? WHERE id = ?`, JSON.stringify(payload), approval.id);

    await drainWorker(env);
    const after = await env.services.db.get<any>(`SELECT * FROM approvals WHERE id = ?`, approval.id);
    expect(after.status).toBe("approved");
    expect(after.execution_status).toBe("failed");
    expect(JSON.parse(after.last_error)).toMatchObject({ code: "invalid_payload" });
    expect(env.fake.state.roleWrites).toHaveLength(0);
  });

  it("keeps approvals tenant-isolated and ignores conversations owned by another user", async () => {
    env = await createTestEnv();
    const cookie = await env.login("owner@acme.xeera.dev");
    await connectVaultio(env);
    const approval = (await prepareRole(env, cookie, NEW_ROLE)).body.data;

    const beta = await env.login("owner@beta.xeera.dev");
    expect((await env.json(`/api/approvals/${approval.id}/approve`, { method: "POST", cookie: beta, body: { note: "hijack" } })).status).toBe(404);
    expect((await env.json(`/api/approvals/${approval.id}/reject`, { method: "POST", cookie: beta, body: {} })).status).toBe(404);
    const betaList = await env.json("/api/approvals", { cookie: beta });
    expect(betaList.body.data.some((item: any) => item.id === approval.id)).toBe(false);
    await drainWorker(env);
    expect(env.fake.state.roleWrites).toHaveLength(0);

    // A conversation started by the owner is not attached to an approval
    // prepared by another user, even in the same organisation.
    const conversation = await env.json("/api/conversations", { method: "POST", cookie, body: {} });
    const conversationId = conversation.body.data.id;
    const recruiter = await env.login("recruiter@acme.xeera.dev");
    const prepared = await prepareRole(env, recruiter, {
      kind: "role_post",
      title: "Support Specialist",
      description: "Help customers resolve issues quickly and kindly.",
      conversation_id: conversationId,
    });
    expect(prepared.status).toBe(201);
    expect(prepared.body.data.action_payload.role_title).toBe("Support Specialist");
    const missionRow = await env.services.db.get<any>(`SELECT conversation_id FROM missions WHERE id = (SELECT mission_id FROM approvals WHERE id = ?)`, prepared.body.data.id);
    expect(missionRow.conversation_id).toBeNull();
    const ownerMessages = await env.json(`/api/conversations/${conversationId}`, { cookie });
    expect(ownerMessages.body.data.messages.some((message: any) => message.metadata?.approval_id === prepared.body.data.id)).toBe(false);
    void SALES_ROLE_ID;
  });
});

describe("role management in chat", () => {
  async function startConversation(env: TestEnv, cookie: string) {
    const conversation = await env.json("/api/conversations", { method: "POST", cookie, body: {} });
    return conversation.body.data.id as string;
  }

  async function say(env: TestEnv, cookie: string, conversationId: string, content: string) {
    const response = await env.json(`/api/conversations/${conversationId}/messages`, { method: "POST", cookie, body: { content } });
    expect(response.status).toBe(200);
    const roster = await env.json(`/api/conversations/${conversationId}`, { cookie });
    const messages = roster.body.data.messages as any[];
    const assistant = [...messages].reverse().find((message) => message.role === "assistant" && message.metadata?.reply_to === response.body.data.user_message?.id);
    return { response, messages, assistant };
  }

  it("parses a role posting into an approval, asks for missing details, and posts only after approval", async () => {
    env = await createTestEnv();
    const cookie = await env.login("owner@acme.xeera.dev");
    await connectVaultio(env);
    const conversationId = await startConversation(env, cookie);

    // Missing description: asks for details and prepares nothing yet.
    const missing = await say(env, cookie, conversationId, "Post a new role called Data Analyst");
    expect((await env.services.db.get<any>(`SELECT COUNT(*) AS count FROM approvals`))!.count).toBe(0);
    const askDescription = [...missing.messages].reverse().find((message) => message.role === "assistant");
    expect(askDescription.content).toMatch(/add a short description/i);
    expect(askDescription.content).toMatch(/Data Analyst/);

    // Full posting in one message: prepares an approval, no Vaultio write yet.
    const full = await say(
      env,
      cookie,
      conversationId,
      [
        'Post a new role called "Staff Platform Engineer"',
        "Description: Build internal developer platform tooling and reliable deployment pipelines.",
        "Skills: TypeScript, Go, Kubernetes",
        "Location: Berlin",
        "Remote: no",
        "Job type: full_time",
        "Experience: senior",
        "Domain: engineering",
        "Budget: 140000",
        "Deadline: 2027-02-01",
      ].join("\n"),
    );
    const approvals = await env.services.db.all<any>(`SELECT * FROM approvals ORDER BY rowid DESC`);
    expect(approvals).toHaveLength(1);
    const approval = (await env.json("/api/approvals", { cookie })).body.data.find((item: any) => item.id === approvals[0].id);
    expect(approval).toMatchObject({ action_type: "role_post", status: "pending" });
    expect(approval.action_payload.role).toMatchObject({
      title: "Staff Platform Engineer",
      description: "Build internal developer platform tooling and reliable deployment pipelines.",
      required_skills: ["TypeScript", "Go", "Kubernetes"],
      location: "Berlin",
      is_remote: false,
      job_type: "full_time",
      experience_level: "senior",
      role_domain: "engineering",
      budget: 140000,
      deadline: "2027-02-01",
    });
    const confirmation = full.messages.find((message) => message.role === "assistant" && /prepared the role posting for \*\*Staff Platform Engineer\*\*/i.test(message.content));
    expect(confirmation).toBeTruthy();
    expect(confirmation.metadata.actions).toEqual([expect.objectContaining({ kind: "open_approvals" })]);
    expect(env.fake.state.roleWrites).toHaveLength(0);

    // Posting a role must not be mistaken for screening a role.
    expect(full.response.body.data.mission ?? null).toBeNull();
    expect((await env.services.db.get<any>(`SELECT COUNT(*) AS count FROM missions WHERE mission_type = 'screening'`))!.count).toBe(0);

    // Approve in the UI/API and let the worker post + verify it.
    await approve(env, cookie, approval.id);
    await drainWorker(env);
    const posted = env.fake.state.roles.find((item) => item.title === "Staff Platform Engineer");
    expect(posted).toBeTruthy();
    expect(posted).toMatchObject({ status: "open", location: "Berlin", is_remote: false, experience_level: "senior", budget: 140000 });
    expect((await env.json("/api/approvals", { cookie })).body.data.find((item: any) => item.id === approval.id)).toMatchObject({
      status: "executed",
      execution_status: "succeeded",
    });
    const roster = await env.json(`/api/conversations/${conversationId}`, { cookie });
    expect(roster.body.data.messages.some((message: any) => /Role posted - \*\*Staff Platform Engineer\*\*/i.test(message.content))).toBe(true);
  });

  it("resolves the target role for an update, asks when ambiguous, and updates only after approval", async () => {
    env = await createTestEnv();
    const cookie = await env.login("owner@acme.xeera.dev");
    await connectVaultio(env);
    const conversationId = await startConversation(env, cookie);

    // Ambiguous: both fixture roles are candidates.
    const ambiguous = await say(env, cookie, conversationId, "Update the role budget to 50000");
    const question = [...ambiguous.messages].reverse().find((message) => message.role === "assistant");
    expect(question.content).toMatch(/which role should i update/i);
    expect((await env.services.db.get<any>(`SELECT COUNT(*) AS count FROM approvals`))!.count).toBe(0);

    // Named role: prepares a role_update approval with changes.
    const close = await say(env, cookie, conversationId, "Close the Appointment Sitter role");
    const approvals = (await env.json("/api/approvals", { cookie })).body.data;
    expect(approvals).toHaveLength(1);
    const approval = approvals[0];
    expect(approval).toMatchObject({ action_type: "role_update", status: "pending" });
    expect(approval.action_payload).toMatchObject({
      kind: "role_update",
      role_id: APPOINTMENT_ROLE_ID,
      role_title: "Appointment Sitter",
      role: { status: "completed" },
    });
    expect(approval.action_payload.changes).toEqual({ status: { from: "active", to: "completed" } });
    expect(close.messages.some((message) => message.role === "assistant" && /prepared the update to \*\*Appointment Sitter\*\*/i.test(message.content))).toBe(true);
    expect(env.fake.state.roleWrites).toHaveLength(0);

    // A budget change can be combined with the role name in one message.
    const budget = await say(env, cookie, conversationId, 'Update the Senior Sales Closer. UK Dental SaaS. role budget to 95000 and location to "London"');
    expect(budget.messages.some((message) => message.role === "assistant" && /prepared the update/i.test(message.content))).toBe(true);
    const all = (await env.json("/api/approvals", { cookie })).body.data;
    const second = all.find((item: any) => item.action_payload.role_id === SALES_ROLE_ID);
    expect(second).toBeTruthy();
    expect(second.action_payload.role).toMatchObject({ budget: 95000, location: "London" });

    // The second message's wording does not trigger screening.
    expect((await env.services.db.get<any>(`SELECT COUNT(*) AS count FROM missions WHERE mission_type = 'screening'`))!.count).toBe(0);

    await approve(env, cookie, approval.id);
    await drainWorker(env);
    expect(env.fake.state.roles.find((item) => item.id === APPOINTMENT_ROLE_ID)).toMatchObject({ status: "completed" });
    const patches = env.fake.requests.filter((request) => request.route === "PATCH /roles/:id");
    expect(patches).toHaveLength(1);
    expect(patches[0].path).toBe(`/roles/${APPOINTMENT_ROLE_ID}`);
    expect(patches[0].body).toEqual({ status: "completed" });
  });

  it("explains the missing roles:write scope in chat with a reconnect CTA", async () => {
    env = await createTestEnv();
    const cookie = await env.login("owner@acme.xeera.dev");
    env.fake.state.scopes = ["roles:read", "applicants:read", "candidates:read", "evidence:read", "assessment:invite"];
    await connectVaultio(env);
    const conversationId = await startConversation(env, cookie);

    const result = await say(
      env,
      cookie,
      conversationId,
      'Post a new role called "Support Specialist"\nDescription: Help customers resolve product issues quickly and kindly.',
    );
    const reply = [...result.messages].reverse().find((message) => message.role === "assistant");
    expect(reply.content).toMatch(/roles:write/);
    expect(reply.metadata.actions).toEqual([expect.objectContaining({ kind: "connect" })]);
    expect(result.messages.some((message: any) => message.metadata?.cards?.length > 0)).toBe(true);
    expect((await env.services.db.get<any>(`SELECT COUNT(*) AS count FROM approvals`))!.count).toBe(0);
  });
});
