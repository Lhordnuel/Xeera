import { afterEach, describe, expect, it } from "vitest";
import { generateDiscoveryReply } from "../src/server/model/discovery";
import { ModelUnavailableError } from "../src/server/model/endpoints";
import { loadConfig } from "../src/server/config";
import { createTestEnv, TEST_PASSWORD, type TestEnv } from "./helpers/testEnv";

let env: TestEnv | null = null;
afterEach(async () => {
  if (env) await env.cleanup();
  env = null;
});

function cookieFrom(response: Response, name: string): string {
  const setCookie = response.headers.getSetCookie ? response.headers.getSetCookie() : [response.headers.get("set-cookie") ?? ""];
  for (const entry of setCookie) {
    const match = new RegExp(`${name}=([^;]*)`).exec(entry);
    if (match && match[1]) return `${name}=${match[1]}`;
  }
  throw new Error(`${name} cookie was not set (got: ${setCookie.join(" | ")})`);
}

function hasCookieCleared(response: Response, name: string): boolean {
  const setCookie = response.headers.getSetCookie ? response.headers.getSetCookie() : [response.headers.get("set-cookie") ?? ""];
  return setCookie.some((entry) => entry.startsWith(`${name}=;`) || new RegExp(`${name}=[^;]*;.*Max-Age=0`, "i").test(entry));
}

const IP_A = "203.0.113.10";
const IP_B = "203.0.113.20";

describe("discovery chat (pre-account onboarding)", () => {
  it("starts an anonymous session with a greeting, persists messages, and offers Vaultio after two replies", async () => {
    env = await createTestEnv();
    const first = await env.json("/api/discovery/session", { headers: { "x-forwarded-for": IP_A } });
    expect(first.status).toBe(200);
    expect(first.body.data.limit).toBe(25);
    expect(first.body.data.remaining).toBe(25);
    expect(first.body.data.messages).toHaveLength(1);
    expect(first.body.data.messages[0].role).toBe("assistant");
    expect(first.body.data.messages[0].content).toMatch(/looking for your next role, or are you hiring/i);
    expect(first.body.data.connect).toEqual({ show: false, reason: null });
    const cookie = cookieFrom(first.response, "xeera_discovery");

    const resumed = await env.json("/api/discovery/session", { cookie, headers: { "x-forwarded-for": IP_A } });
    expect(resumed.body.data.messages).toHaveLength(1);
    expect(resumed.response.headers.get("set-cookie")).toBeNull();

    const one = await env.json("/api/discovery/messages", {
      method: "POST",
      cookie,
      headers: { "x-forwarded-for": IP_A },
      body: { content: "I'm looking for a Senior Account Executive role" },
    });
    expect(one.status).toBe(200);
    expect(one.body.data.messages).toHaveLength(3);
    expect(one.body.data.messages[1]).toMatchObject({ role: "user", content: "I'm looking for a Senior Account Executive role" });
    expect(one.body.data.messages[2].role).toBe("assistant");
    expect(one.body.data.messages[2].metadata.source).toBe("fallback");
    expect(one.body.data.remaining).toBe(24);
    expect(one.body.data.connect).toEqual({ show: true, reason: "ready" });

    const two = await env.json("/api/discovery/messages", {
      method: "POST",
      cookie,
      headers: { "x-forwarded-for": IP_A },
      body: { content: "6 years in B2B sales, based in London" },
    });
    expect(two.status).toBe(200);
    expect(two.body.data.messages).toHaveLength(5);
    expect(two.body.data.remaining).toBe(23);
    expect(two.body.data.connect).toEqual({ show: true, reason: "ready" });
    expect(two.body.data.messages[4].content).toMatch(/connect/i);

    const session = await env.services.db.get<any>(`SELECT * FROM discovery_sessions`);
    expect(session.converted_user_id).toBeNull();
    const intent = typeof session.intent === "string" ? JSON.parse(session.intent) : session.intent;
    expect(intent.audience).toBe("talent");
    expect(session.device_hash).not.toContain("=");
    const rows = await env.services.db.all<any>(`SELECT * FROM discovery_messages WHERE role = 'user' ORDER BY created_at, rowid`);
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => typeof row.ip_hash === "string" && row.ip_hash.length === 64)).toBe(true);

    const empty = await env.json("/api/discovery/messages", { method: "POST", cookie, headers: { "x-forwarded-for": IP_A }, body: { content: "   " } });
    expect(empty.status).toBe(400);
    const tooLong = await env.json("/api/discovery/messages", { method: "POST", cookie, headers: { "x-forwarded-for": IP_A }, body: { content: "x".repeat(2001) } });
    expect(tooLong.status).toBe(400);
  });

  it("enforces a rolling window limit per device AND per IP, and recovers after the window passes", async () => {
    env = await createTestEnv({ config: { discovery: { messageLimit: 3, windowHours: 24 } } });
    const start = await env.json("/api/discovery/session", { headers: { "x-forwarded-for": IP_A } });
    const cookie = cookieFrom(start.response, "xeera_discovery");

    for (let index = 1; index <= 3; index++) {
      const sent = await env.json("/api/discovery/messages", {
        method: "POST",
        cookie,
        headers: { "x-forwarded-for": IP_A },
        body: { content: `message ${index}: I'm hiring for a backend engineer` },
      });
      expect(sent.status).toBe(200);
      expect(sent.body.data.remaining).toBe(3 - index);
      if (index === 3) {
        expect(sent.body.data.limit_reached).toBe(true);
        expect(sent.body.data.connect).toEqual({ show: true, reason: "limit" });
        expect(sent.body.data.messages.at(-1).content).toMatch(/used all 3 discovery messages/i);
      }
    }

    const blocked = await env.json("/api/discovery/messages", {
      method: "POST",
      cookie,
      headers: { "x-forwarded-for": IP_A },
      body: { content: "one more" },
    });
    expect(blocked.status).toBe(429);
    expect(blocked.body.error.code).toBe("discovery_limit_reached");
    expect(blocked.body.error.details.limit).toBe(3);
    expect(typeof blocked.body.error.details.resets_at).toBe("string");

    // Same device on a new IP: still blocked by the device bucket.
    const otherIp = await env.json("/api/discovery/messages", {
      method: "POST",
      cookie,
      headers: { "x-forwarded-for": IP_B },
      body: { content: "trying from another network" },
    });
    expect(otherIp.status).toBe(429);
    expect(otherIp.body.error.code).toBe("discovery_limit_reached");

    // New device on the same IP: blocked by the IP bucket, and the new session starts at zero remaining.
    const fresh = await env.json("/api/discovery/session", { headers: { "x-forwarded-for": IP_A } });
    const freshCookie = cookieFrom(fresh.response, "xeera_discovery");
    expect(fresh.body.data.remaining).toBe(0);
    expect(fresh.body.data.limit_reached).toBe(true);
    const freshSend = await env.json("/api/discovery/messages", {
      method: "POST",
      cookie: freshCookie,
      headers: { "x-forwarded-for": IP_A },
      body: { content: "hello again" },
    });
    expect(freshSend.status).toBe(429);

    // A different device on a different IP is unaffected.
    const elsewhere = await env.json("/api/discovery/session", { headers: { "x-forwarded-for": IP_B } });
    const elsewhereCookie = cookieFrom(elsewhere.response, "xeera_discovery");
    expect(elsewhere.body.data.remaining).toBe(3);
    const allowed = await env.json("/api/discovery/messages", {
      method: "POST",
      cookie: elsewhereCookie,
      headers: { "x-forwarded-for": IP_B },
      body: { content: "I'm looking for a design role" },
    });
    expect(allowed.status).toBe(200);

    // Roll the window forward: messages older than 24h no longer count.
    const expired = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
    await env.services.db.run(`UPDATE discovery_messages SET created_at = ?`, expired);
    const recovered = await env.json("/api/discovery/messages", {
      method: "POST",
      cookie,
      headers: { "x-forwarded-for": IP_A },
      body: { content: "back after a day" },
    });
    expect(recovered.status).toBe(200);
    expect(recovered.body.data.remaining).toBe(2);
  });

  it("creates the Xeera account from the Vaultio OAuth grant, links Vaultio, imports the chat and signs the user in", async () => {
    env = await createTestEnv();
    const start = await env.json("/api/discovery/session", { headers: { "x-forwarded-for": IP_A } });
    const discoveryCookie = cookieFrom(start.response, "xeera_discovery");
    for (const content of ["I'm looking for a Senior Account Executive role", "6 years in B2B sales, based in London"]) {
      const sent = await env.json("/api/discovery/messages", { method: "POST", cookie: discoveryCookie, headers: { "x-forwarded-for": IP_A }, body: { content } });
      expect(sent.status).toBe(200);
    }

    const oauthStart = await env.json("/api/discovery/oauth/start", {
      method: "POST",
      cookie: discoveryCookie,
      headers: { "x-forwarded-for": IP_A },
      body: {},
    });
    expect(oauthStart.status).toBe(200);
    const authorize = new URL(oauthStart.body.data.authorize_url);
    expect(oauthStart.body.data.authorize_url.startsWith(env.fake.authorizeUrl)).toBe(true);
    expect(authorize.searchParams.get("client_id")).toBe("xeera");
    expect(authorize.searchParams.get("redirect_uri")).toBe("http://localhost:8787/api/integrations/vaultio/oauth/callback");
    expect(authorize.searchParams.get("response_type")).toBe("code");
    expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
    const scopes = (authorize.searchParams.get("scope") ?? "").split(" ");
    expect(scopes).toEqual(expect.arrayContaining(["roles:read", "applicants:read", "evidence:read", "assessment:invite", "talent:profile:read", "talent:evidence:read", "talent:jobs:read"]));
    const state = authorize.searchParams.get("state")!;
    const codeChallenge = authorize.searchParams.get("code_challenge")!;

    // "Create Vaultio account" opens Vaultio's signup with the consent URL as redirect.
    const signup = new URL(oauthStart.body.data.signup_url);
    expect(`${signup.origin}${signup.pathname}`).toBe("https://vaultio.tech/auth");
    expect(signup.searchParams.get("mode")).toBe("signup");
    const redirectTarget = new URL(signup.searchParams.get("redirect")!, "https://vaultio.tech");
    expect(redirectTarget.pathname).toBe("/connect/xeera");
    expect(redirectTarget.searchParams.get("state")).toBe(state);
    expect(redirectTarget.searchParams.get("client_id")).toBe("xeera");
    expect(new URL(oauthStart.body.data.signin_url).searchParams.get("redirect")).toBe(signup.searchParams.get("redirect"));

    const stateRow = await env.services.db.get<any>(`SELECT * FROM discovery_oauth_states`);
    expect(stateRow.discovery_session_id).toBeTruthy();
    expect(JSON.stringify(stateRow)).not.toContain(state);

    const issued = env.fake.issueOAuthCode({
      codeChallenge,
      redirectUri: "http://localhost:8787/api/integrations/vaultio/oauth/callback",
      accountType: "talent",
      email: "Jordan@Example.com",
      name: "Jordan Lee",
    });
    const callback = await env.request(`/api/integrations/vaultio/oauth/callback?code=${issued.code}&state=${encodeURIComponent(state)}`);
    expect(callback.status).toBe(302);
    expect(callback.headers.get("location")).toBe("http://localhost:8787/?vaultio=connected&onboarding=1");
    const sessionCookie = cookieFrom(callback, "xeera_session");
    expect(hasCookieCleared(callback, "xeera_discovery")).toBe(true);
    expect((await env.services.db.get<any>(`SELECT COUNT(*) AS count FROM discovery_oauth_states`))!.count).toBe(0);

    const session = await env.json("/api/session", { cookie: sessionCookie });
    expect(session.status).toBe(200);
    expect(session.body.data.user.email).toBe("jordan@example.com");
    expect(session.body.data.user.display_name).toBe("Jordan Lee");
    expect(session.body.data.account_type).toBe("talent");
    expect(session.body.data.organization.name).toContain("Jordan Lee");

    const integration = await env.json("/api/integrations/vaultio", { cookie: sessionCookie });
    expect(integration.status).toBe(200);
    expect(integration.body.data).toMatchObject({ provider: "vaultio", account_type: "talent", status: "active" });

    // The discovery conversation is now the first workspace conversation, followed by the handoff.
    const conversations = await env.json("/api/conversations", { cookie: sessionCookie });
    expect(conversations.body.data).toHaveLength(1);
    expect(conversations.body.data[0].title).toContain("Senior Account Executive");
    const detail = await env.json(`/api/conversations/${conversations.body.data[0].id}`, { cookie: sessionCookie });
    const contents: string[] = detail.body.data.messages.map((message: any) => message.content);
    expect(contents).toContain("I'm looking for a Senior Account Executive role");
    expect(contents).toContain("6 years in B2B sales, based in London");
    expect(contents.some((content) => /Vaultio is connected/.test(content))).toBe(true);
    const handoff = detail.body.data.messages.at(-1);
    expect(handoff.role).toBe("assistant");
    expect(handoff.metadata.cards?.[0]?.type).toBe("intake_progress");
    const importedUser = detail.body.data.messages.find((message: any) => message.content === "I'm looking for a Senior Account Executive role");
    expect(importedUser.metadata.imported_from).toBe("discovery");

    const discoverySession = await env.services.db.get<any>(`SELECT * FROM discovery_sessions`);
    expect(discoverySession.converted_user_id).toBe(session.body.data.user.id);
    const activity = await env.services.db.all<any>(`SELECT kind FROM activity_events`);
    expect(activity.map((row) => row.kind)).toContain("account.created_from_vaultio");
    const ledger = await env.json("/api/ledger", { cookie: sessionCookie });
    expect(ledger.body.data.map((entry: any) => entry.action)).toEqual(expect.arrayContaining(["integration.connected"]));

    // The one-time state cannot be replayed.
    const replay = await env.request(`/api/integrations/vaultio/oauth/callback?code=${issued.code}&state=${encodeURIComponent(state)}`);
    expect(replay.status).toBe(302);
    expect(replay.headers.get("location")).toContain("vaultio=error");
  });

  it("links an existing Xeera account matched by email instead of creating a duplicate", async () => {
    env = await createTestEnv();
    const registered = await env.json("/api/auth/register", {
      method: "POST",
      body: { email: "existing@acme.xeera.dev", password: TEST_PASSWORD, display_name: "Existing Owner", account_type: "company", company_name: "Northwind Labs" },
    });
    expect(registered.status).toBe(201);
    const existingOrgId = registered.body.data.organization.id;

    const start = await env.json("/api/discovery/session", { headers: { "x-forwarded-for": IP_A } });
    const discoveryCookie = cookieFrom(start.response, "xeera_discovery");
    const oauthStart = await env.json("/api/discovery/oauth/start", { method: "POST", cookie: discoveryCookie, headers: { "x-forwarded-for": IP_A }, body: {} });
    const authorize = new URL(oauthStart.body.data.authorize_url);
    const issued = env.fake.issueOAuthCode({
      codeChallenge: authorize.searchParams.get("code_challenge")!,
      redirectUri: "http://localhost:8787/api/integrations/vaultio/oauth/callback",
      accountType: "organization",
      email: "existing@acme.xeera.dev",
      name: "Existing Owner",
    });
    const callback = await env.request(`/api/integrations/vaultio/oauth/callback?code=${issued.code}&state=${encodeURIComponent(authorize.searchParams.get("state")!)}`);
    expect(callback.status).toBe(302);
    const sessionCookie = cookieFrom(callback, "xeera_session");
    const session = await env.json("/api/session", { cookie: sessionCookie });
    expect(session.body.data.organization.id).toBe(existingOrgId);
    expect(session.body.data.user.email).toBe("existing@acme.xeera.dev");
    expect((await env.services.db.get<any>(`SELECT COUNT(*) AS count FROM users WHERE email = ?`, "existing@acme.xeera.dev"))!.count).toBe(1);
    expect((await env.services.db.get<any>(`SELECT COUNT(*) AS count FROM organizations WHERE name = ?`, "Northwind Labs"))!.count).toBe(1);
    const integration = await env.json("/api/integrations/vaultio", { cookie: sessionCookie });
    expect(integration.body.data).toMatchObject({ account_type: "company", status: "active" });
    const detail = await env.json(`/api/conversations/${(await env.json("/api/conversations", { cookie: sessionCookie })).body.data[0].id}`, { cookie: sessionCookie });
    const handoff = detail.body.data.messages.at(-1);
    expect(handoff.content).toMatch(/Vaultio is connected/);
    expect(handoff.metadata.actions?.[0]).toMatchObject({ kind: "screen_role" });
    const activity = await env.services.db.all<any>(`SELECT kind FROM activity_events`);
    expect(activity.map((row) => row.kind)).toContain("account.linked_from_vaultio");
  });

  it("falls back to a placeholder email when Vaultio does not return one", async () => {
    env = await createTestEnv();
    const start = await env.json("/api/discovery/session", { headers: { "x-forwarded-for": IP_A } });
    const discoveryCookie = cookieFrom(start.response, "xeera_discovery");
    const oauthStart = await env.json("/api/discovery/oauth/start", { method: "POST", cookie: discoveryCookie, headers: { "x-forwarded-for": IP_A }, body: {} });
    const authorize = new URL(oauthStart.body.data.authorize_url);
    const issued = env.fake.issueOAuthCode({
      codeChallenge: authorize.searchParams.get("code_challenge")!,
      redirectUri: "http://localhost:8787/api/integrations/vaultio/oauth/callback",
      accountType: "talent",
    });
    const callback = await env.request(`/api/integrations/vaultio/oauth/callback?code=${issued.code}&state=${encodeURIComponent(authorize.searchParams.get("state")!)}`);
    expect(callback.status).toBe(302);
    const sessionCookie = cookieFrom(callback, "xeera_session");
    const session = await env.json("/api/session", { cookie: sessionCookie });
    expect(session.body.data.user.email).toMatch(/^talent-[a-f0-9]+@oauth\.xeera\.dev$/);
    expect(session.body.data.user.display_name).toBe(env.fake.state.talentProfile.full_name);
  });

  it("redirects OAuth errors back to the chat without creating an account and keeps the conversation", async () => {
    env = await createTestEnv();
    const start = await env.json("/api/discovery/session", { headers: { "x-forwarded-for": IP_A } });
    const discoveryCookie = cookieFrom(start.response, "xeera_discovery");
    const sent = await env.json("/api/discovery/messages", {
      method: "POST",
      cookie: discoveryCookie,
      headers: { "x-forwarded-for": IP_A },
      body: { content: "I'm hiring for a team" },
    });
    expect(sent.status).toBe(200);
    const oauthStart = await env.json("/api/discovery/oauth/start", { method: "POST", cookie: discoveryCookie, headers: { "x-forwarded-for": IP_A }, body: {} });
    const state = new URL(oauthStart.body.data.authorize_url).searchParams.get("state")!;
    const denied = await env.request(`/api/integrations/vaultio/oauth/callback?error=access_denied&state=${encodeURIComponent(state)}`);
    expect(denied.status).toBe(302);
    expect(denied.headers.get("location")).toBe("http://localhost:8787/?vaultio=error&reason=access_denied");
    expect((await env.services.db.get<any>(`SELECT COUNT(*) AS count FROM users WHERE auth_subject LIKE 'vaultio:%'`))!.count).toBe(0);
    // The anonymous conversation survives a denied or failed connection attempt.
    expect(hasCookieCleared(denied, "xeera_discovery")).toBe(false);
    const after = await env.json("/api/discovery/session", { cookie: discoveryCookie, headers: { "x-forwarded-for": IP_A } });
    expect(after.body.data.messages.some((message: any) => message.content === "I'm hiring for a team")).toBe(true);
    // The state was consumed.
    const reused = await env.request(`/api/integrations/vaultio/oauth/callback?error=access_denied&state=${encodeURIComponent(state)}`);
    expect(reused.headers.get("location")).toContain("vaultio=error");
  });

  it("signs in with Vaultio from the sign-in screen without importing a discovery conversation", async () => {
    env = await createTestEnv();
    const started = await env.json("/api/auth/vaultio/start", {
      method: "POST",
      headers: { "x-forwarded-for": IP_A },
      body: {},
    });
    expect(started.status).toBe(200);
    const authorize = new URL(started.body.data.authorize_url);
    expect(authorize.searchParams.get("client_id")).toBe("xeera");
    expect(authorize.searchParams.get("redirect_uri")).toBe("http://localhost:8787/api/integrations/vaultio/oauth/callback");
    expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
    expect(started.body.data.signup_url).toContain("mode=signup");
    const state = authorize.searchParams.get("state")!;

    // Sign-in states live in their own table, not the discovery onboarding table.
    expect((await env.services.db.get<any>(`SELECT COUNT(*) AS count FROM discovery_oauth_states`))!.count).toBe(0);
    expect((await env.services.db.get<any>(`SELECT COUNT(*) AS count FROM signin_oauth_states`))!.count).toBe(1);
    expect((await env.services.db.get<any>(`SELECT COUNT(*) AS count FROM discovery_sessions`))!.count).toBe(0);

    const issued = env.fake.issueOAuthCode({
      codeChallenge: authorize.searchParams.get("code_challenge")!,
      redirectUri: "http://localhost:8787/api/integrations/vaultio/oauth/callback",
      accountType: "talent",
      email: "sam@example.com",
      name: "Sam Rivera",
    });
    const callback = await env.request(`/api/integrations/vaultio/oauth/callback?code=${issued.code}&state=${encodeURIComponent(state)}`);
    expect(callback.status).toBe(302);
    expect(callback.headers.get("location")).toBe("http://localhost:8787/?vaultio=connected&signin=1");
    const sessionCookie = cookieFrom(callback, "xeera_session");
    expect(sessionCookie).toBeTruthy();
    expect((await env.services.db.get<any>(`SELECT COUNT(*) AS count FROM signin_oauth_states`))!.count).toBe(0);

    const session = await env.json("/api/session", { cookie: sessionCookie });
    expect(session.status).toBe(200);
    expect(session.body.data.user.email).toBe("sam@example.com");
    expect(session.body.data.account_type).toBe("talent");
    const integration = await env.json("/api/integrations/vaultio", { cookie: sessionCookie });
    expect(integration.body.data).toMatchObject({ account_type: "talent", status: "active" });
    // No empty "Getting started" conversation is created by a plain sign-in.
    const conversations = await env.json("/api/conversations", { cookie: sessionCookie });
    expect(conversations.body.data).toHaveLength(0);

    // The one-time state cannot be replayed.
    const replay = await env.request(`/api/integrations/vaultio/oauth/callback?code=${issued.code}&state=${encodeURIComponent(state)}`);
    expect(replay.status).toBe(302);
    expect(replay.headers.get("location")).toContain("vaultio=error");
  });

  it("signs an existing Xeera account back in with Vaultio and reuses its workspace", async () => {
    env = await createTestEnv();
    const registered = await env.json("/api/auth/register", {
      method: "POST",
      body: { email: "returning@acme.xeera.dev", password: TEST_PASSWORD, display_name: "Returning Owner", account_type: "company", company_name: "Returning Labs" },
    });
    expect(registered.status).toBe(201);
    const existingOrgId = registered.body.data.organization.id;

    const started = await env.json("/api/auth/vaultio/start", { method: "POST", headers: { "x-forwarded-for": IP_A }, body: {} });
    const authorize = new URL(started.body.data.authorize_url);
    const issued = env.fake.issueOAuthCode({
      codeChallenge: authorize.searchParams.get("code_challenge")!,
      redirectUri: "http://localhost:8787/api/integrations/vaultio/oauth/callback",
      accountType: "organization",
      email: "returning@acme.xeera.dev",
      name: "Returning Owner",
    });
    const callback = await env.request(`/api/integrations/vaultio/oauth/callback?code=${issued.code}&state=${encodeURIComponent(authorize.searchParams.get("state")!)}`);
    expect(callback.status).toBe(302);
    const sessionCookie = cookieFrom(callback, "xeera_session");
    const session = await env.json("/api/session", { cookie: sessionCookie });
    expect(session.status).toBe(200);
    expect(session.body.data.organization.id).toBe(existingOrgId);
    expect((await env.services.db.get<any>(`SELECT COUNT(*) AS count FROM users WHERE email = ?`, "returning@acme.xeera.dev"))!.count).toBe(1);
    expect((await env.services.db.get<any>(`SELECT COUNT(*) AS count FROM organizations WHERE name = ?`, "Returning Labs"))!.count).toBe(1);
    expect((await env.json("/api/conversations", { cookie: sessionCookie })).body.data).toHaveLength(0);
    const activity = await env.services.db.all<any>(`SELECT kind FROM activity_events`);
    expect(activity.map((row) => row.kind)).toContain("account.linked_from_vaultio");
  });

  it("redirects a denied sign-in with Vaultio back to the sign-in screen without a session", async () => {
    env = await createTestEnv();
    const started = await env.json("/api/auth/vaultio/start", { method: "POST", headers: { "x-forwarded-for": IP_A }, body: {} });
    const state = new URL(started.body.data.authorize_url).searchParams.get("state")!;
    const denied = await env.request(`/api/integrations/vaultio/oauth/callback?error=access_denied&state=${encodeURIComponent(state)}`);
    expect(denied.status).toBe(302);
    expect(denied.headers.get("location")).toBe("http://localhost:8787/?vaultio=error&reason=access_denied&flow=signin");
    expect(hasCookieCleared(denied, "xeera_session")).toBe(false);
    expect((await env.services.db.get<any>(`SELECT COUNT(*) AS count FROM users WHERE auth_subject LIKE 'vaultio:%'`))!.count).toBe(0);
  });
});

describe("discovery model gateway", () => {
  const config = loadConfig({
    nodeEnv: "test",
    model: { provider: "fireworks-test", apiKey: "fw_test_key", baseUrl: "https://model.test/v1", name: "nexus", timeoutMs: 2000 },
    discovery: { messageLimit: 25, windowHours: 24, maxMessageChars: 2000 },
  });

  it("uses the model reply when it passes the guardrails", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = (async (url: any, init: any) => {
      calls.push({ url: String(url), init });
      return new Response(JSON.stringify({ choices: [{ message: { content: "Love that — what kind of company are you aiming for?" } }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    const reply = await generateDiscoveryReply({
      config,
      history: [{ role: "assistant", content: "Hi" }, { role: "user", content: "I want a sales role" }],
      intent: { audience: "talent" },
      userMessageCount: 1,
      remaining: 24,
      limit: 25,
      fetchImpl,
    });
    expect(reply).toEqual({ text: "Love that — what kind of company are you aiming for?", source: "model" });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://model.test/v1/chat/completions");
    expect((calls[0].init.headers as Record<string, string>).Authorization).toBe("Bearer fw_test_key");
    const body = JSON.parse(String(calls[0].init.body));
    expect(body.model).toBe("nexus");
    expect(body.messages[0].role).toBe("system");
    expect(body.messages[0].content).toMatch(/cannot access Vaultio data/i);
    expect(body.messages.slice(1)).toEqual([
      { role: "assistant", content: "Hi" },
      { role: "user", content: "I want a sales role" },
    ]);
  });

  it("rejects replies that claim Vaultio access or actions, and throws instead of a scripted reply on model failure", async () => {
    const claim = (async () =>
      new Response(JSON.stringify({ choices: [{ message: { content: "I've connected your Vaultio account and pulled your verified evidence." } }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as typeof fetch;
    let rejected: ModelUnavailableError | null = null;
    try {
      await generateDiscoveryReply({
        config,
        history: [{ role: "user", content: "Find me a job" }],
        intent: { audience: "talent" },
        userMessageCount: 2,
        remaining: 23,
        limit: 25,
        fetchImpl: claim,
      });
    } catch (error) {
      rejected = error as ModelUnavailableError;
    }
    expect(rejected).toBeInstanceOf(ModelUnavailableError);
    expect(rejected!.attempts[0].reason).toBe("guardrail_rejected");

    const broken = (async () => { throw new Error("network down"); }) as typeof fetch;
    let failed: ModelUnavailableError | null = null;
    try {
      await generateDiscoveryReply({
        config,
        history: [{ role: "user", content: "I'm hiring for a designer" }],
        intent: { audience: "hiring" },
        userMessageCount: 1,
        remaining: 24,
        limit: 25,
        fetchImpl: broken,
      });
    } catch (error) {
      failed = error as ModelUnavailableError;
    }
    expect(failed).toBeInstanceOf(ModelUnavailableError);
    expect(failed!.attempts[0].reason).toBe("Error");

    // Explicit offline/test mode (no model configured at all) keeps the scripted reply.
    const deterministic = await generateDiscoveryReply({
      config: { ...config, model: { provider: "deterministic", apiKey: null, baseUrl: null, name: null, timeoutMs: 1000 } },
      history: [{ role: "user", content: "What can you do?" }],
      intent: {},
      userMessageCount: 1,
      remaining: 24,
      limit: 25,
    });
    expect(deterministic.source).toBe("fallback");
    expect(deterministic.text).toMatch(/Xeera/);
  });

  it("falls back to DeepSeek when the primary model fails or trips the guardrails", async () => {
    const fallbackConfig = loadConfig({
      nodeEnv: "test",
      model: {
        provider: "fireworks",
        apiKey: "fw_test_key",
        baseUrl: "https://model.test/v1",
        name: "nexus",
        timeoutMs: 2000,
        fallback: { provider: "deepseek", apiKey: "ds_test_key", baseUrl: "https://api.deepseek.com", name: "deepseek-flash" },
      },
      discovery: { messageLimit: 25, windowHours: 24, maxMessageChars: 2000 },
    });
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = (async (url: any, init: any) => {
      calls.push({ url: String(url), init });
      if (String(url).startsWith("https://model.test")) return new Response("upstream unavailable", { status: 503 });
      return new Response(JSON.stringify({ choices: [{ message: { content: "DeepSeek here — what kind of role are you aiming for?" } }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    const reply = await generateDiscoveryReply({
      config: fallbackConfig,
      history: [{ role: "assistant", content: "Hi" }, { role: "user", content: "I want a sales role" }],
      intent: { audience: "talent" },
      userMessageCount: 1,
      remaining: 24,
      limit: 25,
      fetchImpl,
    });
    expect(reply).toEqual({ text: "DeepSeek here — what kind of role are you aiming for?", source: "model" });
    expect(calls).toHaveLength(2);
    expect(calls[0].url).toBe("https://model.test/v1/chat/completions");
    expect(calls[1].url).toBe("https://api.deepseek.com/chat/completions");
    expect((calls[1].init.headers as Record<string, string>).Authorization).toBe("Bearer ds_test_key");
    expect(JSON.parse(String(calls[1].init.body))).toMatchObject({
      model: "deepseek-flash",
      thinking: { type: "disabled" },
    });

    // A guardrail-violating primary reply also gets one chance from DeepSeek.
    const guardedCalls: string[] = [];
    const guardedFetch = (async (url: any) => {
      guardedCalls.push(String(url));
      if (String(url).startsWith("https://model.test")) {
        return new Response(JSON.stringify({ choices: [{ message: { content: "I've connected your Vaultio account and pulled your verified evidence." } }] }), { status: 200 });
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: "Happy to help — are you looking for your next role or hiring?" } }] }), { status: 200 });
    }) as typeof fetch;
    const rescued = await generateDiscoveryReply({
      config: fallbackConfig,
      history: [{ role: "user", content: "Find me a job" }],
      intent: { audience: "talent" },
      userMessageCount: 1,
      remaining: 24,
      limit: 25,
      fetchImpl: guardedFetch,
    });
    expect(guardedCalls).toHaveLength(2);
    expect(rescued).toEqual({ text: "Happy to help — are you looking for your next role or hiring?", source: "model" });

    // When both models fail, an honest ModelUnavailableError is thrown — never a scripted reply.
    const allBroken = (async () => { throw new Error("network down"); }) as typeof fetch;
    let failed: ModelUnavailableError | null = null;
    try {
      await generateDiscoveryReply({
        config: fallbackConfig,
        history: [{ role: "user", content: "I'm hiring for a designer" }],
        intent: { audience: "hiring" },
        userMessageCount: 1,
        remaining: 24,
        limit: 25,
        fetchImpl: allBroken,
      });
    } catch (error) {
      failed = error as ModelUnavailableError;
    }
    expect(failed).toBeInstanceOf(ModelUnavailableError);
    expect(failed!.attempts.map((attempt) => attempt.provider)).toEqual(["fireworks", "deepseek"]);
  });
});
