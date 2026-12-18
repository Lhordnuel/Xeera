import type { ModelEndpoint, XeeraConfig } from "../config";

function usable(endpoint: ModelEndpoint | null | undefined): endpoint is ModelEndpoint {
  return Boolean(
    endpoint &&
      endpoint.provider &&
      endpoint.provider !== "deterministic" &&
      endpoint.apiKey &&
      endpoint.baseUrl &&
      endpoint.name,
  );
}

function sameEndpoint(a: ModelEndpoint, b: ModelEndpoint): boolean {
  return a.provider === b.provider && a.apiKey === b.apiKey && a.baseUrl === b.baseUrl && a.name === b.name;
}

/**
 * Ordered endpoints to try for a model call: the configured primary model
 * (Fireworks/Nexus or any OpenAI-compatible gateway), then the optional
 * fallback (DeepSeek) when one is configured. A deterministic/unconfigured
 * primary returns no endpoints, so no external call is made at all.
 */
export function modelEndpoints(model: XeeraConfig["model"]): ModelEndpoint[] {
  const primary: ModelEndpoint = {
    provider: model.provider,
    apiKey: model.apiKey,
    baseUrl: model.baseUrl,
    name: model.name,
  };
  if (!usable(primary)) return [];
  const endpoints: ModelEndpoint[] = [primary];
  if (usable(model.fallback) && !sameEndpoint(primary, model.fallback)) endpoints.push(model.fallback);
  return endpoints;
}

export function chatCompletionsUrl(endpoint: ModelEndpoint): string {
  return `${(endpoint.baseUrl ?? "").replace(/\/+$/, "")}/chat/completions`;
}

export function chatRequestBody(endpoint: ModelEndpoint, body: Record<string, unknown>): Record<string, unknown> {
  const payload: Record<string, unknown> = { ...body, model: endpoint.name };
  // DeepSeek accepts a thinking toggle; keep the fast non-reasoning mode for
  // short narrative/discovery replies, matching Vaultio's DeepSeek client.
  if (endpoint.provider === "deepseek") payload.thinking = { type: "disabled" };
  return payload;
}
