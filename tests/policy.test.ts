import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { ToolExecutor } from "../src/server/agent/executor";
import {
  approvalIdempotencyKey,
  isProhibitedTool,
  PolicyError,
  validateToolCall,
} from "../src/server/agent/policy";
import { getTool, toolNames, tools } from "../src/server/agent/registry";
import { hashJson } from "../src/server/crypto";
import { APPOINTMENT_ROLE_ID } from "./helpers/fakeVaultio";
import { connectVaultio, createTestEnv, ACME_OWNER_ID, ACME_ORG_ID, type TestEnv } from "./helpers/testEnv";

let env: TestEnv | null = null;
afterEach(async () => {
  if (env) await env.cleanup();
  env = null;
});

const ROLE_UUID = APPOINTMENT_ROLE_ID;
const CANDIDATE_UUID = "10000000-0000-4000-8000-000000000001";
const OTHER_CANDIDATE_UUID = "10000000-0000-4000-8000-000000000002";
const APPROVAL_UUID = "70000000-0000-4000-8000-000000000001";

const readScopes = ["roles:read", "applicants:read", "candidates:read", "evidence:read"] as const;

describe("typed tool registry and deterministic policy", () => {
  it("registers only explicit Vaultio tools and never an automatic reject/hire/send tool", () => {
    expect(toolNames.sort()).toEqual([
      "vaultio.create_invitation",
      "vaultio.create_role",
      "vaultio.get_assessment_results",
      "vaultio.get_candidate",
      "vaultio.get_evidence",
      "vaultio.get_invitation",
      "vaultio.get_role",
      "vaultio.list_applicants",
      "vaultio.list_roles",
      "vaultio.me",
      "vaultio.send_follow_up",
      "vaultio.send_invitation_email",
      "vaultio.talent_evidence",
      "vaultio.talent_job_matches",
      "vaultio.talent_profile",
      "vaultio.update_role",
    ]);
    for (const name of toolNames) {
      const tool = getTool(name)!;
      expect(tool.scopes.length).toBeGreaterThanOrEqual(0);
      expect(["read", "write"]).toContain(tool.risk);
      expect(isProhibitedTool(name)).toBe(false);
    }
    expect(toolNames.filter((name) => getTool(name)!.risk === "write")).toEqual([
      "vaultio.create_invitation",
      "vaultio.create_role",
      "vaultio.send_follow_up",
      "vaultio.send_invitation_email",
      "vaultio.update_role",
    ]);
    expect(getTool("vaultio.reject_candidate")).toBeUndefined();
    expect(getTool("vaultio.call_any_endpoint")).toBeUndefined();
    expect(isProhibitedTool("vaultio.reject_candidate")).toBe(true);
  });

  it("rejects unknown and prohibited tools even if a definition is supplied", () => {
    const context = { organizationId: ACME_ORG_ID, scopes: [...readScopes, "assessment:invite"] as any };
    expect(validateToolCall(getTool("vaultio.delete_candidate"), {}, context)).toMatchObject({
      decision: "deny",
      code: "unknown_tool",
    });
    const prohibited = {
      name: "vaultio.reject_candidate",
      scopes: [],
      risk: "write" as const,
      inputSchema: z.object({}),
    };
    expect(validateToolCall(prohibited, {}, context)).toMatchObject({
      decision: "deny",
      code: "prohibited_action",
    });
    expect(validateToolCall({ ...prohibited, name: "vaultio.send_email" }, {}, context)).toMatchObject({
      code: "prohibited_action",
    });
  });

  it("validates input with zod and denies before any provider call", () => {
    const context = { organizationId: ACME_ORG_ID, scopes: [...readScopes] as any };
    expect(validateToolCall(getTool("vaultio.get_role"), { role_id: "not-a-uuid" }, context)).toMatchObject({
      decision: "deny",
      code: "invalid_input",
    });
    expect(validateToolCall(getTool("vaultio.list_applicants"), { role_id: ROLE_UUID, limit: 51 }, context)).toMatchObject({
      decision: "deny",
      code: "invalid_input",
    });
    expect(validateToolCall(getTool("vaultio.list_roles"), { limit: 50, cursor: null }, context)).toMatchObject({
      decision: "allow",
      code: "allowed",
    });
  });

  it("enforces least-privilege scopes per tool", () => {
    const context = { organizationId: ACME_ORG_ID, scopes: ["roles:read"] as any };
    expect(validateToolCall(getTool("vaultio.list_roles"), {}, context).decision).toBe("allow");
    expect(validateToolCall(getTool("vaultio.get_role"), { role_id: ROLE_UUID }, context).decision).toBe("allow");
    expect(validateToolCall(getTool("vaultio.list_applicants"), { role_id: ROLE_UUID }, context)).toMatchObject({
      decision: "deny",
      code: "missing_scope",
    });
    expect(validateToolCall(getTool("vaultio.get_candidate"), { candidate_id: CANDIDATE_UUID }, context)).toMatchObject({
      decision: "deny",
      code: "missing_scope",
    });
    expect(validateToolCall(getTool("vaultio.get_evidence"), { candidate_id: CANDIDATE_UUID }, context)).toMatchObject({
      decision: "deny",
      code: "missing_scope",
    });
    const invite = { role_id: ROLE_UUID, candidate_id: CANDIDATE_UUID, consent: { confirmed: true, basis: "spoken" } };
    expect(validateToolCall(getTool("vaultio.create_invitation"), invite, context)).toMatchObject({
      decision: "deny",
      code: "missing_scope",
    });
  });

  it("requires human approval plus confirmed candidate consent for writes and binds the approved candidate/role", () => {
    const invite = { role_id: ROLE_UUID, candidate_id: CANDIDATE_UUID, consent: { confirmed: true, basis: "Call on 16 Dec" } };
    const base = { organizationId: ACME_ORG_ID, scopes: [...readScopes, "assessment:invite"] as any };

    expect(validateToolCall(getTool("vaultio.create_invitation"), invite, base)).toMatchObject({
      decision: "requires_approval",
      code: "approval_required",
    });
    const validApproval = {
      approvalId: APPROVAL_UUID,
      consentConfirmed: true,
      consentBasis: "Call on 16 Dec",
      candidateId: CANDIDATE_UUID,
      roleId: ROLE_UUID,
    };
    expect(validateToolCall(getTool("vaultio.create_invitation"), invite, { ...base, approval: validApproval }).decision).toBe("allow");
    expect(
      validateToolCall(getTool("vaultio.create_invitation"), invite, {
        ...base,
        approval: { ...validApproval, consentConfirmed: false },
      }),
    ).toMatchObject({ decision: "deny", code: "consent_required" });
    expect(
      validateToolCall(getTool("vaultio.create_invitation"), invite, {
        ...base,
        approval: { ...validApproval, consentBasis: "   " },
      }),
    ).toMatchObject({ decision: "deny", code: "consent_required" });
    expect(
      validateToolCall(getTool("vaultio.create_invitation"), invite, {
        ...base,
        approval: { ...validApproval, candidateId: OTHER_CANDIDATE_UUID },
      }),
    ).toMatchObject({ decision: "deny", code: "approval_mismatch" });
    expect(
      validateToolCall(getTool("vaultio.create_invitation"), invite, {
        ...base,
        approval: { ...validApproval, roleId: "20000000-0000-4000-8000-000000000002" },
      }),
    ).toMatchObject({ decision: "deny", code: "approval_mismatch" });
    expect(() => validateToolCall(undefined, {}, base)).not.toThrow();
    expect(validateToolCall(undefined, {}, base)).toMatchObject({ decision: "deny", code: "unknown_tool" });
    expect(approvalIdempotencyKey(APPROVAL_UUID)).toBe(`xeera-approval-${APPROVAL_UUID}`);
  });

  it("gates role writes on roles:write, human approval and the exact approved payload hash", () => {
    const create = { title: "  Senior Backend Engineer  ", description: "Build and maintain backend services and APIs.", required_skills: [" TypeScript ", "typescript", "Node.js"] };
    const base = { organizationId: ACME_ORG_ID, scopes: ["roles:read", "roles:write"] as any };
    // Parse the way the policy does to get the normalised payload hash.
    const parsedCreate = getTool("vaultio.create_role")!.inputSchema.parse(create) as Record<string, unknown>;
    expect(parsedCreate).toEqual({
      title: "Senior Backend Engineer",
      description: "Build and maintain backend services and APIs.",
      required_skills: ["TypeScript", "Node.js"],
    });
    const createHash = hashJson(parsedCreate);

    expect(validateToolCall(getTool("vaultio.create_role"), create, { organizationId: ACME_ORG_ID, scopes: ["roles:read"] as any })).toMatchObject({
      decision: "deny",
      code: "missing_scope",
    });
    expect(validateToolCall(getTool("vaultio.create_role"), create, base)).toMatchObject({
      decision: "requires_approval",
      code: "approval_required",
    });
    const roleApproval = {
      approvalId: APPROVAL_UUID,
      consentConfirmed: false,
      consentBasis: "",
      candidateId: "",
      roleId: "",
      kind: "role_post" as const,
      payloadHash: createHash,
    };
    expect(validateToolCall(getTool("vaultio.create_role"), create, { ...base, approval: roleApproval }).decision).toBe("allow");
    // Different title but same hash is denied.
    expect(
      validateToolCall(getTool("vaultio.create_role"), { ...create, title: "Staff Backend Engineer" }, { ...base, approval: roleApproval }),
    ).toMatchObject({ decision: "deny", code: "approval_mismatch" });
    // Missing hash or wrong approval kind is denied.
    expect(
      validateToolCall(getTool("vaultio.create_role"), create, { ...base, approval: { ...roleApproval, payloadHash: undefined } }),
    ).toMatchObject({ decision: "deny", code: "approval_mismatch" });
    expect(
      validateToolCall(getTool("vaultio.create_role"), create, { ...base, approval: { ...roleApproval, kind: "role_update" } }),
    ).toMatchObject({ decision: "deny", code: "approval_mismatch" });
    // Invitation approval (and consent defaults) can never unlock a role write.
    expect(
      validateToolCall(getTool("vaultio.create_role"), create, {
        ...base,
        approval: { approvalId: APPROVAL_UUID, consentConfirmed: true, consentBasis: "Call on 16 Dec", candidateId: CANDIDATE_UUID, roleId: ROLE_UUID },
      }),
    ).toMatchObject({ decision: "deny", code: "approval_mismatch" });
    // Role approval cannot unlock candidate invitations either.
    expect(
      validateToolCall(getTool("vaultio.create_invitation"), { role_id: ROLE_UUID, candidate_id: CANDIDATE_UUID, consent: { confirmed: true, basis: "Call" } }, { ...base, scopes: [...readScopes, "assessment:invite", "roles:write"] as any, approval: roleApproval }),
    ).toMatchObject({ decision: "deny", code: "approval_mismatch" });

    const update = { role_id: ROLE_UUID, status: "completed" as const };
    const parsedUpdate = getTool("vaultio.update_role")!.inputSchema.parse(update) as Record<string, unknown>;
    const updateApproval = { ...roleApproval, kind: "role_update" as const, payloadHash: hashJson(parsedUpdate) };
    expect(validateToolCall(getTool("vaultio.update_role"), update, { ...base, approval: updateApproval }).decision).toBe("allow");
    expect(
      validateToolCall(getTool("vaultio.update_role"), { ...update, budget: 10 }, { ...base, approval: updateApproval }),
    ).toMatchObject({ decision: "deny", code: "approval_mismatch" });
    expect(
      validateToolCall(getTool("vaultio.update_role"), { role_id: ROLE_UUID }, { ...base, approval: updateApproval }),
    ).toMatchObject({ decision: "deny", code: "invalid_input" });
  });
});

describe("audited ToolExecutor", () => {
  it("executes reads, records durable tool_execution rows and ledger receipts", async () => {
    env = await createTestEnv();
    await connectVaultio(env);
    const { client, scopes } = await env.services.integrations.clientFor(ACME_ORG_ID);
    const executor = new ToolExecutor(env.services.db, {
      organizationId: ACME_ORG_ID,
      missionId: null,
      userId: ACME_OWNER_ID,
      scopes,
      client,
    });

    const result = await executor.run<{ data: any[] }>("vaultio.list_roles", { limit: 50 }, {
      idempotencyKey: "test:roles:1",
      input: { limit: 50 },
    });
    expect(result.data).toHaveLength(2);

    const execution = await env.services.db.get<any>(`SELECT * FROM tool_executions WHERE idempotency_key = ?`, "test:roles:1");
    expect(execution.status).toBe("succeeded");
    expect(execution.tool_name).toBe("vaultio.list_roles");
    expect(execution.attempt_count).toBe(1);
    expect(execution.organization_id).toBe(ACME_ORG_ID);
    expect(JSON.parse(execution.result)).toMatchObject({ kind: "page", count: 2, has_more: false });

    const ledger = await env.services.db.all<any>(`SELECT * FROM action_ledger WHERE mission_id IS NULL ORDER BY rowid ASC`);
    expect(ledger.map((row) => row.action)).toEqual([
      "integration.connected",
      "tool_call",
      "tool_result",
    ]);
    expect(ledger[1].actor_type).toBe("agent");
    expect(ledger[1].status).toBe("started");
    expect(ledger[2].status).toBe("succeeded");
    // Request used the stored credential against the fake provider.
    const rolesRequest = env.fake.requests.find((request) => request.route === "GET /roles")!;
    expect(rolesRequest.headers.authorization).toBe(`Bearer ${"vltio_live_" + "ab".repeat(24)}`);
  });

  it("refuses idempotency-key reuse with different input before touching Vaultio", async () => {
    env = await createTestEnv();
    await connectVaultio(env);
    const { client, scopes } = await env.services.integrations.clientFor(ACME_ORG_ID);
    const executor = new ToolExecutor(env.services.db, {
      organizationId: ACME_ORG_ID,
      missionId: null,
      userId: ACME_OWNER_ID,
      scopes,
      client,
    });
    await executor.run("vaultio.get_role", { role_id: ROLE_UUID }, { idempotencyKey: "test:role:fixed", input: { role_id: ROLE_UUID } });
    const before = env.fake.requests.length;
    await expect(
      executor.run("vaultio.get_role", { role_id: "20000000-0000-4000-8000-000000000002" }, {
        idempotencyKey: "test:role:fixed",
        input: { role_id: "20000000-0000-4000-8000-000000000002" },
      }),
    ).rejects.toMatchObject({ code: "idempotency_conflict", decision: "deny" });
    expect(env.fake.requests.length).toBe(before);
  });

  it("records blocked tool calls without calling the provider", async () => {
    env = await createTestEnv();
    await connectVaultio(env);
    const { client } = await env.services.integrations.clientFor(ACME_ORG_ID);
    const executor = new ToolExecutor(env.services.db, {
      organizationId: ACME_ORG_ID,
      missionId: null,
      userId: ACME_OWNER_ID,
      scopes: ["roles:read"], // lacks applicants:read
      client,
    });
    const before = env.fake.requests.length;
    await expect(
      executor.run("vaultio.list_applicants", { role_id: ROLE_UUID }, { idempotencyKey: "test:applicants:blocked" }),
    ).rejects.toMatchObject({ code: "missing_scope", decision: "deny" });
    await expect(
      executor.run("vaultio.reject_candidate", { candidate_id: CANDIDATE_UUID }, { idempotencyKey: "test:reject:blocked" }),
    ).rejects.toMatchObject({ code: "unknown_tool", decision: "deny" });
    await expect(
      executor.run(
        "vaultio.create_invitation",
        { role_id: ROLE_UUID, candidate_id: CANDIDATE_UUID, consent: { confirmed: true, basis: "call" } },
        { idempotencyKey: "test:invite:blocked" },
      ),
    ).rejects.toMatchObject({ code: "missing_scope", decision: "deny" });
    expect(env.fake.requests.length).toBe(before);

    const rows = await env.services.db.all<any>(`SELECT * FROM tool_executions ORDER BY started_at ASC, rowid ASC`);
    expect(rows.map((row) => row.status)).toEqual(["blocked", "blocked", "blocked"]);
    expect(rows.every((row) => row.attempt_count === 1)).toBe(true);
    const blockedLedger = await env.services.db.all<any>(`SELECT * FROM action_ledger WHERE action = 'tool_call_blocked'`);
    expect(blockedLedger).toHaveLength(3);
    expect(blockedLedger.every((entry) => entry.status === "denied")).toBe(true);
  });

  it("blocks an unapproved write even when the key has the write scope (no automatic approval)", async () => {
    env = await createTestEnv();
    await connectVaultio(env);
    const { client, scopes } = await env.services.integrations.clientFor(ACME_ORG_ID);
    const executor = new ToolExecutor(env.services.db, {
      organizationId: ACME_ORG_ID,
      missionId: null,
      userId: ACME_OWNER_ID,
      scopes,
      client,
    });
    const before = env.fake.requests.length;
    let caught: unknown;
    try {
      await executor.run(
        "vaultio.create_invitation",
        { role_id: ROLE_UUID, candidate_id: CANDIDATE_UUID, consent: { confirmed: true, basis: "candidate agreed by phone" } },
        { idempotencyKey: "test:invite:unapproved" },
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(PolicyError);
    expect(caught).toMatchObject({ code: "approval_required", decision: "requires_approval" });
    expect(env.fake.requests.length).toBe(before);
    const row = await env.services.db.get<any>(`SELECT * FROM tool_executions WHERE idempotency_key = 'test:invite:unapproved'`);
    expect(row.status).toBe("blocked");
    expect(tools["vaultio.create_invitation"].inputSchema.safeParse({ role_id: ROLE_UUID }).success).toBe(false);
  });
});
