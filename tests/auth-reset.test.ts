import { afterEach, describe, expect, it } from "vitest";
import { createTestEnv, TEST_PASSWORD, type TestEnv } from "./helpers/testEnv";

let env: TestEnv | null = null;
afterEach(async () => {
  if (env) await env.cleanup();
  env = null;
});

describe("password reset", () => {
  it("issues a one-time reset link, resets the password, and revokes sessions", async () => {
    env = await createTestEnv();
    const cookie = await env.login("maya@talent.xeera.dev");

    const unknown = await env.json("/api/auth/forgot-password", { method: "POST", body: { email: "nobody@example.com" } });
    expect(unknown.status).toBe(200);
    expect(unknown.body.data.reset_url).toBeUndefined();
    expect(unknown.body.data.message).toMatch(/If an account exists/i);

    const invalidEmail = await env.json("/api/auth/forgot-password", { method: "POST", body: { email: "not-an-email" } });
    expect(invalidEmail.status).toBe(400);

    const forgot = await env.json("/api/auth/forgot-password", { method: "POST", body: { email: "maya@talent.xeera.dev" } });
    expect(forgot.status).toBe(200);
    expect(forgot.body.data.email_configured).toBe(false);
    const resetUrl: string = forgot.body.data.reset_url;
    expect(resetUrl).toMatch(/^http:\/\/localhost:8787\/\?reset_token=/);
    const token = new URL(resetUrl).searchParams.get("reset_token")!;

    // Only the hash of the token is stored.
    const rows = await env.services.db.all<any>(`SELECT * FROM password_reset_tokens`);
    expect(rows).toHaveLength(1);
    expect(rows[0].token_hash).not.toBe(token);
    expect(JSON.stringify(rows)).not.toContain(token);

    const weak = await env.json("/api/auth/reset-password", { method: "POST", body: { token, new_password: "short" } });
    expect(weak.status).toBe(400);
    const badToken = await env.json("/api/auth/reset-password", { method: "POST", body: { token: "nope", new_password: "new-password-123" } });
    expect(badToken.status).toBe(400);
    expect(badToken.body.error.code).toBe("invalid_token");

    const reset = await env.json("/api/auth/reset-password", { method: "POST", body: { token, new_password: "new-password-123" } });
    expect(reset.status).toBe(200);
    expect(reset.body.data).toEqual({ ok: true, email: "maya@talent.xeera.dev" });

    // Existing sessions are revoked; the old password fails and the new one works.
    expect((await env.json("/api/session", { cookie })).status).toBe(401);
    expect((await env.json("/api/auth/login", { method: "POST", body: { email: "maya@talent.xeera.dev", password: TEST_PASSWORD } })).status).toBe(401);
    expect((await env.json("/api/auth/login", { method: "POST", body: { email: "maya@talent.xeera.dev", password: "new-password-123" } })).status).toBe(200);

    // The token is one-time.
    const replay = await env.json("/api/auth/reset-password", { method: "POST", body: { token, new_password: "another-password-456" } });
    expect(replay.status).toBe(400);
    expect(replay.body.error.code).toBe("invalid_token");
  });

  it("hides the reset link when exposeResetLink is off and emails it through Resend when configured", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    env = await createTestEnv({
      config: { email: { resendApiKey: "re_test_key", from: "Xeera <no-reply@xeera.dev>", exposeResetLink: false } },
    });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (url: any, init: any) => {
      calls.push({ url: String(url), init });
      return new Response(JSON.stringify({ id: "email_1" }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    try {
      const forgot = await env.json("/api/auth/forgot-password", { method: "POST", body: { email: "maya@talent.xeera.dev" } });
      expect(forgot.status).toBe(200);
      expect(forgot.body.data.reset_url).toBeUndefined();
      expect(forgot.body.data.email_configured).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
    }
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://api.resend.com/emails");
    expect((calls[0].init.headers as Record<string, string>).Authorization).toBe("Bearer re_test_key");
    const body = JSON.parse(String(calls[0].init.body));
    expect(body.to).toEqual(["maya@talent.xeera.dev"]);
    expect(body.subject).toMatch(/Reset your Xeera password/i);
    const token = /reset_token=([A-Za-z0-9_-]+)/.exec(body.text)![1];
    const reset = await env.json("/api/auth/reset-password", { method: "POST", body: { token, new_password: "emailed-password-123" } });
    expect(reset.status).toBe(200);
  });
});
