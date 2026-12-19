import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ACME_OWNER_ID, ACME_ORG_ID, BETA_ORG_ID, TEST_PASSWORD, connectVaultio, createTestEnv, drainWorker, type TestEnv } from "./helpers/testEnv";
import { APPOINTMENT_ROLE_ID, TEST_API_KEY } from "./helpers/fakeVaultio";

let env: TestEnv;

afterEach(async () => {
  await env?.cleanup();
});

describe("authentication and organisations", () => {
  beforeEach(async () => {
    env = await createTestEnv();
  });

  it("serves health with security headers and exposes no public account list", async () => {
    const health = await env.json("/api/health");
    expect(health.status).toBe(200);
    expect(health.body).toMatchObject({ ok: true, service: "xeera" });
    expect(health.response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(health.response.headers.get("content-security-policy")).toContain("default-src 'self'");
    expect(health.response.headers.get("x-frame-options")).toBe("DENY");
    expect(health.response.headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");

    const accounts = await env.json("/api/demo/accounts");
    expect(accounts.status).toBe(401);
    const owner = await env.login("owner@acme.xeera.dev");
    expect((await env.json("/api/demo/accounts", { cookie: owner })).status).toBe(404);
  });

  it("rejects unauthenticated API requests without a session cookie", async () => {
    for (const path of ["/api/session", "/api/missions", "/api/conversations", "/api/approvals", "/api/ledger", "/api/integrations/vaultio"]) {
      const response = await env.json(path);
      expect(response.status).toBe(401);
      expect(response.body.error.code).toBe("unauthorized");
    }
    const badCookie = await env.json("/api/session", { headers: { Cookie: "xeera_session=not-a-real-token" } });
    expect(badCookie.status).toBe(401);
  });

  it("logs in with an HttpOnly session cookie and exposes only the active organisation", async () => {
    const response = await env.request("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "owner@acme.xeera.dev", password: TEST_PASSWORD }),
    });
    expect(response.status).toBe(200);
    const setCookie = response.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain("xeera_session=");
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Lax");
    expect(setCookie).toContain("Path=/");

    const cookie = setCookie.match(/xeera_session=[^;]+/)![0];
    const body = await response.json();
    expect(body.data.organization).toEqual({ id: ACME_ORG_ID, name: "Acme Labs" });
    expect(body.data.user.email).toBe("owner@acme.xeera.dev");
    expect(body.data.user.organizations).toHaveLength(1);
    expect(JSON.stringify(body)).not.toContain(TEST_PASSWORD);

    const session = await env.json("/api/session", { cookie });
    expect(session.status).toBe(200);
    expect(session.body.data.organization.id).toBe(ACME_ORG_ID);
  });

  it("rejects bad credentials and cross-organisation login requests", async () => {
    const wrong = await env.json("/api/auth/login", {
      method: "POST",
      body: { email: "owner@acme.xeera.dev", password: "wrong-password" },
    });
    expect(wrong.status).toBe(401);
    expect(wrong.body.error.code).toBe("invalid_credentials");

    const unknown = await env.json("/api/auth/login", {
      method: "POST",
      body: { email: "nobody@example.com", password: TEST_PASSWORD },
    });
    expect(unknown.status).toBe(401);

    const crossOrg = await env.json("/api/auth/login", {
      method: "POST",
      body: { email: "owner@acme.xeera.dev", password: TEST_PASSWORD, organization_id: BETA_ORG_ID },
    });
    expect(crossOrg.status).toBe(403);
    expect(crossOrg.body.error.code).toBe("forbidden");

    const missing = await env.json("/api/auth/login", { method: "POST", body: { email: "owner@acme.xeera.dev" } });
    expect(missing.status).toBe(400);
  });

  it("validates organisation switching against live membership and logs out cleanly", async () => {
    const sampleOwner = await env.login("owner@beta.xeera.dev");
    expect((await env.json("/api/session", { cookie: sampleOwner })).body.data.organization.id).toBe(BETA_ORG_ID);

    const forbidden = await env.json("/api/session/organization", {
      method: "POST",
      cookie: sampleOwner,
      body: { organization_id: ACME_ORG_ID },
    });
    expect(forbidden.status).toBe(403);
    expect((await env.json("/api/session", { cookie: sampleOwner })).body.data.organization.id).toBe(BETA_ORG_ID);

    const missing = await env.json("/api/session/organization", { method: "POST", cookie: sampleOwner, body: {} });
    expect(missing.status).toBe(400);

    const logout = await env.json("/api/auth/logout", { method: "POST", cookie: sampleOwner });
    expect(logout.status).toBe(200);
    expect((await env.json("/api/session", { cookie: sampleOwner })).status).toBe(401);
  });
});

describe("Vaultio connection", () => {
  beforeEach(async () => {
    env = await createTestEnv();
  });

  it("validates key format, base URL, live auth and required scopes before saving anything", async () => {
    const cookie = await env.login("owner@acme.xeera.dev");

    const badFormat = await env.json("/api/integrations/vaultio/connect", {
      method: "POST",
      cookie,
      body: { api_key: "not-a-key", base_url: env.fake.baseUrl },
    });
    expect(badFormat.status).toBe(400);
    expect(badFormat.body.error.code).toBe("invalid_api_key");

    const insecure = await env.json("/api/integrations/vaultio/connect", {
      method: "POST",
      cookie,
      body: { api_key: TEST_API_KEY, base_url: "http://example.com/api/v1" },
    });
    expect(insecure.status).toBe(400);
    expect(insecure.body.error.code).toBe("invalid_base_url");

    const wrongKey = await env.json("/api/integrations/vaultio/connect", {
      method: "POST",
      cookie,
      body: { api_key: "vltio_live_" + "ff".repeat(24), base_url: env.fake.baseUrl },
    });
    expect(wrongKey.status).toBe(422);
    expect(wrongKey.body.error.code).toBe("invalid_credentials");
    expect((await env.json("/api/integrations/vaultio", { cookie })).body.data).toBeNull();

    env.fake.state.scopes = ["roles:read", "applicants:read"];
    const missingScopes = await env.json("/api/integrations/vaultio/connect", {
      method: "POST",
      cookie,
      body: { api_key: TEST_API_KEY, base_url: env.fake.baseUrl },
    });
    expect(missingScopes.status).toBe(422);
    expect(missingScopes.body.error.code).toBe("insufficient_scopes");
    expect(missingScopes.body.error.details.missing_scopes).toEqual(["candidates:read", "evidence:read"]);
    expect((await env.json("/api/integrations/vaultio", { cookie })).body.data).toBeNull();
  });

  it("encrypts the key at rest, never returns it, and audits connect/verify/revoke", async () => {
    const cookie = await env.login("owner@acme.xeera.dev");
    const connect = await env.json("/api/integrations/vaultio/connect", {
      method: "POST",
      cookie,
      body: { api_key: TEST_API_KEY, base_url: env.fake.baseUrl },
    });
    expect(connect.status).toBe(200);
    expect(connect.body.data).toMatchObject({
      provider: "vaultio",
      status: "active",
      external_account_id: env.fake.state.organization.id,
      external_account_name: env.fake.state.organization.name,
      base_url: env.fake.baseUrl,
    });
    expect(connect.body.data.scopes).toEqual(expect.arrayContaining(["roles:read", "applicants:read", "candidates:read", "evidence:read"]));
    expect(connect.body.data.key_fingerprint).not.toContain(TEST_API_KEY.slice(18, 60));
    expect(JSON.stringify(connect.body)).not.toContain(TEST_API_KEY);

    const integrationRow = await env.services.db.get<any>(`SELECT * FROM integrations WHERE organization_id = ?`, ACME_ORG_ID)!;
    const secretRow = await env.services.db.get<any>(`SELECT * FROM integration_secrets WHERE integration_id = ?`, integrationRow.id)!;
    expect(integrationRow.credential_ref).toMatch(/^vaultio:\/\/integrations\/[0-9a-f-]+\/api-key$/);
    expect(secretRow.ciphertext).not.toContain(TEST_API_KEY);
    expect(secretRow.ciphertext).not.toContain(TEST_API_KEY.slice(11));
    expect(secretRow.ciphertext).toMatch(/^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/); // version.iv.tag.ciphertext
    const ledgerDump = JSON.stringify(await env.services.db.all<any>(`SELECT * FROM action_ledger`));
    expect(ledgerDump).not.toContain(TEST_API_KEY);

    const view = await env.json("/api/integrations/vaultio", { cookie });
    expect(view.status).toBe(200);
    expect(view.body.data.status).toBe("active");
    expect(JSON.stringify(view.body)).not.toContain("ciphertext");
    expect(JSON.stringify(view.body)).not.toContain(TEST_API_KEY);

    const roles = await env.json("/api/integrations/vaultio/roles", { cookie });
    expect(roles.status).toBe(200);
    expect(roles.body.data.map((role: any) => role.title)).toEqual(["Appointment Sitter", "Senior Sales Closer. UK Dental SaaS."]);
    const lastRolesRequest = env.fake.requests.filter((request) => request.route === "GET /roles").at(-1)!;
    expect(lastRolesRequest.headers.authorization).toBe(`Bearer ${TEST_API_KEY}`);
    expect(lastRolesRequest.headers["x-organization-id"]).toBe(env.fake.state.organization.id);

    // Ledger endpoint exposes audit metadata only, never the credential.
    const ledger = await env.json("/api/ledger", { cookie });
    expect(ledger.body.data.map((entry: any) => entry.action)).toEqual(
      expect.arrayContaining(["integration.connected", "tool_call", "tool_result"]),
    );
    expect(JSON.stringify(ledger.body)).not.toContain(TEST_API_KEY);

    // Verify works while the provider accepts the key.
    const verified = await env.json("/api/integrations/vaultio/verify", { method: "POST", cookie });
    expect(verified.status).toBe(200);
    expect(verified.body.data.status).toBe("active");
    expect(verified.body.data.last_verified_at).toBeTruthy();

    // If Vaultio starts rejecting the stored key, verify marks reauthorization_required.
    env.fake.state.expectedApiKey = "vltio_live_" + "cd".repeat(24);
    const rejected = await env.json("/api/integrations/vaultio/verify", { method: "POST", cookie });
    expect(rejected.status).toBe(409);
    expect(rejected.body.error.code).toBe("invalid_credentials");
    expect((await env.json("/api/integrations/vaultio", { cookie })).body.data.status).toBe("reauthorization_required");

    const blockedRoles = await env.json("/api/integrations/vaultio/roles", { cookie });
    expect(blockedRoles.status).toBe(409);

    // Reconnecting with a now-valid key restores the active state.
    env.fake.state.expectedApiKey = TEST_API_KEY;
    const reconnected = await env.json("/api/integrations/vaultio/connect", {
      method: "POST",
      cookie,
      body: { api_key: TEST_API_KEY, base_url: env.fake.baseUrl },
    });
    expect(reconnected.status).toBe(200);
    expect(reconnected.body.data.status).toBe("active");

    const revoked = await env.json("/api/integrations/vaultio", { method: "DELETE", cookie });
    expect(revoked.status).toBe(200);
    expect(revoked.body.data.status).toBe("revoked");
    expect((await env.services.db.get<any>(`SELECT COUNT(*) AS count FROM integration_secrets`))!.count).toBe(0);
    await expect(env.services.integrations.clientFor(ACME_ORG_ID)).rejects.toThrow(/revoked/i);

    const afterRevoke = await env.json("/api/integrations/vaultio/roles", { cookie });
    expect(afterRevoke.status).toBe(409);
    expect(afterRevoke.body.error.code).toBe("integration_revoked");
  });
});

describe("tenant isolation", () => {
  beforeEach(async () => {
    env = await createTestEnv();
  });

  it("never exposes another organisation's mission, report, approval or ledger", async () => {
    const owner = await env.login("owner@acme.xeera.dev");
    await connectVaultio(env);
    const conversation = await env.json("/api/conversations", { method: "POST", cookie: owner, body: { title: "Screening" } });
    expect(conversation.status).toBe(201);
    const conversationId = conversation.body.data.id;

    const message = await env.json(`/api/conversations/${conversationId}/messages`, {
      method: "POST",
      cookie: owner,
      body: { content: "Screen the applicants for Appointment Sitter" },
    });
    expect(message.status).toBe(200);
    expect(message.body.data.mission.status).toBe("queued");
    const missionId = message.body.data.mission.id;

    await drainWorker(env);
    const detail = await env.json(`/api/missions/${missionId}`, { cookie: owner });
    expect(detail.status).toBe(200);
    expect(detail.body.data.mission.status).toBe("completed");
    expect(detail.body.data.report.findings).toHaveLength(30);

    const approval = await env.json(`/api/missions/${missionId}/approvals`, {
      method: "POST",
      cookie: owner,
      body: { candidate_id: detail.body.data.report.findings[0].candidate_id },
    });
    expect(approval.status).toBe(201);

    const sampleOwner = await env.login("owner@beta.xeera.dev");
    expect((await env.json("/api/missions", { cookie: sampleOwner })).body.data).toEqual([]);
    expect((await env.json("/api/ledger", { cookie: sampleOwner })).body.data).toEqual([]);
    expect((await env.json("/api/approvals", { cookie: sampleOwner })).body.data).toEqual([]);
    expect((await env.json("/api/conversations", { cookie: sampleOwner })).body.data).toEqual([]);

    expect((await env.json(`/api/missions/${missionId}`, { cookie: sampleOwner })).status).toBe(404);
    expect((await env.json(`/api/missions/${missionId}/tool-executions`, { cookie: sampleOwner })).status).toBe(404);
    expect((await env.json(`/api/conversations/${conversationId}`, { cookie: sampleOwner })).status).toBe(404);
    expect((await env.json(`/api/conversations/${conversationId}/messages`, {
      method: "POST",
      cookie: sampleOwner,
      body: { content: "Show me this report" },
    })).status).toBe(404);
    expect((await env.json(`/api/missions/${missionId}/resume`, { method: "POST", cookie: sampleOwner })).status).toBe(404);
    expect((await env.json(`/api/missions/${missionId}/cancel`, { method: "POST", cookie: sampleOwner })).status).toBe(404);
    expect((await env.json(`/api/missions/${missionId}/approvals`, {
      method: "POST",
      cookie: sampleOwner,
      body: { candidate_id: detail.body.data.report.findings[0].candidate_id },
    })).status).toBe(404);
    expect((await env.json(`/api/approvals/${approval.body.data.id}/approve`, {
      method: "POST",
      cookie: sampleOwner,
      body: { consent_confirmed: true, consent_basis: "Call on 16 Dec" },
    })).status).toBe(404);
    expect((await env.json(`/api/approvals/${approval.body.data.id}/reject`, { method: "POST", cookie: sampleOwner, body: {} })).status).toBe(404);
    expect((await env.json(`/api/approvals/${approval.body.data.id}/retry`, { method: "POST", cookie: sampleOwner })).status).toBe(404);

    // Org B has no Vaultio connection of its own, even though org A does.
    const danaMission = await env.json("/api/missions", {
      method: "POST",
      cookie: sampleOwner,
      body: { role_id: APPOINTMENT_ROLE_ID },
    });
    expect(danaMission.status).toBe(409);
    expect(danaMission.body.error.code).toBe("integration_missing");

    // Even once both orgs are connected, org B cannot request org A's records.
    await connectVaultio(env, BETA_ORG_ID, "b1b2c3d4-0003-4000-8000-000000000003");
    expect((await env.json("/api/missions", { cookie: sampleOwner })).body.data).toEqual([]);
    expect((await env.json(`/api/missions/${missionId}`, { cookie: sampleOwner })).status).toBe(404);
    expect((await env.json("/api/ledger", { cookie: sampleOwner })).body.data.every((entry: any) => entry.organization_id === BETA_ORG_ID)).toBe(true);
    const danaMissionCreated = await env.json("/api/missions", {
      method: "POST",
      cookie: sampleOwner,
      body: { role_id: APPOINTMENT_ROLE_ID, conversation_id: conversationId },
    });
    expect(danaMissionCreated.status).toBe(404);
  });

  it("keeps each user's conversation private within the same organisation", async () => {
    const owner = await env.login("owner@acme.xeera.dev");
    const recruiter = await env.login("recruiter@acme.xeera.dev");
    const created = await env.json("/api/conversations", { method: "POST", cookie: owner, body: {} });
    const id = created.body.data.id;

    expect((await env.json(`/api/conversations/${id}`, { cookie: recruiter })).status).toBe(404);
    expect((await env.json(`/api/conversations/${id}/messages`, {
      method: "POST",
      cookie: recruiter,
      body: { content: "Hello" },
    })).status).toBe(404);
    expect((await env.json("/api/conversations", { cookie: recruiter })).body.data).toEqual([]);

    // Both are members of the same organisation; an org-scoped mission is visible to both.
    await connectVaultio(env);
    const mission = await env.json("/api/missions", { method: "POST", cookie: owner, body: { role_id: APPOINTMENT_ROLE_ID } });
    expect(mission.status).toBe(201);
    const seenByRecruiter = await env.json(`/api/missions/${mission.body.data.id}`, { cookie: recruiter });
    expect(seenByRecruiter.status).toBe(200);
    expect(seenByRecruiter.body.data.mission.organization_id).toBe(ACME_ORG_ID);
    expect(seenByRecruiter.body.data.mission.requested_by).toBeUndefined();
  });

  it("lets a user clear a chat and delete a conversation, but not someone else's", async () => {
    const owner = await env.login("owner@acme.xeera.dev");
    const recruiter = await env.login("recruiter@acme.xeera.dev");
    const created = await env.json("/api/conversations", { method: "POST", cookie: owner, body: {} });
    const id = created.body.data.id;
    const sent = await env.json(`/api/conversations/${id}/messages`, {
      method: "POST",
      cookie: owner,
      body: { content: "Hello there" },
    });
    expect(sent.status).toBe(200);
    const listed = await env.json("/api/conversations", { cookie: owner });
    expect(listed.body.data[0].title).toBe("Hello there");
    expect(listed.body.data[0].last_message).toBeTruthy();

    // Another user can neither clear nor delete it.
    expect((await env.json(`/api/conversations/${id}/messages`, { method: "DELETE", cookie: recruiter })).status).toBe(404);
    expect((await env.json(`/api/conversations/${id}`, { method: "DELETE", cookie: recruiter })).status).toBe(404);

    // Clearing wipes the transcript but keeps the conversation, fresh and untitled.
    const cleared = await env.json(`/api/conversations/${id}/messages`, { method: "DELETE", cookie: owner });
    expect(cleared.status).toBe(200);
    expect(cleared.body.data.messages).toEqual([]);
    expect(cleared.body.data.conversation.title).toBeNull();
    const afterClear = await env.json("/api/conversations", { cookie: owner });
    expect(afterClear.body.data).toHaveLength(1);
    expect(afterClear.body.data[0]).toMatchObject({ id, title: null, last_message: null });

    // Deleting removes the conversation itself.
    const deleted = await env.json(`/api/conversations/${id}`, { method: "DELETE", cookie: owner });
    expect(deleted.status).toBe(200);
    expect(deleted.body.data).toEqual({ id });
    expect((await env.json("/api/conversations", { cookie: owner })).body.data).toEqual([]);
    expect((await env.json(`/api/conversations/${id}`, { cookie: owner })).status).toBe(404);
  });

  it("scopes missions by organisation with the authenticated user as requester", async () => {
    await connectVaultio(env);
    const owner = await env.login("owner@acme.xeera.dev");
    const mission = await env.json("/api/missions", { method: "POST", cookie: owner, body: { role_id: APPOINTMENT_ROLE_ID } });
    expect(mission.status).toBe(201);
    const row = await env.services.db.get<any>(`SELECT * FROM missions WHERE id = ?`, mission.body.data.id);
    expect(row.organization_id).toBe(ACME_ORG_ID);
    expect(row.requested_by).toBe(ACME_OWNER_ID);
  });
});
