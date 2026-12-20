import { afterEach, describe, expect, it } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import {
  TEST_PASSWORD,
  MAYA_ID,
  ACME_ORG_ID,
  TALENT_ORG_ID,
  connectTalentVaultio,
  connectVaultio,
  createTestEnv,
  drainWorker,
  type TestEnv,
} from "./helpers/testEnv";
import {
  TALENT_API_KEY,
  TALENT_PROFILE_ID,
  TALENT_SCOPES,
  TEST_API_KEY,
} from "./helpers/fakeVaultio";
import { computeNextRunAt, describeCadence } from "../src/server/schedules/service";
void TEST_PASSWORD; void MAYA_ID; void ACME_ORG_ID;

let env: TestEnv | null = null;
let modelServer: { url: string; close: () => Promise<void> } | null = null;
afterEach(async () => {
  if (env) await env.cleanup();
  env = null;
  if (modelServer) await modelServer.close();
  modelServer = null;
});

async function startModelServer(content: string): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content } }] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

function registerTalentKey(target: TestEnv, scopes: string[] = [...TALENT_SCOPES]): void {
  target.fake.state.acceptedKeys.set(TALENT_API_KEY, { accountType: "talent", scopes });
}

async function completeIntake(target: TestEnv, cookie: string): Promise<string> {
  const conversation = await target.json("/api/conversations", { method: "POST", cookie, body: {} });
  expect(conversation.status).toBe(201);
  const id = conversation.body.data.id;
  const answers = [
    "Senior Account Executive at a SaaS company",
    "Remote in the UK",
    "Senior, 6 years of experience",
    "B2B Sales, CRM and Negotiation",
    "Remote-first company with a real product",
    "£80k, available in a month",
  ];
  for (const answer of answers) {
    const response = await target.json(`/api/conversations/${id}/messages`, {
      method: "POST",
      cookie,
      body: { content: answer },
    });
    expect(response.status).toBe(200);
  }
  return id;
}

function paramsOfAuthorizeUrl(raw: string): URLSearchParams {
  return new URL(raw).searchParams;
}

describe("account types, registration and connection validation", () => {
  it("supports company and talent workspaces with separate account types", async () => {
    env = await createTestEnv();
    expect((await env.json("/api/demo/accounts")).status).toBe(401);

    const cookie = await env.login("maya@talent.xeera.dev");
    expect((await env.json("/api/demo/accounts", { cookie })).status).toBe(404);
    const session = await env.json("/api/session", { cookie });
    expect(session.status).toBe(200);
    expect(session.body.data.account_type).toBe("talent");
    expect(session.body.data.organization).toEqual({ id: TALENT_ORG_ID, name: "Maya Chen — Talent" });

    const owner = await env.login("owner@acme.xeera.dev");
    expect((await env.json("/api/session", { cookie: owner })).body.data.account_type).toBe("company");
  });

  it("registers talent and company accounts with separate personal workspaces", async () => {
    env = await createTestEnv();
    const talent = await env.json("/api/auth/register", {
      method: "POST",
      body: { email: "new.talent@example.com", password: "correct-horse-battery", display_name: "New Talent", account_type: "talent" },
    });
    expect(talent.status).toBe(201);
    expect(talent.body.data.account_type).toBe("talent");
    expect(talent.body.data.organization.name).toBe("New Talent — Talent");
    expect(talent.response.headers.get("set-cookie")).toContain("xeera_session=");
    const talentCookie = talent.response.headers.get("set-cookie")!.match(/xeera_session=[^;]+/)![0];
    expect((await env.json("/api/talent/profile", { cookie: talentCookie })).body.data.step).toBe("intake");

    const company = await env.json("/api/auth/register", {
      method: "POST",
      body: { email: "owner@example.com", password: "correct-horse-battery", display_name: "Owner", account_type: "company", company_name: "Example Co" },
    });
    expect(company.status).toBe(201);
    expect(company.body.data.account_type).toBe("company");
    expect(company.body.data.organization.name).toBe("Example Co");

    const missingCompany = await env.json("/api/auth/register", {
      method: "POST",
      body: { email: "owner2@example.com", password: "correct-horse-battery", display_name: "Owner", account_type: "company" },
    });
    expect(missingCompany.status).toBe(400);

    const duplicate = await env.json("/api/auth/register", {
      method: "POST",
      body: { email: "new.talent@example.com", password: "correct-horse-battery", display_name: "Dup", account_type: "talent" },
    });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.error.code).toBe("email_taken");

    const weak = await env.json("/api/auth/register", {
      method: "POST",
      body: { email: "weak@example.com", password: "short", display_name: "Weak", account_type: "talent" },
    });
    expect(weak.status).toBe(400);

    // Sessions still work after registration.
    const login = await env.json("/api/auth/login", { method: "POST", body: { email: "new.talent@example.com", password: "correct-horse-battery" } });
    expect(login.status).toBe(200);
  });

  it("keeps company and talent routes on their own account types", async () => {
    env = await createTestEnv();
    const maya = await env.login("maya@talent.xeera.dev");
    const owner = await env.login("owner@acme.xeera.dev");

    expect((await env.json("/api/talent/profile", { cookie: owner })).status).toBe(403);
    expect((await env.json("/api/missions", { method: "POST", cookie: maya, body: { role_id: "20000000-0000-4000-8000-000000000001" } })).body.error.code).toBe("company_account_required");
    expect((await env.json("/api/integrations/vaultio/roles", { cookie: maya })).body.error.code).toBe("company_account_required");
  });

  it("rejects keys for the wrong account type and keys missing talent scopes", async () => {
    env = await createTestEnv();
    registerTalentKey(env);
    const owner = await env.login("owner@acme.xeera.dev");
    const maya = await env.login("maya@talent.xeera.dev");

    // Company workspace + talent key.
    const companyWithTalentKey = await env.json("/api/integrations/vaultio/connect", {
      method: "POST",
      cookie: owner,
      body: { api_key: TALENT_API_KEY, base_url: env.fake.baseUrl },
    });
    expect(companyWithTalentKey.status).toBe(422);
    expect(companyWithTalentKey.body.error.code).toBe("account_type_mismatch");
    expect((await env.json("/api/integrations/vaultio", { cookie: owner })).body.data).toBeNull();

    // Talent workspace + company key.
    const talentWithOrgKey = await env.json("/api/integrations/vaultio/connect", {
      method: "POST",
      cookie: maya,
      body: { api_key: TEST_API_KEY, base_url: env.fake.baseUrl },
    });
    expect(talentWithOrgKey.status).toBe(422);
    expect(talentWithOrgKey.body.error.code).toBe("account_type_mismatch");
    expect((await env.json("/api/integrations/vaultio", { cookie: maya })).body.data).toBeNull();

    // Talent key with incomplete scopes.
    registerTalentKey(env, ["talent:profile:read"]);
    const partial = await env.json("/api/integrations/vaultio/connect", {
      method: "POST",
      cookie: maya,
      body: { api_key: TALENT_API_KEY, base_url: env.fake.baseUrl },
    });
    expect(partial.status).toBe(422);
    expect(partial.body.error.code).toBe("insufficient_scopes");
    expect(partial.body.error.details.missing_scopes).toEqual(["talent:evidence:read", "talent:jobs:read"]);

    // Full talent key connects and never returns the secret.
    registerTalentKey(env);
    const connected = await env.json("/api/integrations/vaultio/connect", {
      method: "POST",
      cookie: maya,
      body: { api_key: TALENT_API_KEY, base_url: env.fake.baseUrl },
    });
    expect(connected.status).toBe(200);
    expect(connected.body.data).toMatchObject({
      provider: "vaultio",
      account_type: "talent",
      status: "active",
      external_account_id: TALENT_PROFILE_ID,
      external_account_name: "Maya Chen",
    });
    expect(connected.body.data.scopes).toEqual([...TALENT_SCOPES]);
    expect(JSON.stringify(connected.body)).not.toContain(TALENT_API_KEY);
    const row = await env.services.db.get<any>(`SELECT * FROM integrations WHERE organization_id = ?`, TALENT_ORG_ID);
    expect(row.account_type).toBe("talent");
  });

  it("reports reauthorization_required when Vaultio rejects the stored talent key", async () => {
    env = await createTestEnv();
    registerTalentKey(env);
    await connectTalentVaultio(env);
    const maya = await env.login("maya@talent.xeera.dev");
    env.fake.state.acceptedKeys.delete(TALENT_API_KEY);
    const verified = await env.json("/api/integrations/vaultio/verify", { method: "POST", cookie: maya });
    expect(verified.status).toBe(409);
    expect(verified.body.error.code).toBe("invalid_credentials");
    const view = await env.json("/api/integrations/vaultio", { cookie: maya });
    expect(view.body.data.status).toBe("reauthorization_required");
    expect((await env.json("/api/talent/report", { method: "POST", cookie: maya })).body.error.code).toBe("reauthorization_required");
  });
});

describe("Connect Vaultio via OAuth-style PKCE", () => {
  it("completes a company connection through start → Vaultio consent → callback → token exchange", async () => {
    env = await createTestEnv();
    const owner = await env.login("owner@acme.xeera.dev");
    const start = await env.json("/api/integrations/vaultio/oauth/start", { method: "POST", cookie: owner, body: {} });
    expect(start.status).toBe(200);
    expect(start.body.data.account_type).toBe("company");
    const authorize = paramsOfAuthorizeUrl(start.body.data.authorize_url);
    expect(start.body.data.authorize_url.startsWith(env.fake.authorizeUrl)).toBe(true);
    expect(authorize.get("client_id")).toBe("xeera");
    expect(authorize.get("response_type")).toBe("code");
    expect(authorize.get("code_challenge_method")).toBe("S256");
    expect(authorize.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(authorize.get("redirect_uri")).toBe("http://localhost:8787/api/integrations/vaultio/oauth/callback");
    expect(authorize.get("scope")).toContain("roles:read");
    const state = authorize.get("state")!;
    expect(state.length).toBeGreaterThan(20);

    // The state row stores a hash + encrypted verifier, never the raw state/verifier.
    const stateRow = await env.services.db.get<any>(`SELECT * FROM integration_oauth_states`);
    expect(stateRow.state_hash).not.toBe(state);
    expect(stateRow.verifier_ciphertext).toMatch(/^v1\./);
    expect(JSON.stringify(stateRow)).not.toContain(state);

    const issued = env.fake.issueOAuthCode({
      codeChallenge: authorize.get("code_challenge")!,
      redirectUri: authorize.get("redirect_uri")!,
      accountType: "organization",
    });
    const callback = await env.request(`/api/integrations/vaultio/oauth/callback?code=${issued.code}&state=${encodeURIComponent(state)}`);
    expect(callback.status).toBe(302);
    expect(callback.headers.get("location")).toBe("http://localhost:8787/?vaultio=connected&account_type=company");

    const view = await env.json("/api/integrations/vaultio", { cookie: owner });
    expect(view.body.data).toMatchObject({ status: "active", account_type: "company", external_account_id: env.fake.state.organization.id });
    expect((await env.services.db.get<any>(`SELECT COUNT(*) AS count FROM integration_oauth_states`))!.count).toBe(0);
    // Token exchange actually went through the fake token endpoint with PKCE.
    const tokenRequest = env.fake.requests.find((request) => request.route === "POST /oauth/token")!;
    expect(tokenRequest.body).toMatchObject({ grant_type: "authorization_code", client_id: "xeera", redirect_uri: authorize.get("redirect_uri") });
    expect(typeof tokenRequest.body.code_verifier).toBe("string");
    expect(JSON.stringify(tokenRequest.body)).not.toContain(issued.accessToken);
    // The issued key is stored encrypted and the company can use it.
    const roles = await env.json("/api/integrations/vaultio/roles", { cookie: owner });
    expect(roles.status).toBe(200);
    expect(roles.body.data).toHaveLength(2);
    const ledger = await env.json("/api/ledger", { cookie: owner });
    expect(ledger.body.data.map((entry: any) => entry.action)).toEqual(expect.arrayContaining(["integration.oauth_started", "integration.connected", "integration.oauth_connected"]));

    // The callback is one-time: replaying the same state fails and changes nothing.
    const replay = await env.request(`/api/integrations/vaultio/oauth/callback?code=${issued.code}&state=${encodeURIComponent(state)}`);
    expect(replay.status).toBe(302);
    expect(replay.headers.get("location")).toBe("http://localhost:8787/?vaultio=error&reason=invalid_state");
  });

  it("connects a talent workspace with talent-only scopes and handles deny/expiry/token failure", async () => {
    env = await createTestEnv();
    const maya = await env.login("maya@talent.xeera.dev");

    const start = await env.json("/api/integrations/vaultio/oauth/start", { method: "POST", cookie: maya, body: {} });
    expect(start.status).toBe(200);
    expect(start.body.data.account_type).toBe("talent");
    const authorize = paramsOfAuthorizeUrl(start.body.data.authorize_url);
    expect(authorize.get("scope")!.split(" ").sort()).toEqual([...TALENT_SCOPES].sort());
    const issued = env.fake.issueOAuthCode({
      codeChallenge: authorize.get("code_challenge")!,
      redirectUri: authorize.get("redirect_uri")!,
      accountType: "talent",
    });
    const callback = await env.request(`/api/integrations/vaultio/oauth/callback?code=${issued.code}&state=${encodeURIComponent(authorize.get("state")!)}`);
    expect(callback.status).toBe(302);
    expect(callback.headers.get("location")).toBe("http://localhost:8787/?vaultio=connected&account_type=talent");
    const view = await env.json("/api/integrations/vaultio", { cookie: maya });
    expect(view.body.data).toMatchObject({ status: "active", account_type: "talent", external_account_id: TALENT_PROFILE_ID, external_account_name: "Maya Chen" });
    expect(view.body.data.scopes).toEqual([...TALENT_SCOPES]);

    // Deny.
    const startDeny = await env.json("/api/integrations/vaultio/oauth/start", { method: "POST", cookie: maya, body: {} });
    const denyParams = paramsOfAuthorizeUrl(startDeny.body.data.authorize_url);
    const denied = await env.request(`/api/integrations/vaultio/oauth/callback?error=access_denied&state=${encodeURIComponent(denyParams.get("state")!)}`);
    expect(denied.headers.get("location")).toBe("http://localhost:8787/?vaultio=error&reason=access_denied");

    // Expired state.
    const startExpired = await env.json("/api/integrations/vaultio/oauth/start", { method: "POST", cookie: maya, body: {} });
    const expiredParams = paramsOfAuthorizeUrl(startExpired.body.data.authorize_url);
    await env.services.db.run(`UPDATE integration_oauth_states SET expires_at = ?`, new Date(Date.now() - 1000).toISOString());
    const expired = await env.request(`/api/integrations/vaultio/oauth/callback?code=abc&state=${encodeURIComponent(expiredParams.get("state")!)}`);
    expect(expired.headers.get("location")).toBe("http://localhost:8787/?vaultio=error&reason=state_expired");

    // Token exchange failure leaves the previous connection intact.
    const startFail = await env.json("/api/integrations/vaultio/oauth/start", { method: "POST", cookie: maya, body: {} });
    const failParams = paramsOfAuthorizeUrl(startFail.body.data.authorize_url);
    const issuedFail = env.fake.issueOAuthCode({
      codeChallenge: failParams.get("code_challenge")!,
      redirectUri: failParams.get("redirect_uri")!,
      accountType: "talent",
    });
    env.fake.failNext("POST /oauth/token", 500);
    const failed = await env.request(`/api/integrations/vaultio/oauth/callback?code=${issuedFail.code}&state=${encodeURIComponent(failParams.get("state")!)}`);
    expect(failed.headers.get("location")).toBe("http://localhost:8787/?vaultio=error&reason=token_exchange_failed");
    expect((await env.json("/api/integrations/vaultio", { cookie: maya })).body.data.status).toBe("active");

    // Missing state.
    const missing = await env.request(`/api/integrations/vaultio/oauth/callback?code=abc`);
    expect(missing.headers.get("location")).toBe("http://localhost:8787/?vaultio=error&reason=invalid_state");
  });
});

describe("talent flow through chat", () => {
  it("runs intake → connect → verified report → jobs → research → pitch → approval → export", async () => {
    env = await createTestEnv();
    registerTalentKey(env);
    const maya = await env.login("maya@talent.xeera.dev");
    const conversation = await env.json("/api/conversations", { method: "POST", cookie: maya, body: {} });
    const conversationId = conversation.body.data.id;

    // Greeting during intake does not get saved as an answer.
    const hello = await env.json(`/api/conversations/${conversationId}/messages`, { method: "POST", cookie: maya, body: { content: "Hello" } });
    expect(hello.status).toBe(200);
    expect(hello.body.data.messages.at(-1).content).toMatch(/What role are you looking for/i);
    expect(hello.body.data.messages.at(-1).metadata.cards[0]).toMatchObject({ type: "intake_progress", answered: 0, total: 6, next_field: "desired_role" });

    const answers = [
      "Senior Account Executive at a SaaS company",
      "Remote in the UK",
      "Senior, 6 years of experience",
      "B2B Sales, CRM and Negotiation",
      "Remote-first company with a real product",
      "£80k, available in a month",
    ];
    let last: any = null;
    for (let i = 0; i < answers.length; i++) {
      const response = await env.json(`/api/conversations/${conversationId}/messages`, { method: "POST", cookie: maya, body: { content: answers[i] } });
      expect(response.status).toBe(200);
      last = response.body.data.messages.at(-1);
      if (i < answers.length - 1) {
        expect(last.metadata.cards[0]).toMatchObject({ type: "intake_progress", answered: i + 1, next_field: expect.any(String) });
      }
    }
    // Intake complete → connect prompt with a connect card.
    expect(last.content).toMatch(/connect your vaultio talent account/i);
    expect(last.metadata.cards.map((card: any) => card.type)).toEqual(["intake_progress", "connect_vaultio"]);
    expect(last.metadata.actions).toEqual([expect.objectContaining({ kind: "connect" })]);
    let profile = await env.json("/api/talent/profile", { cookie: maya });
    expect(profile.body.data.step).toBe("connect");
    expect(profile.body.data.intake.desired_role).toBe(answers[0]);

    // Still unconnected: any request asks to connect, never calls Vaultio.
    const beforeConnect = await env.json(`/api/conversations/${conversationId}/messages`, { method: "POST", cookie: maya, body: { content: "find jobs" } });
    expect(beforeConnect.body.data.messages.at(-1).metadata.cards[0].type).toBe("connect_vaultio");
    expect(env.fake.requests).toHaveLength(0);

    // Connect with a talent key.
    await connectTalentVaultio(env);
    const refresh = await env.json(`/api/conversations/${conversationId}/messages`, { method: "POST", cookie: maya, body: { content: "refresh my report" } });
    expect(refresh.status).toBe(200);
    const reportMessage = refresh.body.data.messages.at(-1);
    expect(reportMessage.content).toMatch(/Proven \(1\):.*B2B Sales/);
    expect(reportMessage.content).toMatch(/Partial \(1\):.*CRM/);
    expect(reportMessage.content).toMatch(/Not yet verified/i);
    const reportCard = reportMessage.metadata.cards.find((card: any) => card.type === "verification_report");
    expect(reportCard).toBeTruthy();
    const report = reportCard.report;
    expect(report.verified_skills).toEqual(expect.arrayContaining([
      expect.objectContaining({ skill: "B2B Sales", status: "proven" }),
      expect.objectContaining({ skill: "CRM", status: "partial" }),
      expect.objectContaining({ skill: "Negotiation", status: "not_assessed" }),
    ]));
    expect(report.gaps).toEqual(expect.arrayContaining([
      expect.objectContaining({ skill: "Pipeline Management", status: "not_shown" }),
    ]));
    expect(report.gaps.every((gap: any) => gap.status !== "proven")).toBe(true);
    // The fixture profile is complete and GitHub is connected, so the guidance
    // links to assessments and jobs (and nothing is invented for the rest).
    expect(report.verification_steps.map((step: any) => step.url)).toEqual(expect.arrayContaining([
      "https://vaultio.tech/vaultio-verified",
      "https://vaultio.tech/jobs",
    ]));
    expect(report.verification_steps.every((step: any) => step.url.startsWith("https://vaultio.tech/"))).toBe(true);
    expect(report.assessment_checks).toEqual(expect.arrayContaining([
      expect.objectContaining({ status: "completed", overall_score: 88, expired: false }),
      expect.objectContaining({ status: "in_progress", summary: expect.stringMatching(/Not completed yet/i) }),
    ]));
    expect(report.online_presence).toMatchObject({ github_connected: true, github_username: "mayachen" });
    expect(report.notices.join(" ")).toMatch(/never proof of inability/i);
    expect(profile = await env.json("/api/talent/profile", { cookie: maya })).toBeTruthy();
    expect(profile.body.data.step).toBe("jobs");

    // Talent tool calls go through the typed executor without an org header.
    const talentCalls = env.fake.requests.filter((request) => request.route === "GET /talent/profile" || request.route === "GET /talent/evidence");
    expect(talentCalls.length).toBeGreaterThanOrEqual(2);
    for (const call of talentCalls) expect(call.headers["x-organization-id"]).toBeUndefined();
    const toolNames = (await env.services.db.all<any>(`SELECT DISTINCT tool_name FROM tool_executions WHERE organization_id = ?`, TALENT_ORG_ID))!.map((row) => row.tool_name);
    expect(toolNames).toEqual(expect.arrayContaining(["vaultio.talent_profile", "vaultio.talent_evidence"]));

    // Jobs: Xeera first asks which source to scan, then scans only the chosen one.
    const scopeQuestion = await env.json(`/api/conversations/${conversationId}/messages`, { method: "POST", cookie: maya, body: { content: "find jobs" } });
    const scopeMessage = scopeQuestion.body.data.messages.at(-1);
    expect(scopeMessage.content).toMatch(/where do you want me to look/i);
    expect(scopeMessage.metadata.actions).toEqual([
      expect.objectContaining({ kind: "source_jobs", job_scope: "vaultio" }),
      expect.objectContaining({ kind: "source_jobs", job_scope: "web" }),
    ]);
    const jobsResponse = await env.json(`/api/conversations/${conversationId}/messages`, {
      method: "POST",
      cookie: maya,
      body: { content: "Vaultio jobs", action: "source_jobs", job_scope: "vaultio" },
    });
    const jobsMessage = jobsResponse.body.data.messages.at(-1);
    const jobsCard = jobsMessage.metadata.cards.find((card: any) => card.type === "jobs");
    expect(jobsCard).toBeTruthy();
    expect(jobsCard.run).toMatchObject({
      scope: "vaultio",
      searched_web: false,
      web_status: "skipped",
      vaultio_match_count: 1,
      vaultio_external_count: 1,
      web_count: 0,
    });
    expect(jobsCard.run.jobs).toHaveLength(2);
    expect(jobsCard.run.jobs[0]).toMatchObject({ source: "vaultio_match", confidence: "vaultio_recommended", title: "Senior Account Executive" });
    expect(jobsCard.run.jobs[1]).toMatchObject({ source: "vaultio_external_cache", confidence: "vaultio_cache_keyword_ranked", company: "BrightSmile Software" });
    expect(jobsMessage.content).toMatch(/Vaultio matches: 1 found/);
    expect(jobsMessage.content).toMatch(/Vaultio cached listings: 1 found/);
    expect(jobsMessage.metadata.actions.every((action: any) => action.kind === "research_job" && action.job_id)).toBe(true);

    // Research the Vaultio match (job 0).
    const firstJobId = jobsCard.run.jobs[0].id;
    const researchResponse = await env.json(`/api/conversations/${conversationId}/messages`, {
      method: "POST",
      cookie: maya,
      body: { content: "Research this job", action: "research_job", job_id: firstJobId },
    });
    const researchMessage = researchResponse.body.data.messages.at(-1);
    const researchCard = researchMessage.metadata.cards.find((card: any) => card.type === "company_research");
    expect(researchCard).toBeTruthy();
    const research = researchCard.report;
    expect(research.web_research_status).toBe("not_configured");
    expect(research.search_provider).toBe("none");
    expect(research.job.title).toBe("Senior Account Executive");
    const listingCitation = research.citations.find((citation: any) => citation.source_kind === "vaultio_job_listing");
    expect(listingCitation).toBeTruthy();
    expect(listingCitation.url).toContain("vaultio.tech/jobs/");
    expect(research.job.job_description).toContain(listingCitation.quote);
    expect(research.sections.length).toBeGreaterThanOrEqual(1);
    for (const section of research.sections) {
      for (const claim of section.claims) {
        expect(claim.citation_ids.length).toBeGreaterThan(0);
        for (const id of claim.citation_ids) {
          const citation = research.citations.find((item: any) => item.id === id);
          expect(citation).toBeTruthy();
          expect(citation.url).toBeTruthy();
          expect(citation.quote).toBeTruthy();
          expect(citation.fetched_at).toBeTruthy();
        }
      }
    }
    expect(research.solution_angle.evidence_basis).toEqual(expect.arrayContaining([
      expect.objectContaining({ skill: "B2B Sales", status: "proven" }),
      expect.objectContaining({ skill: "CRM", status: "partial" }),
    ]));
    expect(research.solution_angle.summary).toMatch(/Vaultio-verified B2B Sales/);
    expect(research.solution_angle.summary).toMatch(/partial evidence/i);
    expect(research.solution_angle.summary).toMatch(/Do not claim/i);
    expect(research.solution_angle.job_needs.length).toBeGreaterThan(0);
    expect(research.solution_angle.job_needs[0].citation_id).toBe(listingCitation.id);
    expect(research.solution_angle.cautions.join(" ")).toMatch(/Web research provider is not configured/i);
    expect(research.unknowns.join(" ")).toMatch(/not verified/i);

    // Draft pitch.
    const pitchResponse = await env.json(`/api/conversations/${conversationId}/messages`, { method: "POST", cookie: maya, body: { content: "draft my pitch" } });
    const pitchMessage = pitchResponse.body.data.messages.at(-1);
    expect(pitchMessage.content).toMatch(/draft ready, not sent by Xeera/i);
    const pitchCard = pitchMessage.metadata.cards.find((card: any) => card.type === "pitch");
    expect(pitchCard).toBeTruthy();
    const pitch = pitchCard.pitch;
    expect(pitch).toMatchObject({
      status: "draft",
      delivery: "draft_ready_not_sent",
      sent_by_xeera: false,
      job: expect.objectContaining({ title: "Senior Account Executive" }),
    });
    expect(pitch.delivery_note).toMatch(/not sent by Xeera/i);
    expect(pitch.body).toContain("B2B Sales — proven by Vaultio Verified assessment");
    expect(pitch.body).toContain("CRM — partial evidence — not yet fully verified");
    // The email body is clean (no URLs, caveats or "not sent" notes); grounding lives on the draft.
    expect(pitch.body).not.toContain(listingCitation.url);
    expect(pitch.body).not.toMatch(/Xeera has not sent this pitch/i);
    expect(pitch.citations_used.some((citation: any) => citation.url === listingCitation.url)).toBe(true);
    expect(pitch.problem).toBeTruthy();
    expect(pitch.approach).toBeTruthy();
    // The Vaultio Verified profile is attached: link footer in the email + structured attachment on the draft.
    expect(pitch.attachment).toMatchObject({
      kind: "vaultio_verified_profile",
      url: "https://vaultio.tech/v/maya-chen",
      name: "Maya Chen",
      headline: "Account Executive",
      verified_skills: [expect.objectContaining({ skill: "B2B Sales", score: 88, grade: "A" })],
      partial_skills: ["CRM"],
    });
    expect(pitch.body).toContain("Vaultio Verified profile: https://vaultio.tech/v/maya-chen");
    expect(pitch.body).toContain("Verified on Vaultio: B2B Sales — 88/100, grade A");
    expect(pitch.evidence_used.map((item: any) => item.skill)).toEqual(["B2B Sales", "CRM"]);
    expect(pitch.citations_used.length).toBeGreaterThan(0);

    // Export is blocked until the talent approves.
    const earlyExport = await env.json(`/api/talent/pitches/${pitch.id}/export?format=text`, { cookie: maya });
    expect(earlyExport.status).toBe(409);
    expect(earlyExport.body.error.code).toBe("pitch_not_approved");

    // Request changes in chat, then approve in chat.
    const changes = await env.json(`/api/conversations/${conversationId}/messages`, { method: "POST", cookie: maya, body: { content: "changes: make it shorter and warmer" } });
    const changedCard = changes.body.data.messages.at(-1).metadata.cards.find((card: any) => card.type === "pitch");
    expect(changedCard.pitch.status).toBe("changes_requested");
    expect(changedCard.pitch.feedback).toBe("make it shorter and warmer");
    expect(changes.body.data.messages.at(-1).content).toMatch(/not sent by Xeera|not sent by Xeera/i);

    const approved = await env.json(`/api/conversations/${conversationId}/messages`, { method: "POST", cookie: maya, body: { content: "approve" } });
    const approvedMessage = approved.body.data.messages.at(-1);
    expect(approvedMessage.content).toMatch(/Approved — \*\*draft ready, not sent by Xeera\*\*/i);
    const approvedCard = approvedMessage.metadata.cards.find((card: any) => card.type === "pitch");
    expect(approvedCard.pitch.status).toBe("approved");
    expect(approvedCard.pitch.sent_by_xeera).toBe(false);
    expect(approvedCard.pitch.approved_at).toBeTruthy();

    // Exports after approval.
    const textExport = await env.json(`/api/talent/pitches/${pitch.id}/export?format=text`, { cookie: maya });
    expect(textExport.status).toBe(200);
    expect(textExport.body.data).toMatchObject({ format: "text", delivery: "draft_ready_not_sent", sent_by_xeera: false });
    expect(textExport.body.data.content).toMatch(/^Subject: Application for Senior Account Executive/);
    expect(textExport.body.data.content).not.toMatch(/not sent by Xeera/i);
    expect(textExport.body.data.delivery_note).toMatch(/not sent by Xeera/i);
    expect(textExport.body.data.filename).toMatch(/^xeera-pitch-.*\.txt$/);

    const markdownExport = await env.json(`/api/talent/pitches/${pitch.id}/export?format=markdown`, { cookie: maya });
    expect(markdownExport.body.data.content).toMatch(/^# Application for Senior Account Executive/);
    const jsonExport = await env.json(`/api/talent/pitches/${pitch.id}/export?format=json`, { cookie: maya });
    expect(JSON.parse(jsonExport.body.data.content)).toMatchObject({ delivery: "draft_ready_not_sent", sent_by_xeera: false, subject: pitch.subject });
    const mailtoExport = await env.json(`/api/talent/pitches/${pitch.id}/export?format=mailto`, { cookie: maya });
    expect(mailtoExport.body.data.mailto_url).toMatch(/^mailto:\?subject=/);
    expect(mailtoExport.body.data.content).toBe(mailtoExport.body.data.mailto_url);
    expect((await env.json(`/api/talent/pitches/${pitch.id}/export?format=pdf`, { cookie: maya })).status).toBe(400);

    // Approval and export are in the ledger; nothing claims Xeera sent anything.
    const ledger = await env.json("/api/ledger", { cookie: maya });
    const actions = ledger.body.data.map((entry: any) => entry.action);
    expect(actions).toEqual(expect.arrayContaining(["pitch.approved", "pitch.changes_requested", "pitch.exported"]));
    expect(JSON.stringify(ledger.body.data)).not.toContain(TALENT_API_KEY);

    // The pitch was never marked "sent".
    const pitchRow = await env.services.db.get<any>(`SELECT status, draft FROM pitch_drafts WHERE id = ?`, pitch.id);
    expect(pitchRow.status).toBe("approved");
    expect(JSON.parse(pitchRow.draft).sent_by_xeera).toBe(false);

    // Final step is "ready" and the computer snapshot reflects real counts.
    profile = await env.json("/api/talent/profile", { cookie: maya });
    expect(profile.body.data.step).toBe("ready");
    const computer = await env.json("/api/computer", { cookie: maya });
    expect(computer.status).toBe(200);
    expect(computer.body.data.account_type).toBe("talent");
    expect(computer.body.data.counts).toMatchObject({ research_reports: 1, sourced_jobs: 2, conversations: 1, missions: 0, pending_approvals: 0 });
    expect(computer.body.data.counts.pitches).toBe(1);
    expect(computer.body.data.activity.map((event: any) => event.kind)).toEqual(expect.arrayContaining([
      "talent.intake_completed",
      "talent.report_generated",
      "talent.jobs_sourced",
      "talent.research_completed",
      "talent.pitch_drafted",
      "talent.pitch_approved",
    ]));
    expect(computer.body.data.integration).toMatchObject({ account_type: "talent", status: "active" });
  });

  it("answers a plain greeting or casual comment without dumping workflow cards", async () => {
    modelServer = await startModelServer("Hey — what's on your mind?");
    env = await createTestEnv({
      config: {
        model: { provider: "openai-compatible", apiKey: "test-key", baseUrl: modelServer.url, name: "test-model", timeoutMs: 3000 },
      },
    });
    registerTalentKey(env);
    const maya = await env.login("maya@talent.xeera.dev");
    await connectTalentVaultio(env);

    // A greeting during intake is conversation, not a feature tour or a card.
    const fresh = await env.json("/api/conversations", { method: "POST", cookie: maya, body: {} });
    const early = await env.json(`/api/conversations/${fresh.body.data.id}/messages`, {
      method: "POST",
      cookie: maya,
      body: { content: "hey" },
    });
    expect(early.status).toBe(200);
    expect(early.body.data.messages.at(-1).content).toBe("Hey — what's on your mind?");
    expect(early.body.data.messages.at(-1).metadata.cards ?? []).toEqual([]);
    expect(early.body.data.messages.at(-1).metadata.actions ?? []).toEqual([]);

    const conversationId = await completeIntake(env, maya);

    // Get to the exact state from the bug report: jobs sourced, company
    // researched, no pitch yet (the flow is parked on the pitch step).
    const jobsResponse = await env.json(`/api/conversations/${conversationId}/messages`, {
      method: "POST",
      cookie: maya,
      body: { content: "find jobs", action: "source_jobs", job_scope: "vaultio" },
    });
    const jobsMessage = jobsResponse.body.data.messages.at(-1);
    const jobsCard = jobsMessage.metadata.cards.find((card: any) => card.type === "jobs");
    expect(jobsCard).toBeTruthy();
    const jobId = jobsCard.run.jobs[0].id;
    const research = await env.json(`/api/conversations/${conversationId}/messages`, {
      method: "POST",
      cookie: maya,
      body: { content: "Research this job", action: "research_job", job_id: jobId },
    });
    expect(research.status).toBe(200);
    const countResearch = async () => (await env!.services.db.get<any>(`SELECT COUNT(*) AS count FROM research_reports WHERE organization_id = ?`, TALENT_ORG_ID)).count;
    const before = await countResearch();

    // "hey" is just a greeting: a short human reply, no cards, no action chips,
    // and no new research run.
    const greeting = await env.json(`/api/conversations/${conversationId}/messages`, {
      method: "POST",
      cookie: maya,
      body: { content: "hey" },
    });
    expect(greeting.status).toBe(200);
    const greetingMessage = greeting.body.data.messages.at(-1);
    expect(greetingMessage.content).toBe("Hey — what's on your mind?");
    expect(greetingMessage.metadata.cards ?? []).toEqual([]);
    expect(greetingMessage.metadata.actions ?? []).toEqual([]);
    expect(await countResearch()).toBe(before);

    // Casual phrasing containing "look into" must not hijack a research run.
    const casual = await env.json(`/api/conversations/${conversationId}/messages`, {
      method: "POST",
      cookie: maya,
      body: { content: "I'll look into it later, just thinking out loud" },
    });
    expect(casual.status).toBe(200);
    expect(casual.body.data.messages.at(-1).metadata.cards ?? []).toEqual([]);
    expect(casual.body.data.messages.at(-1).metadata.actions ?? []).toEqual([]);
    expect(await countResearch()).toBe(before);
  });

  it("auto-continues the next step on short replies and can research the cached external job", async () => {
    env = await createTestEnv();
    registerTalentKey(env);
    const maya = await env.login("maya@talent.xeera.dev");
    await connectTalentVaultio(env);
    const conversationId = await completeIntake(env, maya);

    // Intake done and already connected → report generated immediately.
    const afterIntake = await env.json(`/api/conversations/${conversationId}`, { cookie: maya });
    const last = afterIntake.body.data.messages.at(-1);
    expect(last.metadata.cards.some((card: any) => card.type === "verification_report")).toBe(true);

    const next = await env.json(`/api/conversations/${conversationId}/messages`, { method: "POST", cookie: maya, body: { content: "next" } });
    expect(next.body.data.messages.at(-1).content).toMatch(/where do you want me to look/i);
    const sourced = await env.json(`/api/conversations/${conversationId}/messages`, {
      method: "POST",
      cookie: maya,
      body: { content: "Vaultio jobs", action: "source_jobs", job_scope: "vaultio" },
    });
    const jobsCard = sourced.body.data.messages.at(-1).metadata.cards.find((card: any) => card.type === "jobs");
    expect(jobsCard).toBeTruthy();
    const externalJob = jobsCard.run.jobs.find((job: any) => job.source === "vaultio_external_cache");

    const research = await env.json(`/api/conversations/${conversationId}/messages`, {
      method: "POST",
      cookie: maya,
      body: { content: "research BrightSmile", job_id: externalJob.id },
    });
    const researchCard = research.body.data.messages.at(-1).metadata.cards.find((card: any) => card.type === "company_research");
    expect(researchCard.report.job.company).toBe("BrightSmile Software");
    expect(researchCard.report.job.source).toBe("vaultio_external_cache");

    // Latest endpoints return the persisted artifacts.
    const latestJobs = await env.json("/api/talent/jobs", { cookie: maya });
    expect(latestJobs.body.data.jobs).toHaveLength(2);
    const researchList = await env.json("/api/talent/research", { cookie: maya });
    expect(researchList.body.data).toHaveLength(1);
    const researchDetail = await env.json(`/api/talent/research/${researchCard.report.id}`, { cookie: maya });
    expect(researchDetail.body.data.id).toBe(researchCard.report.id);
    const pitchesBefore = await env.json("/api/talent/pitches", { cookie: maya });
    expect(pitchesBefore.body.data).toEqual([]);
    const drafted = await env.json(`/api/conversations/${conversationId}/messages`, { method: "POST", cookie: maya, body: { content: "write my cover letter" } });
    expect(drafted.body.data.messages.at(-1).metadata.cards[0].type).toBe("pitch");
  });

  it("understands natural job requests and a plain yes to an offered matching search", async () => {
    modelServer = await startModelServer("Want me to run the matching search on that now?");
    env = await createTestEnv({
      config: {
        model: { provider: "openai-compatible", apiKey: "test-key", baseUrl: modelServer.url, name: "test-model", timeoutMs: 3000 },
      },
    });
    registerTalentKey(env);
    const maya = await env.login("maya@talent.xeera.dev");
    await connectTalentVaultio(env);
    const conversationId = await completeIntake(env, maya);

    // Natural phrasings all mean "find me jobs" — ask the source question with chips.
    for (const phrase of ["find matching jobs", "find companies matching my skills"]) {
      const response = await env.json(`/api/conversations/${conversationId}/messages`, {
        method: "POST",
        cookie: maya,
        body: { content: phrase },
      });
      expect(response.status).toBe(200);
      const message = response.body.data.messages.at(-1);
      expect(message.metadata.job_scope_prompt).toBe(true);
      expect(message.metadata.actions).toEqual([
        expect.objectContaining({ kind: "source_jobs", job_scope: "vaultio" }),
        expect.objectContaining({ kind: "source_jobs", job_scope: "web" }),
      ]);
    }

    // "alright just find tho" skips the source question and scans right away.
    const impatient = await env.json(`/api/conversations/${conversationId}/messages`, {
      method: "POST",
      cookie: maya,
      body: { content: "alright just find tho" },
    });
    expect(impatient.status).toBe(200);
    const impatientCard = impatient.body.data.messages.at(-1).metadata.cards.find((card: any) => card.type === "jobs");
    expect(impatientCard).toBeTruthy();
    expect(impatientCard.run.scope).toBe("vaultio");

    // If Xeera's own prose offered to run the matching search, a plain "yessir"
    // runs the search instead of producing a refusal.
    const offer = await env.json(`/api/conversations/${conversationId}/messages`, {
      method: "POST",
      cookie: maya,
      body: { content: "software engineering in San Francisco, hybrid, open to relocating" },
    });
    expect(offer.body.data.messages.at(-1).content).toBe("Want me to run the matching search on that now?");
    const yes = await env.json(`/api/conversations/${conversationId}/messages`, {
      method: "POST",
      cookie: maya,
      body: { content: "yessir" },
    });
    expect(yes.status).toBe(200);
    const yesCard = yes.body.data.messages.at(-1).metadata.cards.find((card: any) => card.type === "jobs");
    expect(yesCard).toBeTruthy();
    expect(yesCard.run.scope).toBe("vaultio");
  });

  it("asks for a job source before scanning and honours typed, chipped and API choices", async () => {
    env = await createTestEnv();
    registerTalentKey(env);
    const maya = await env.login("maya@talent.xeera.dev");
    await connectTalentVaultio(env);
    const conversationId = await completeIntake(env, maya);

    // Asking for jobs only asks the source question — nothing is scanned or saved.
    const asked = await env.json(`/api/conversations/${conversationId}/messages`, {
      method: "POST",
      cookie: maya,
      body: { content: "find jobs" },
    });
    const questionMessage = asked.body.data.messages.at(-1);
    expect(questionMessage.metadata.job_scope_prompt).toBe(true);
    expect(questionMessage.metadata.cards ?? []).toEqual([]);
    expect((await env.json("/api/talent/jobs", { cookie: maya })).body.data).toBeNull();
    expect(env.fake.requests.filter((request) => request.route === "GET /talent/jobs/matches")).toHaveLength(0);

    // A typed scope reply (no action or job_scope field) is honoured.
    const webReply = await env.json(`/api/conversations/${conversationId}/messages`, {
      method: "POST",
      cookie: maya,
      body: { content: "across the net" },
    });
    const webMessage = webReply.body.data.messages.at(-1);
    const webCard = webMessage.metadata.cards.find((card: any) => card.type === "jobs");
    expect(webCard.run).toMatchObject({
      scope: "web",
      searched_web: false,
      web_status: "not_configured",
      vaultio_match_count: 0,
      vaultio_external_count: 0,
      web_count: 0,
    });
    // Nothing came back from the web, so the reply offers the other source.
    expect(webMessage.metadata.actions).toEqual([
      expect.objectContaining({ kind: "source_jobs", job_scope: "vaultio" }),
    ]);
    expect(env.fake.requests.filter((request) => request.route === "GET /talent/jobs/matches")).toHaveLength(0);

    // Choosing the other chip reads only Vaultio and shortlists its two roles.
    const vaultioReply = await env.json(`/api/conversations/${conversationId}/messages`, {
      method: "POST",
      cookie: maya,
      body: { content: "Try Vaultio jobs", action: "source_jobs", job_scope: "vaultio" },
    });
    const vaultioCard = vaultioReply.body.data.messages.at(-1).metadata.cards.find((card: any) => card.type === "jobs");
    expect(vaultioCard.run).toMatchObject({
      scope: "vaultio",
      searched_web: false,
      web_status: "skipped",
      vaultio_match_count: 1,
      vaultio_external_count: 1,
      web_count: 0,
    });
    expect(vaultioCard.run.jobs).toHaveLength(2);

    // Typed "find jobs across the net" sources the web directly, without asking again.
    const typedWeb = await env.json(`/api/conversations/${conversationId}/messages`, {
      method: "POST",
      cookie: maya,
      body: { content: "find jobs across the net" },
    });
    const typedWebMessage = typedWeb.body.data.messages.at(-1);
    expect(typedWebMessage.content).toMatch(/all job boards and the wider web/);
    expect(typedWebMessage.metadata.cards.find((card: any) => card.type === "jobs").run.scope).toBe("web");

    // A bare source phrase after other messages still goes straight to scanning.
    const bareScope = await env.json(`/api/conversations/${conversationId}/messages`, {
      method: "POST",
      cookie: maya,
      body: { content: "across all job boards, pick my top 3 fit" },
    });
    const bareScopeMessage = bareScope.body.data.messages.at(-1);
    expect(bareScopeMessage.content).toMatch(/all job boards and the wider web/);
    expect(bareScopeMessage.content).not.toMatch(/where do you want the jobs from/i);
    expect(bareScopeMessage.metadata.cards.find((card: any) => card.type === "jobs").run.scope).toBe("web");

    const bareVaultio = await env.json(`/api/conversations/${conversationId}/messages`, {
      method: "POST",
      cookie: maya,
      body: { content: "vaultio jobs" },
    });
    expect(bareVaultio.body.data.messages.at(-1).metadata.cards.find((card: any) => card.type === "jobs").run.scope).toBe("vaultio");

    // Clicking the source prompt's "Across the net" chip (client payload with
    // job_scope) scans the web and shows the actual choice — no repeat prompt.
    const askedAgain = await env.json(`/api/conversations/${conversationId}/messages`, {
      method: "POST",
      cookie: maya,
      body: { content: "Find jobs", action: "source_jobs" },
    });
    expect(askedAgain.body.data.messages.at(-1).metadata.job_scope_prompt).toBe(true);
    const chipWeb = await env.json(`/api/conversations/${conversationId}/messages`, {
      method: "POST",
      cookie: maya,
      body: { content: "Find jobs across the net", action: "source_jobs", job_scope: "web" },
    });
    const chipWebMessage = chipWeb.body.data.messages.at(-1);
    expect(chipWebMessage.content).not.toMatch(/where do you want the jobs from/i);
    expect(chipWebMessage.metadata.cards.find((card: any) => card.type === "jobs").run.scope).toBe("web");

    // The user's exact typing style ("across th next") must scan across all
    // boards immediately after the source prompt, not ask the source again.
    const askedForTypo = await env.json(`/api/conversations/${conversationId}/messages`, {
      method: "POST",
      cookie: maya,
      body: { content: "Find jobs", action: "source_jobs" },
    });
    expect(askedForTypo.body.data.messages.at(-1).metadata.job_scope_prompt).toBe(true);
    const typoReply = await env.json(`/api/conversations/${conversationId}/messages`, {
      method: "POST",
      cookie: maya,
      body: { content: "across th next" },
    });
    const typoMessage = typoReply.body.data.messages.at(-1);
    expect(typoMessage.content).not.toMatch(/where do you want the jobs from/i);
    expect(typoMessage.metadata.cards.find((card: any) => card.type === "jobs").run.scope).toBe("web");

    const typedTypo = await env.json(`/api/conversations/${conversationId}/messages`, {
      method: "POST",
      cookie: maya,
      body: { content: "find across th next, pick the top 3 fit for me" },
    });
    const typedTypoMessage = typedTypo.body.data.messages.at(-1);
    expect(typedTypoMessage.content).not.toMatch(/where do you want the jobs from/i);
    expect(typedTypoMessage.metadata.cards.find((card: any) => card.type === "jobs").run.scope).toBe("web");

    // Direct API: scope must be "vaultio" or "web"; default is "vaultio".
    const bad = await env.json("/api/talent/jobs/source", { method: "POST", cookie: maya, body: { scope: "everything" } });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe("validation_error");
    const apiWeb = await env.json("/api/talent/jobs/source", { method: "POST", cookie: maya, body: { scope: "web" } });
    expect(apiWeb.status).toBe(200);
    expect(apiWeb.body.data).toMatchObject({ scope: "web", searched_web: false, vaultio_match_count: 0, vaultio_external_count: 0 });
    const apiDefault = await env.json("/api/talent/jobs/source", { method: "POST", cookie: maya, body: {} });
    expect(apiDefault.status).toBe(200);
    expect(apiDefault.body.data).toMatchObject({ scope: "vaultio", web_status: "skipped" });
  });

  it("keeps talent artifacts tenant-isolated and personal", async () => {
    env = await createTestEnv();
    registerTalentKey(env);
    const maya = await env.login("maya@talent.xeera.dev");
    await connectTalentVaultio(env);
    const conversationId = await completeIntake(env, maya);
    const messages = await env.json(`/api/conversations/${conversationId}/messages`, { method: "POST", cookie: maya, body: { content: "find jobs", action: "source_jobs", job_scope: "vaultio" } });
    const jobsCard = messages.body.data.messages.at(-1).metadata.cards.find((card: any) => card.type === "jobs");
    const jobId = jobsCard.run.jobs[0].id;
    const researchResponse = await env.json(`/api/talent/research`, { method: "POST", cookie: maya, body: { sourced_job_id: jobId } });
    expect(researchResponse.status).toBe(201);
    const researchId = researchResponse.body.data.id;
    const pitch = await env.json(`/api/talent/pitches`, { method: "POST", cookie: maya, body: { research_report_id: researchId } });
    expect(pitch.status).toBe(201);
    const pitchId = pitch.body.data.id;

    // Another talent workspace sees nothing of Maya's.
    const other = await env.json("/api/auth/register", {
      method: "POST",
      body: { email: "other.talent@example.com", password: "correct-horse-battery", display_name: "Other Talent", account_type: "talent" },
    });
    const otherCookie = other.response.headers.get("set-cookie")!.match(/xeera_session=[^;]+/)![0];
    expect((await env.json("/api/talent/research", { cookie: otherCookie })).body.data).toEqual([]);
    expect((await env.json("/api/talent/pitches", { cookie: otherCookie })).body.data).toEqual([]);
    expect((await env.json(`/api/talent/research/${researchId}`, { cookie: otherCookie })).status).toBe(404);
    expect((await env.json(`/api/talent/pitches/${pitchId}`, { cookie: otherCookie })).status).toBe(404);
    expect((await env.json(`/api/talent/pitches/${pitchId}/approve`, { method: "POST", cookie: otherCookie })).status).toBe(404);
    expect((await env.json(`/api/talent/pitches/${pitchId}/export?format=text`, { cookie: otherCookie })).status).toBe(404);
    expect((await env.json(`/api/talent/jobs/${jobId}`, { cookie: otherCookie })).status).toBe(404);
    expect((await env.json(`/api/talent/research`, { method: "POST", cookie: otherCookie, body: { sourced_job_id: jobId } })).status).toBe(404);
    expect((await env.json("/api/computer", { cookie: otherCookie })).body.data.counts.research_reports).toBe(0);
    expect((await env.json("/api/conversations/" + conversationId, { cookie: otherCookie })).status).toBe(404);
    expect((await env.json(`/api/conversations/${conversationId}`, { cookie: otherCookie })).status).toBe(404);
  });

  it("exposes the talent intake via PUT and validates fields", async () => {
    env = await createTestEnv();
    const maya = await env.login("maya@talent.xeera.dev");
    const bad = await env.json("/api/talent/intake", { method: "PUT", cookie: maya, body: { field: "nope", value: "x" } });
    expect(bad.status).toBe(400);
    const empty = await env.json("/api/talent/intake", { method: "PUT", cookie: maya, body: { field: "desired_role", value: "   " } });
    expect(empty.status).toBe(400);
    const saved = await env.json("/api/talent/intake", { method: "PUT", cookie: maya, body: { field: "desired_role", value: "Sales Closer" } });
    expect(saved.status).toBe(200);
    expect(saved.body.data).toMatchObject({ answered: 1, next_field: "locations", step: "intake" });
    expect(saved.body.data.intake.desired_role).toBe("Sales Closer");
    expect((await env.json("/api/talent/report", { cookie: maya })).body.data).toBeNull();
    expect((await env.json("/api/talent/jobs", { cookie: maya })).body.data).toBeNull();
    // Connected state still required for report generation.
    const report = await env.json("/api/talent/report", { method: "POST", cookie: maya });
    expect(report.status).toBe(409);
    expect(report.body.error.code).toBe("integration_missing");
  });

  it("accepts Vaultio's real /talent/evidence payload shapes", async () => {
    env = await createTestEnv();
    registerTalentKey(env);
    const maya = await env.login("maya@talent.xeera.dev");
    await connectTalentVaultio(env);

    // Vaultio returns `grade` as a JSON breakdown on graded assessments,
    // online-presence confidence as a category, and flags as structured objects.
    const evidence = env.fake.state.talentEvidence as any;
    evidence.verified_skill_assessments[0].grade = {
      role_title: "Senior Sales Closer",
      passed: true,
      pass_threshold: 70,
      overall_score: 88,
      skill_results: [{ skill: "B2B Sales", passed: true, overall_score: 88 }],
    };
    evidence.verified_skill_assessments[0].overall_score = "88";
    evidence.online_presence.confidence = "high";
    evidence.online_presence.flags = [
      { platform: "github", type: "repo_activity", severity: "minor", description: "Activity signal." },
    ];

    const report = await env.json("/api/talent/report", { method: "POST", cookie: maya });
    expect(report.status).toBe(200);
    const check = report.body.data.assessment_checks.find((item: any) => item.id === evidence.verified_skill_assessments[0].id);
    expect(check).toMatchObject({ overall_score: 88, grade: "Passed" });
    expect(check.summary).toContain("grade Passed");
  });
});

describe("schedules", () => {
  it("computes next runs for daily, weekly, monthly, once and timezone offsets", () => {
    const now = new Date("2026-12-17T10:30:00.000Z"); // Thursday
    expect(computeNextRunAt(now, "daily", "09:00", null, null, 0)).toBe("2026-12-18T09:00:00.000Z");
    expect(computeNextRunAt(now, "daily", "18:00", null, null, 0)).toBe("2026-12-17T18:00:00.000Z");
    // Monday weekly from Thursday.
    expect(computeNextRunAt(now, "weekly", "09:00", 1, null, 0)).toBe("2026-12-21T09:00:00.000Z");
    // Same weekday, time already passed → next week.
    expect(computeNextRunAt(now, "weekly", "09:00", 4, null, 0)).toBe("2026-12-24T09:00:00.000Z");
    // Monthly on the 1st (already past in December) → January 1st.
    expect(computeNextRunAt(now, "monthly", "08:30", null, 1, 0)).toBe("2027-01-01T08:30:00.000Z");
    expect(computeNextRunAt(now, "monthly", "08:30", null, 28, 0)).toBe("2026-12-28T08:30:00.000Z");
    // Once behaves like the next daily occurrence.
    expect(computeNextRunAt(now, "once", "12:00", null, null, 0)).toBe("2026-12-17T12:00:00.000Z");
    // +60 (CET): 09:00 local == 08:00 UTC; now is 11:30 local → tomorrow 08:00 UTC.
    expect(computeNextRunAt(now, "daily", "09:00", null, null, 60)).toBe("2026-12-18T08:00:00.000Z");
    // -300 (New York): 09:00 local == 14:00 UTC; now is 05:30 local → today 14:00 UTC.
    expect(computeNextRunAt(now, "daily", "09:00", null, null, -300)).toBe("2026-12-17T14:00:00.000Z");
    expect(describeCadence("weekly", "09:00", 1, null)).toBe("Every Monday at 09:00");
    expect(describeCadence("monthly", "08:00", null, 5)).toBe("Monthly on day 5 at 08:00");
  });

  it("creates, updates, pauses, deletes and runs schedules through the worker", async () => {
    env = await createTestEnv();
    registerTalentKey(env);
    const maya = await env.login("maya@talent.xeera.dev");
    await connectTalentVaultio(env);
    await completeIntake(env, maya);

    const invalid = await env.json("/api/schedules", { method: "POST", cookie: maya, body: { prompt: "x", kind: "job_scan", cadence: "daily" } });
    expect(invalid.status).toBe(400);
    const badTime = await env.json("/api/schedules", { method: "POST", cookie: maya, body: { prompt: "Find jobs", kind: "job_scan", cadence: "daily", time_of_day: "25:00" } });
    expect(badTime.status).toBe(400);
    const badWeekly = await env.json("/api/schedules", { method: "POST", cookie: maya, body: { prompt: "Find jobs", kind: "job_scan", cadence: "weekly", day_of_week: 9 } });
    expect(badWeekly.status).toBe(400);

    const created = await env.json("/api/schedules", {
      method: "POST",
      cookie: maya,
      body: { title: "Morning job scan", prompt: "find jobs", kind: "job_scan", cadence: "daily", time_of_day: "09:00", timezone_offset_minutes: 0 },
    });
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({ status: "active", cadence: "daily", time_of_day: "09:00", next_run_at: expect.any(String) });
    const scheduleId = created.body.data.id;
    expect(Date.parse(created.body.data.next_run_at)).toBeGreaterThan(Date.now());

    const listed = await env.json("/api/schedules", { cookie: maya });
    // The auto-on morning brief schedule is always present alongside the new one.
    expect(listed.body.data).toHaveLength(2);
    expect(listed.body.data.map((item: any) => item.kind)).toEqual(expect.arrayContaining(["job_scan", "morning_brief"]));
    const briefSchedule = listed.body.data.find((item: any) => item.kind === "morning_brief");
    expect(briefSchedule).toMatchObject({ cadence: "daily", time_of_day: "08:00", status: "active" });

    const paused = await env.json(`/api/schedules/${scheduleId}`, { method: "PATCH", cookie: maya, body: { status: "paused" } });
    expect(paused.body.data.status).toBe("paused");
    // Paused schedules are not picked up as due.
    await env.services.db.run(`UPDATE schedules SET next_run_at = ? WHERE id = ?`, new Date(Date.now() - 60_000).toISOString(), scheduleId);
    expect(await env.services.worker.tickSchedules(new Date())).toBe(0);
    const pausedList = (await env.json("/api/schedules", { cookie: maya })).body.data;
    expect(pausedList.find((item: any) => item.id === scheduleId).last_run_at).toBeNull();

    const resumed = await env.json(`/api/schedules/${scheduleId}`, { method: "PATCH", cookie: maya, body: { status: "active" } });
    expect(resumed.body.data.status).toBe("active");
    expect(Date.parse(resumed.body.data.next_run_at)).toBeGreaterThan(Date.now());
    await env.services.db.run(`UPDATE schedules SET next_run_at = ? WHERE id = ?`, new Date(Date.now() - 60_000).toISOString(), scheduleId);

    const processed = await env.services.worker.tickSchedules(new Date());
    expect(processed).toBe(1);
    const afterRun = (await env.json("/api/schedules", { cookie: maya })).body.data.find((item: any) => item.id === scheduleId);
    expect(afterRun.last_status).toBe("ok");
    expect(afterRun.last_run_at).toBeTruthy();
    expect(afterRun.last_result).toMatch(/I hand-picked \*\*2\*\* roles/i);
    expect(Date.parse(afterRun.next_run_at)).toBeGreaterThan(Date.now());

    // The run created its own conversation with the jobs card.
    const conversations = await env.json("/api/conversations", { cookie: maya });
    const scheduledConversation = conversations.body.data.find((item: any) => item.title === "Scheduled: Morning job scan");
    expect(scheduledConversation).toBeTruthy();
    const detail = await env.json(`/api/conversations/${scheduledConversation.id}`, { cookie: maya });
    expect(detail.body.data.messages.some((message: any) => message.role === "user" && message.content === "find jobs")).toBe(true);
    expect(detail.body.data.messages.at(-1).metadata.cards.some((card: any) => card.type === "jobs")).toBe(true);

    const activity = await env.json("/api/activity", { cookie: maya });
    expect(activity.body.data.map((event: any) => event.kind)).toEqual(expect.arrayContaining(["schedule.created", "schedule.updated", "schedule.ran"]));

    // Manual run-now works and once schedules pause themselves.
    const once = await env.json("/api/schedules", {
      method: "POST",
      cookie: maya,
      body: { title: "One-off check", prompt: "refresh my report", kind: "evidence_check", cadence: "once", time_of_day: "09:00" },
    });
    expect(once.status).toBe(201);
    const ranOnce = await env.json(`/api/schedules/${once.body.data.id}/run`, { method: "POST", cookie: maya });
    expect(ranOnce.status).toBe(200);
    expect(ranOnce.body.data.status).toBe("paused");
    expect(ranOnce.body.data.last_status).toBe("ok");

    // Other users cannot see or modify Maya's schedule (they only have their own morning brief).
    const owner = await env.login("owner@acme.xeera.dev");
    const ownerSchedules = (await env.json("/api/schedules", { cookie: owner })).body.data;
    expect(ownerSchedules.map((item: any) => item.id)).not.toContain(scheduleId);
    expect(ownerSchedules.every((item: any) => item.kind === "morning_brief")).toBe(true);
    expect((await env.json(`/api/schedules/${scheduleId}`, { method: "PATCH", cookie: owner, body: { status: "paused" } })).status).toBe(404);
    expect((await env.json(`/api/schedules/${scheduleId}/run`, { method: "POST", cookie: owner })).status).toBe(404);

    const deleted = await env.json(`/api/schedules/${scheduleId}`, { method: "DELETE", cookie: maya });
    expect(deleted.body.data).toEqual({ deleted: true, id: scheduleId });
    const remaining = (await env.json("/api/schedules", { cookie: maya })).body.data;
    expect(remaining.map((item: any) => item.id)).not.toContain(scheduleId);
    expect(remaining.map((item: any) => item.id)).toContain(once.body.data.id);
    expect(remaining.some((item: any) => item.kind === "morning_brief")).toBe(true);
  });

  it("creates schedules from natural language in chat", async () => {
    env = await createTestEnv();
    registerTalentKey(env);
    const maya = await env.login("maya@talent.xeera.dev");
    await connectTalentVaultio(env);
    const conversationId = await completeIntake(env, maya);

    const weekly = await env.json(`/api/conversations/${conversationId}/messages`, {
      method: "POST",
      cookie: maya,
      body: { content: "Every Monday at 09:00 find new jobs", timezone_offset_minutes: 60 },
    });
    expect(weekly.status).toBe(200);
    const weeklyMessage = weekly.body.data.messages.at(-1);
    expect(weeklyMessage.content).toMatch(/Scheduled — I'll run/i);
    const weeklyCard = weeklyMessage.metadata.cards.find((card: any) => card.type === "schedule");
    expect(weeklyCard.schedule).toMatchObject({
      cadence: "weekly",
      day_of_week: 1,
      time_of_day: "09:00",
      kind: "job_scan",
      prompt: "find new jobs",
      timezone_offset_minutes: 60,
    });

    const daily = await env.json(`/api/conversations/${conversationId}/messages`, {
      method: "POST",
      cookie: maya,
      body: { content: "remind me every day at 6:30 pm to refresh my evidence report" },
    });
    const dailyCard = daily.body.data.messages.at(-1).metadata.cards.find((card: any) => card.type === "schedule");
    expect(dailyCard.schedule).toMatchObject({
      cadence: "daily",
      time_of_day: "18:30",
      kind: "evidence_check",
      prompt: "refresh my evidence report",
    });

    const schedules = await env.json("/api/schedules", { cookie: maya });
    expect(schedules.body.data).toHaveLength(3); // two created + the auto morning brief

    const listing = await env.json(`/api/conversations/${conversationId}/messages`, { method: "POST", cookie: maya, body: { content: "show my schedules" } });
    expect(listing.body.data.messages.at(-1).content).toMatch(/Schedules\*\* tab/i);
    expect(listing.body.data.messages.at(-1).metadata.actions).toEqual([expect.objectContaining({ kind: "open_schedules" })]);
  });
});

describe("company flow compatibility", () => {
  it("attaches a mission card and records activity for recruiter screening", async () => {
    env = await createTestEnv();
    await connectVaultio(env);
    const owner = await env.login("owner@acme.xeera.dev");
    const conversation = await env.json("/api/conversations", { method: "POST", cookie: owner, body: {} });
    const id = conversation.body.data.id;
    const message = await env.json(`/api/conversations/${id}/messages`, {
      method: "POST",
      cookie: owner,
      body: { content: "Screen the applicants for Appointment Sitter" },
    });
    expect(message.status).toBe(200);
    expect(message.body.data.mission.status).toBe("queued");
    const card = message.body.data.messages.at(-1).metadata.cards.find((item: any) => item.type === "mission");
    expect(card).toMatchObject({ type: "mission", mission_id: message.body.data.mission.id, role_title: "Appointment Sitter", report_ready: false });
    await drainWorker(env);
    const computer = await env.json("/api/computer", { cookie: owner });
    expect(computer.body.data.account_type).toBe("company");
    expect(computer.body.data.counts).toMatchObject({ missions: 1, conversations: 1 });
    expect(computer.body.data.activity.map((event: any) => event.kind)).toEqual(expect.arrayContaining(["mission.created", "mission.completed"]));

    // Company and talent data stay separate even though both use the same Vaultio fixture server.
    const maya = await env.login("maya@talent.xeera.dev");
    expect((await env.json("/api/computer", { cookie: maya })).body.data.counts.missions).toBe(0);
    expect((await env.json("/api/approvals", { cookie: maya })).body.data).toEqual([]);
  });
});

describe("account management and pitch editing", () => {
  it("updates the display name and changes the password, revoking other sessions", async () => {
    env = await createTestEnv();
    const first = await env.login("maya@talent.xeera.dev");
    const second = await env.login("maya@talent.xeera.dev");

    const renamed = await env.json("/api/auth/profile", { method: "PATCH", cookie: first, body: { display_name: "Maya C." } });
    expect(renamed.status).toBe(200);
    expect(renamed.body.data.user.display_name).toBe("Maya C.");
    expect((await env.json("/api/session", { cookie: second })).body.data.user.display_name).toBe("Maya C.");
    expect((await env.json("/api/auth/profile", { method: "PATCH", cookie: first, body: { display_name: " " } })).status).toBe(400);

    const wrong = await env.json("/api/auth/password", { method: "POST", cookie: first, body: { current_password: "nope", new_password: "new-password-123" } });
    expect(wrong.status).toBe(401);
    const short = await env.json("/api/auth/password", { method: "POST", cookie: first, body: { current_password: TEST_PASSWORD, new_password: "short" } });
    expect(short.status).toBe(400);
    const changed = await env.json("/api/auth/password", { method: "POST", cookie: first, body: { current_password: TEST_PASSWORD, new_password: "new-password-123" } });
    expect(changed.status).toBe(200);

    // Current session survives; other sessions for the account are revoked.
    expect((await env.json("/api/session", { cookie: first })).status).toBe(200);
    expect((await env.json("/api/session", { cookie: second })).status).toBe(401);
    expect((await env.json("/api/auth/login", { method: "POST", body: { email: "maya@talent.xeera.dev", password: TEST_PASSWORD } })).status).toBe(401);
    expect((await env.json("/api/auth/login", { method: "POST", body: { email: "maya@talent.xeera.dev", password: "new-password-123" } })).status).toBe(200);

    const activity = await env.json("/api/activity", { cookie: first });
    expect(activity.body.data.map((event: any) => event.kind)).toEqual(expect.arrayContaining(["account.profile_updated", "account.password_changed"]));
  });

  it("lets the talent edit their draft before approval, but not after approval", async () => {
    env = await createTestEnv();
    registerTalentKey(env);
    const maya = await env.login("maya@talent.xeera.dev");
    await connectTalentVaultio(env);
    const conversationId = await completeIntake(env, maya);
    await env.json(`/api/conversations/${conversationId}/messages`, { method: "POST", cookie: maya, body: { content: "find jobs", action: "source_jobs", job_scope: "vaultio" } });
    const jobs = await env.json("/api/talent/jobs", { cookie: maya });
    const jobId = jobs.body.data.jobs[0].id;
    const research = await env.json("/api/talent/research", { method: "POST", cookie: maya, body: { sourced_job_id: jobId } });
    const pitch = await env.json("/api/talent/pitches", { method: "POST", cookie: maya, body: { research_report_id: research.body.data.id } });
    expect(pitch.status).toBe(201);
    const pitchId = pitch.body.data.id;

    expect((await env.json(`/api/talent/pitches/${pitchId}`, { method: "PATCH", cookie: maya, body: { subject: "x" } })).status).toBe(400);
    expect((await env.json(`/api/talent/pitches/${pitchId}`, { method: "PATCH", cookie: maya, body: { body: "too short" } })).status).toBe(400);

    const edited = await env.json(`/api/talent/pitches/${pitchId}`, {
      method: "PATCH",
      cookie: maya,
      body: { subject: "Edited subject line", body: "Hi team,\n\nThis is my edited pitch body with enough characters to be valid." },
    });
    expect(edited.status).toBe(200);
    expect(edited.body.data).toMatchObject({ status: "draft", subject: "Edited subject line", delivery: "draft_ready_not_sent", sent_by_xeera: false });
    expect(edited.body.data.body).toContain("edited pitch body");
    expect((await env.json(`/api/talent/pitches/${pitchId}/export?format=text`, { cookie: maya })).status).toBe(409);

    const other = await env.json("/api/auth/register", {
      method: "POST",
      body: { email: "editor.other@example.com", password: "correct-horse-battery", display_name: "Other", account_type: "talent" },
    });
    const otherCookie = other.response.headers.get("set-cookie")!.match(/xeera_session=[^;]+/)![0];
    expect((await env.json(`/api/talent/pitches/${pitchId}`, { method: "PATCH", cookie: otherCookie, body: { subject: "Hijacked subject" } })).status).toBe(404);

    const approved = await env.json(`/api/talent/pitches/${pitchId}/approve`, { method: "POST", cookie: maya });
    expect(approved.body.data.subject).toBe("Edited subject line");
    const locked = await env.json(`/api/talent/pitches/${pitchId}`, { method: "PATCH", cookie: maya, body: { subject: "Change after approval" } });
    expect(locked.status).toBe(409);
    expect(locked.body.error.code).toBe("pitch_already_approved");

    const exported = await env.json(`/api/talent/pitches/${pitchId}/export?format=text`, { cookie: maya });
    expect(exported.body.data.content).toContain("Subject: Edited subject line");
    expect(exported.body.data.content).toContain("edited pitch body");
    const ledger = await env.json("/api/ledger", { cookie: maya });
    expect(ledger.body.data.map((entry: any) => entry.action)).toEqual(expect.arrayContaining(["pitch.edited", "pitch.approved", "pitch.exported"]));
  });

  it("rate limits repeated attempts per key and resets after the window", async () => {
    const { MemoryRateLimiter } = await import("../src/server/rateLimit");
    let now = 1_000_000;
    const limiter = new MemoryRateLimiter(() => now);
    const rule = { windowMs: 1000, max: 2 };
    expect(limiter.check("k", rule).allowed).toBe(true);
    expect(limiter.check("k", rule).allowed).toBe(true);
    const blocked = limiter.check("k", rule);
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSeconds).toBeGreaterThanOrEqual(1);
    expect(limiter.check("other", rule).allowed).toBe(true);
    now += 1500;
    expect(limiter.check("k", rule).allowed).toBe(true);
  });
});
