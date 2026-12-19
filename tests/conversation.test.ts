import { afterEach, describe, expect, it } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { XeeraConfig } from "../src/server/config";
import { generateConversationReply } from "../src/server/model/conversation";
import { ModelUnavailableError } from "../src/server/model/endpoints";
import { connectVaultio, createTestEnv, type TestEnv } from "./helpers/testEnv";

function modelConfig(baseUrl: string, fallbackBaseUrl?: string): XeeraConfig["model"] {
  return {
    provider: "openai-compatible",
    apiKey: "test-key",
    baseUrl,
    name: "test-model",
    timeoutMs: 3000,
    ...(fallbackBaseUrl
      ? { fallback: { provider: "deepseek", apiKey: "ds-key", baseUrl: fallbackBaseUrl, name: "deepseek-flash" } }
      : {}),
  };
}

function modelResponse(content: string, status = 200): Response {
  return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

interface ModelCall {
  url: string;
  body: any;
}

async function startModelServer(handler: (body: any) => { status?: number; content?: string }): Promise<{ url: string; calls: ModelCall[]; close: () => Promise<void> }> {
  const calls: ModelCall[] = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      let body: any = null;
      try { body = JSON.parse(raw); } catch { /* ignore */ }
      calls.push({ url: req.url ?? "", body });
      const out = handler(body);
      res.writeHead(out.status ?? 200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: out.content ?? "" } }] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    calls,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

describe("generateConversationReply", () => {
  it("uses DeepSeek when the primary model fails", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = (async (url: any, init: any) => {
      calls.push({ url: String(url), init });
      if (String(url).startsWith("https://primary.test")) return modelResponse("", 503);
      return modelResponse("Hey — here is a real answer to your question.");
    }) as unknown as typeof fetch;
    const result = await generateConversationReply({
      config: {
        model: {
          provider: "fireworks",
          apiKey: "fw_key",
          baseUrl: "https://primary.test/v1",
          name: "nexus",
          timeoutMs: 2000,
          fallback: { provider: "deepseek", apiKey: "ds_key", baseUrl: "https://api.deepseek.com", name: "deepseek-flash" },
        },
      } as XeeraConfig,
      system: "You are Xeera.",
      turns: [{ role: "user", content: "How does this work?" }],
      fetchImpl,
    });
    expect(result).toEqual({ text: "Hey — here is a real answer to your question.", provider: "deepseek", model: "deepseek-flash" });
    expect(calls).toHaveLength(2);
    expect(JSON.parse(String(calls[1].init.body))).toMatchObject({
      model: "deepseek-flash",
      thinking: { type: "disabled" },
    });
    expect((calls[1].init.headers as Record<string, string>).Authorization).toBe("Bearer ds_key");
  });

  it("throws ModelUnavailableError when every endpoint fails", async () => {
    const fetchImpl = (async () => { throw new TypeError("fetch failed"); }) as unknown as typeof fetch;
    let error: ModelUnavailableError | null = null;
    try {
      await generateConversationReply({
        config: {
          model: {
            provider: "fireworks",
            apiKey: "fw_key",
            baseUrl: "https://primary.test/v1",
            name: "nexus",
            timeoutMs: 2000,
            fallback: { provider: "deepseek", apiKey: "ds_key", baseUrl: "https://api.deepseek.com", name: "deepseek-flash" },
          },
        } as XeeraConfig,
        system: "You are Xeera.",
        turns: [{ role: "user", content: "Hi" }],
        fetchImpl,
      });
    } catch (caught) {
      error = caught as ModelUnavailableError;
    }
    expect(error).toBeInstanceOf(ModelUnavailableError);
    expect(error!.attempts.map((attempt) => attempt.provider)).toEqual(["fireworks", "deepseek"]);
  });
});

describe("workspace chat answers with the model (no scripted fallback)", () => {
  let env: TestEnv | null = null;
  let modelServer: Awaited<ReturnType<typeof startModelServer>> | null = null;
  afterEach(async () => {
    if (env) await env.cleanup();
    env = null;
    if (modelServer) await modelServer.close();
    modelServer = null;
  });

  it("answers a free-form question naturally instead of returning a canned line", async () => {
    modelServer = await startModelServer(() => ({
      content: "Honestly? I'm not a normal ATS — I read Vaultio-verified evidence and show what's actually proven.",
    }));
    env = await createTestEnv({ config: { model: modelConfig(modelServer.url) } });
    const cookie = await env.login("recruiter@acme.xeera.dev");
    const created = await env.json("/api/conversations", { method: "POST", cookie, body: {} });
    const conversationId = created.body.data.id;
    const sent = await env.json(`/api/conversations/${conversationId}/messages`, {
      method: "POST",
      cookie,
      body: { content: "How are you different from a normal ATS?" },
    });
    expect(sent.status).toBe(200);
    const last = sent.body.data.messages.at(-1);
    expect(last.role).toBe("assistant");
    expect(last.content).toBe("Honestly? I'm not a normal ATS — I read Vaultio-verified evidence and show what's actually proven.");
    expect(last.content).not.toMatch(/Choose a role to screen/);
    expect(last.metadata.actions ?? []).toEqual([]);
    expect(modelServer.calls).toHaveLength(1);
    expect(modelServer.calls[0].body.messages[0].role).toBe("system");
    expect(modelServer.calls[0].body.messages[0].content).toMatch(/never invent Vaultio data/i);
    expect(modelServer.calls[0].body.messages.at(-1)).toEqual({ role: "user", content: "How are you different from a normal ATS?" });
  });

  it("sends the persona and saved memory to the model and answers a how-do-you question instead of hijacking it", async () => {
    modelServer = await startModelServer(() => ({
      content: "Honestly? I read the applicants on the role and their Vaultio-verified evidence, then label each requirement.",
    }));
    env = await createTestEnv({ config: { model: modelConfig(modelServer.url) } });
    await connectVaultio(env);
    const cookie = await env.login("recruiter@acme.xeera.dev");
    await env.json("/api/memories", {
      method: "POST",
      cookie,
      body: { kind: "style", content: "Prefers short, direct answers" },
    });
    const created = await env.json("/api/conversations", { method: "POST", cookie, body: {} });
    const sent = await env.json(`/api/conversations/${created.body.data.id}/messages`, {
      method: "POST",
      cookie,
      body: { content: "How do you screen applicants?" },
    });
    expect(sent.status).toBe(200);
    expect(sent.body.data.messages.at(-1).content).toBe(
      "Honestly? I read the applicants on the role and their Vaultio-verified evidence, then label each requirement.",
    );
    expect(modelServer.calls).toHaveLength(1);
    const system: string = modelServer.calls[0].body.messages[0].content;
    expect(system).toMatch(/not a yes-man/i);
    expect(system).toMatch(/hold your position/i);
    expect(system).toMatch(/magnetic in a healthy way/i);
    expect(system).toMatch(/never invent Vaultio data/i);
    expect(system).toMatch(/What you remember about this user/i);
    expect(system).toContain("Prefers short, direct answers");
    expect(system).toMatch(/This message is free-form, not a workflow command/i);
  });

  it("falls back to DeepSeek when the primary model fails", async () => {
    modelServer = await startModelServer((body) => {
      if (body.model === "test-model") return { status: 503 };
      return { content: "DeepSeek here — happy to explain how the evidence screening works." };
    });
    env = await createTestEnv({ config: { model: modelConfig(modelServer.url, modelServer.url) } });
    const cookie = await env.login("recruiter@acme.xeera.dev");
    const created = await env.json("/api/conversations", { method: "POST", cookie, body: {} });
    const sent = await env.json(`/api/conversations/${created.body.data.id}/messages`, {
      method: "POST",
      cookie,
      body: { content: "What happens after I pick a role?" },
    });
    expect(sent.status).toBe(200);
    expect(sent.body.data.messages.at(-1).content).toBe("DeepSeek here — happy to explain how the evidence screening works.");
    expect(modelServer.calls.map((call) => call.body.model)).toEqual(["test-model", "deepseek-flash"]);
  });

  it("returns a retryable error and keeps the conversation clean when every model fails", async () => {
    modelServer = await startModelServer(() => ({ status: 503 }));
    env = await createTestEnv({ config: { model: modelConfig(modelServer.url, modelServer.url) } });
    const cookie = await env.login("recruiter@acme.xeera.dev");
    const created = await env.json("/api/conversations", { method: "POST", cookie, body: {} });
    const conversationId = created.body.data.id;
    const failed = await env.json(`/api/conversations/${conversationId}/messages`, {
      method: "POST",
      cookie,
      body: { content: "Explain how screening works" },
    });
    expect(failed.status).toBe(503);
    expect(failed.body.error.code).toBe("model_unavailable");
    expect(failed.body.error.message).toMatch(/temporarily unavailable/i);
    const detail = await env.json(`/api/conversations/${conversationId}`, { cookie });
    expect(detail.body.data.messages).toHaveLength(0);
  });

  it("returns 503 for discovery messages when every model fails, without consuming the allowance", async () => {
    modelServer = await startModelServer(() => ({ status: 503 }));
    env = await createTestEnv({ config: { model: modelConfig(modelServer.url, modelServer.url) } });
    const start = await env.json("/api/discovery/session", { headers: { "x-forwarded-for": "203.0.113.77" } });
    const setCookie = start.response.headers.getSetCookie ? start.response.headers.getSetCookie() : [start.response.headers.get("set-cookie") ?? ""];
    const match = /xeera_discovery=([^;]+)/.exec(setCookie.join("; "));
    const cookie = `xeera_discovery=${match![1]}`;
    const failed = await env.json("/api/discovery/messages", {
      method: "POST",
      cookie,
      headers: { "x-forwarded-for": "203.0.113.77" },
      body: { content: "What can you do for me?" },
    });
    expect(failed.status).toBe(503);
    expect(failed.body.error.code).toBe("model_unavailable");
    const after = await env.json("/api/discovery/session", { cookie, headers: { "x-forwarded-for": "203.0.113.77" } });
    expect(after.body.data.remaining).toBe(25);
    expect(after.body.data.messages).toHaveLength(1);
  });
});
