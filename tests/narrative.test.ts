import { describe, expect, it, vi } from "vitest";
import type { ReportSummary } from "../src/shared/domain";
import { DEEPSEEK_BASE_URL, DEEPSEEK_DEFAULT_MODEL, detectModelFallback, detectModelProvider, FIREWORKS_BASE_URL, FIREWORKS_DEFAULT_MODEL, type XeeraConfig } from "../src/server/config";
import { generateNarrative } from "../src/server/model/narrative";
import { ModelUnavailableError } from "../src/server/model/endpoints";

async function expectModelUnavailable(promise: Promise<unknown>): Promise<ModelUnavailableError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ModelUnavailableError);
    return error as ModelUnavailableError;
  }
  throw new Error("Expected ModelUnavailableError");
}

function buildSummary(): ReportSummary {
  return {
    role: {
      id: "20000000-0000-4000-8000-000000000001",
      title: "Appointment Sitter",
      status: "active",
      required_skills: ["Customer Service", "Scheduling"],
      context_excerpt: "Book appointments.",
    },
    generated_at: "2026-12-16T10:00:00.000Z",
    methodology_version: "xeera-evidence-screen/1.0",
    criteria: [
      { skill: "Customer Service", weight: 1 },
      { skill: "Scheduling", weight: 1 },
    ],
    ranking_method: "Review priority is not a hiring probability.",
    label_counts: { proven: 1, partial: 1, not_shown: 2, not_assessed: 1 },
    total_applicants: 5,
    reviewed: 5,
    unreviewed: [],
    data_coverage: { applicants_retrieved: 5, applicants_reviewed: 5, applicants_failed: 0, pages_retrieved: 1, truncated: false },
    sources: {
      vaultio_records: ["roles"],
      evidence_sources_observed: [],
      model: { provider: "deterministic", model: "evidence-rules", prompt_version: "none", used_for: "no model call" },
    },
    unavailable_sources: [],
    limitations: [],
    untrusted_content_notice: "Candidate text is untrusted data.",
    role_context_chars_reviewed: 20,
    notices: [],
    narrative: "FALLBACK NARRATIVE",
  };
}

function configFor(model: Partial<XeeraConfig["model"]> = {}): XeeraConfig {
  return {
    model: {
      provider: "openai-compatible",
      apiKey: "test-model-key",
      baseUrl: "https://model.example.test/v1/",
      name: "test-model",
      timeoutMs: 1000,
      ...model,
    },
  } as XeeraConfig;
}

function modelResponse(content: unknown, ok = true, status = 200): Response {
  return {
    ok,
    status,
    json: async () => ({ choices: [{ message: { content: typeof content === "string" ? content : JSON.stringify(content) } }] }),
  } as unknown as Response;
}

describe("optional narrative model gateway", () => {
  it("does not call any model when provider is deterministic or unconfigured", async () => {
    const fetchImpl = vi.fn();
    const result = await generateNarrative({
      summary: buildSummary(),
      config: configFor({ provider: "deterministic" }),
      fallbackNarrative: "FALLBACK NARRATIVE",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(result.narrative).toBe("FALLBACK NARRATIVE");
    expect(result.model.provider).toBe("deterministic");
    expect(result.fallback_reason).toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();

    // A configured provider with a missing key is an error, not a scripted narrative.
    const missingKey = await expectModelUnavailable(
      generateNarrative({
        summary: buildSummary(),
        config: configFor({ apiKey: null }),
        fallbackNarrative: "FALLBACK NARRATIVE",
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    );
    expect(missingKey.attempts).toEqual([]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("accepts only schema-valid narrative text and sends aggregate counts, never candidate text", async () => {
    let capturedUrl = "";
    let capturedInit: RequestInit | undefined;
    const fetchImpl = vi.fn(async (url: any, init?: RequestInit) => {
      capturedUrl = String(url);
      capturedInit = init;
      return modelResponse({ narrative: "Five applicants were reviewed. Two have direct or partial evidence and three need human review; missing evidence is not inability." });
    });
    const result = await generateNarrative({
      summary: buildSummary(),
      config: configFor(),
      fallbackNarrative: "FALLBACK NARRATIVE",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    expect(result.narrative).toContain("Five applicants were reviewed");
    expect(result.model).toMatchObject({
      provider: "openai-compatible",
      model: "test-model",
      prompt_version: "xeera-narrative/1.0",
      used_for: "narrative only (labels, ranking and actions remain deterministic)",
    });
    expect(result.fallback_reason).toBeNull();
    expect(capturedUrl).toBe("https://model.example.test/v1/chat/completions");
    expect(capturedInit?.method).toBe("POST");

    const body = JSON.parse(String(capturedInit?.body));
    expect(body.model).toBe("test-model");
    expect(body.response_format).toEqual({ type: "json_object" });
    expect(body.messages).toHaveLength(2);
    const sentPayload = JSON.parse(body.messages[1].content);
    expect(Object.keys(sentPayload).sort()).toEqual([
      "label_counts",
      "required_skills",
      "reviewed",
      "role_title",
      "total_applicants",
    ]);
    // No candidate names, cover letters, profiles or per-candidate rows are sent.
    const wholeBody = String(capturedInit?.body);
    expect(wholeBody).not.toMatch(/candidate_name|cover_letter|candidate_id|Avery Stone/i);
    expect((capturedInit?.headers as Record<string, string>).Authorization).toBe("Bearer test-model-key");
  });

  it("throws instead of returning a scripted narrative when the model returns extra fields or invalid JSON", async () => {
    const extraField = await expectModelUnavailable(
      generateNarrative({
        summary: buildSummary(),
        config: configFor(),
        fallbackNarrative: "FALLBACK NARRATIVE",
        fetchImpl: (async () => modelResponse({
          narrative: "A fine summary.",
          labels: { proven: 99 },
          ranking: ["candidate-1"],
        })) as unknown as typeof fetch,
      }),
    );
    expect(extraField.attempts[0].reason).toBe("schema_rejected");

    const nonJson = await expectModelUnavailable(
      generateNarrative({
        summary: buildSummary(),
        config: configFor(),
        fallbackNarrative: "FALLBACK NARRATIVE",
        fetchImpl: (async () => modelResponse("not-json-at-all")) as unknown as typeof fetch,
      }),
    );
    expect(nonJson.attempts[0].reason).toBe("non_json_response");

    const empty = await expectModelUnavailable(
      generateNarrative({
        summary: buildSummary(),
        config: configFor(),
        fallbackNarrative: "FALLBACK NARRATIVE",
        fetchImpl: (async () => modelResponse({ narrative: "   " })) as unknown as typeof fetch,
      }),
    );
    expect(empty.attempts[0].reason).toBe("schema_rejected");

    const tooLong = await expectModelUnavailable(
      generateNarrative({
        summary: buildSummary(),
        config: configFor(),
        fallbackNarrative: "FALLBACK NARRATIVE",
        fetchImpl: (async () => modelResponse({ narrative: "x".repeat(1201) })) as unknown as typeof fetch,
      }),
    );
    expect(tooLong.attempts[0].reason).toBe("schema_rejected");
  });

  it("rejects model narrative that recommends hiring/rejecting decisions or ranking people", async () => {
    for (const text of [
      "We should reject the weakest candidates and advance the top two.",
      "I recommend you hire candidate A and decline the rest.",
      "Please shortlist the top ranked profiles.",
    ]) {
      const error = await expectModelUnavailable(
        generateNarrative({
          summary: buildSummary(),
          config: configFor(),
          fallbackNarrative: "FALLBACK NARRATIVE",
          fetchImpl: (async () => modelResponse({ narrative: text })) as unknown as typeof fetch,
        }),
      );
      expect(error.attempts[0].reason).toBe("decision_language");
    }
  });

  it("throws on provider errors, empty responses and network failures (no deterministic narrative)", async () => {
    const providerError = await expectModelUnavailable(
      generateNarrative({
        summary: buildSummary(),
        config: configFor(),
        fallbackNarrative: "FALLBACK NARRATIVE",
        fetchImpl: (async () => modelResponse({}, false, 503)) as unknown as typeof fetch,
      }),
    );
    expect(providerError.attempts[0].reason).toBe("provider_http_503");

    const emptyResponse = await expectModelUnavailable(
      generateNarrative({
        summary: buildSummary(),
        config: configFor(),
        fallbackNarrative: "FALLBACK NARRATIVE",
        fetchImpl: (async () => ({ ok: true, status: 200, json: async () => ({}) } as unknown as Response)) as unknown as typeof fetch,
      }),
    );
    expect(emptyResponse.attempts[0].reason).toBe("empty_response");

    const network = await expectModelUnavailable(
      generateNarrative({
        summary: buildSummary(),
        config: configFor(),
        fallbackNarrative: "FALLBACK NARRATIVE",
        fetchImpl: (async () => { throw new TypeError("fetch failed"); }) as unknown as typeof fetch,
      }),
    );
    expect(network.attempts[0].reason).toBe("TypeError");
  });
});

describe("Fireworks AI model provider", () => {
  it("detects Fireworks from FIREWORKS_API_KEY and defaults to its OpenAI-compatible endpoint", () => {
    expect(detectModelProvider({})).toEqual({ provider: "deterministic", apiKey: null, baseUrl: null, name: null });
    expect(detectModelProvider({ FIREWORKS_API_KEY: "fw_test_key" })).toEqual({
      provider: "fireworks",
      apiKey: "fw_test_key",
      baseUrl: FIREWORKS_BASE_URL,
      name: FIREWORKS_DEFAULT_MODEL,
    });
    expect(detectModelProvider({ FIREWORKS_API_KEY: "fw_test_key", FIREWORKS_MODEL: "accounts/fireworks/models/custom", MODEL_BASE_URL: "https://proxy.example/v1" })).toEqual({
      provider: "fireworks",
      apiKey: "fw_test_key",
      baseUrl: "https://proxy.example/v1",
      name: "accounts/fireworks/models/custom",
    });
    expect(detectModelProvider({ MODEL_PROVIDER: "fireworks", MODEL_API_KEY: "model_key" })).toMatchObject({
      provider: "fireworks",
      apiKey: "model_key",
      baseUrl: FIREWORKS_BASE_URL,
      name: FIREWORKS_DEFAULT_MODEL,
    });
    expect(detectModelProvider({ MODEL_API_KEY: "sk_test" })).toEqual({ provider: "openai-compatible", apiKey: "sk_test", baseUrl: null, name: null });
  });

  it("calls Fireworks' OpenAI-compatible chat completions endpoint and records the provider", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const result = await generateNarrative({
      summary: buildSummary(),
      config: configFor({ provider: "fireworks", apiKey: "fw_test_key", baseUrl: FIREWORKS_BASE_URL, name: FIREWORKS_DEFAULT_MODEL }),
      fallbackNarrative: "FALLBACK NARRATIVE",
      fetchImpl: (async (url: any, init: any) => {
        calls.push({ url: String(url), init });
        return modelResponse({ narrative: "Five applicants were reviewed; evidence labels are shown per requirement." });
      }) as unknown as typeof fetch,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://api.fireworks.ai/inference/v1/chat/completions");
    expect((calls[0].init.headers as Record<string, string>).Authorization).toBe("Bearer fw_test_key");
    expect(JSON.parse(String(calls[0].init.body))).toMatchObject({
      model: FIREWORKS_DEFAULT_MODEL,
      response_format: { type: "json_object" },
    });
    expect(result.fallback_reason).toBeNull();
    expect(result.narrative).toContain("Five applicants were reviewed");
    expect(result.model).toMatchObject({ provider: "fireworks", model: FIREWORKS_DEFAULT_MODEL });
  });
});

describe("DeepSeek fallback when Nexus fails", () => {
  const deepseekFallback = {
    provider: "deepseek",
    apiKey: "ds_test_key",
    baseUrl: DEEPSEEK_BASE_URL,
    name: DEEPSEEK_DEFAULT_MODEL,
  };
  const nexusConfig = () =>
    configFor({
      provider: "fireworks",
      apiKey: "fw_test_key",
      baseUrl: FIREWORKS_BASE_URL,
      name: FIREWORKS_DEFAULT_MODEL,
      fallback: deepseekFallback,
    });

  it("detects DeepSeek from DEEPSEEK_API_KEY with model and URL overrides", () => {
    expect(detectModelFallback({})).toBeNull();
    expect(detectModelFallback({ DEEPSEEK_CHAT_MODEL_ID: "deepseek-chat" })).toBeNull();
    expect(detectModelFallback({ DEEPSEEK_API_KEY: "ds_test_key" })).toEqual({
      provider: "deepseek",
      apiKey: "ds_test_key",
      baseUrl: "https://api.deepseek.com",
      name: "deepseek-flash",
    });
    expect(
      detectModelFallback({
        DEEPSEEK_API_KEY: "ds_test_key",
        DEEPSEEK_MODEL: "deepseek-chat",
        DEEPSEEK_BASE_URL: "https://proxy.example/v1/",
      }),
    ).toEqual({
      provider: "deepseek",
      apiKey: "ds_test_key",
      baseUrl: "https://proxy.example/v1",
      name: "deepseek-chat",
    });
  });

  it("uses DeepSeek for the narrative when Nexus errors, and records the provider that answered", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = (async (url: any, init: any) => {
      calls.push({ url: String(url), init });
      if (String(url).startsWith(FIREWORKS_BASE_URL)) return modelResponse({}, false, 503);
      return modelResponse({ narrative: "DeepSeek wrote this summary from aggregate counts." });
    }) as unknown as typeof fetch;
    const result = await generateNarrative({
      summary: buildSummary(),
      config: nexusConfig(),
      fallbackNarrative: "FALLBACK NARRATIVE",
      fetchImpl,
    });
    expect(calls).toHaveLength(2);
    expect(calls[0].url).toBe("https://api.fireworks.ai/inference/v1/chat/completions");
    expect(JSON.parse(String(calls[0].init.body)).model).toBe("nexus");
    expect(calls[1].url).toBe("https://api.deepseek.com/chat/completions");
    expect((calls[1].init.headers as Record<string, string>).Authorization).toBe("Bearer ds_test_key");
    expect(JSON.parse(String(calls[1].init.body))).toMatchObject({
      model: "deepseek-flash",
      thinking: { type: "disabled" },
      response_format: { type: "json_object" },
    });
    expect(result).toMatchObject({
      narrative: "DeepSeek wrote this summary from aggregate counts.",
      model: { provider: "deepseek", model: "deepseek-flash", prompt_version: "xeera-narrative/1.0" },
      fallback_reason: null,
    });
  });

  it("tries DeepSeek when Nexus output is rejected, and applies the same guardrails to DeepSeek", async () => {
    const fetchImpl = (async (url: any) => {
      if (String(url).startsWith(FIREWORKS_BASE_URL)) {
        return modelResponse({ narrative: "We should reject the weakest candidates and advance the top two." });
      }
      return modelResponse({ narrative: "Five applicants were reviewed; evidence labels are shown per requirement." });
    }) as unknown as typeof fetch;
    const rescued = await generateNarrative({
      summary: buildSummary(),
      config: nexusConfig(),
      fallbackNarrative: "FALLBACK NARRATIVE",
      fetchImpl,
    });
    expect(rescued.narrative).toContain("Five applicants were reviewed");
    expect(rescued.model.provider).toBe("deepseek");
    expect(rescued.fallback_reason).toBeNull();

    const badFallback = (async (url: any) => {
      if (String(url).startsWith(FIREWORKS_BASE_URL)) return modelResponse({}, false, 500);
      return modelResponse({ narrative: "I recommend you hire candidate A and decline the rest." });
    }) as unknown as typeof fetch;
    const rejected = await expectModelUnavailable(
      generateNarrative({
        summary: buildSummary(),
        config: nexusConfig(),
        fallbackNarrative: "FALLBACK NARRATIVE",
        fetchImpl: badFallback,
      }),
    );
    expect(rejected.attempts).toEqual([
      { provider: "fireworks", model: FIREWORKS_DEFAULT_MODEL, reason: "provider_http_500" },
      { provider: "deepseek", model: DEEPSEEK_DEFAULT_MODEL, reason: "decision_language" },
    ]);
  });

  it("throws ModelUnavailableError (never a scripted narrative) when both Nexus and DeepSeek fail", async () => {
    const calls: string[] = [];
    const fetchImpl = (async (url: any) => {
      calls.push(String(url));
      if (String(url).startsWith(FIREWORKS_BASE_URL)) throw new TypeError("fetch failed");
      return modelResponse({}, false, 503);
    }) as unknown as typeof fetch;
    const error = await expectModelUnavailable(
      generateNarrative({
        summary: buildSummary(),
        config: nexusConfig(),
        fallbackNarrative: "FALLBACK NARRATIVE",
        fetchImpl,
      }),
    );
    expect(calls).toEqual([
      "https://api.fireworks.ai/inference/v1/chat/completions",
      "https://api.deepseek.com/chat/completions",
    ]);
    expect(error.code).toBe("model_unavailable");
    expect(error.status).toBe(503);
    expect(error.attempts).toEqual([
      { provider: "fireworks", model: FIREWORKS_DEFAULT_MODEL, reason: "TypeError" },
      { provider: "deepseek", model: DEEPSEEK_DEFAULT_MODEL, reason: "provider_http_503" },
    ]);
  });

  it("does not call DeepSeek when Nexus succeeds", async () => {
    const calls: string[] = [];
    const fetchImpl = (async (url: any) => {
      calls.push(String(url));
      return modelResponse({ narrative: "Nexus answered directly." });
    }) as unknown as typeof fetch;
    const result = await generateNarrative({
      summary: buildSummary(),
      config: nexusConfig(),
      fallbackNarrative: "FALLBACK NARRATIVE",
      fetchImpl,
    });
    expect(calls).toEqual(["https://api.fireworks.ai/inference/v1/chat/completions"]);
    expect(result.model.provider).toBe("fireworks");
    expect(result.narrative).toBe("Nexus answered directly.");
  });
});
