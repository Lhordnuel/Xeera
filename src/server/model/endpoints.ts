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
  if (!usable(primary)) {
    // A deterministic/unconfigured primary means "no model configured" for
    // callers that check modelConfigured(); but if a real fallback endpoint is
    // configured, use it rather than pretending no model exists.
    if (model.provider !== "deterministic" && usable(model.fallback)) return [model.fallback];
    return [];
  }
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

export interface ModelAttemptFailure {
  provider: string;
  model: string | null;
  reason: string;
}

/**
 * Thrown when a model is configured but every endpoint (primary + fallback)
 * failed, timed out or produced output rejected by the caller's checks.
 * Callers surface an honest retryable error; they never substitute scripted
 * text for a model answer.
 */
export class ModelUnavailableError extends Error {
  readonly code = "model_unavailable";
  readonly status = 503;
  readonly attempts: ModelAttemptFailure[];
  constructor(attempts: ModelAttemptFailure[], message = "Xeera's AI is temporarily unavailable. Please try again in a moment.") {
    super(message);
    this.name = "ModelUnavailableError";
    this.attempts = attempts;
  }
}

export type ModelAcceptResult<T> = { ok: true; value: T } | { ok: false; reason: string };

/**
 * Ask the primary model, then the fallback model if the primary fails (HTTP
 * error, network error, timeout, empty body, or output rejected by `accept`).
 * Returns the first accepted value together with the endpoint that produced
 * it, or throws ModelUnavailableError when no configured endpoint succeeds.
 */
export async function generateModelValue<T>(args: {
  model: XeeraConfig["model"];
  fetchImpl?: typeof fetch;
  buildBody: (endpoint: ModelEndpoint) => Record<string, unknown>;
  accept: (content: string, endpoint: ModelEndpoint) => ModelAcceptResult<T>;
  timeoutMs?: number;
}): Promise<{ value: T; endpoint: ModelEndpoint }> {
  const endpoints = modelEndpoints(args.model);
  if (endpoints.length === 0) {
    throw new ModelUnavailableError([], "No AI model is configured for Xeera.");
  }
  const fetchImpl = args.fetchImpl ?? fetch;
  const attempts: ModelAttemptFailure[] = [];
  for (const endpoint of endpoints) {
    try {
      const response = await fetchImpl(chatCompletionsUrl(endpoint), {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${endpoint.apiKey}` },
        signal: AbortSignal.timeout(args.timeoutMs ?? args.model.timeoutMs),
        body: JSON.stringify(chatRequestBody(endpoint, args.buildBody(endpoint))),
      });
      if (!response.ok) {
        attempts.push({ provider: endpoint.provider, model: endpoint.name, reason: `provider_http_${response.status}` });
        continue;
      }
      const body = await response.json().catch(() => null);
      const content = body?.choices?.[0]?.message?.content;
      if (typeof content !== "string" || !content.trim()) {
        attempts.push({ provider: endpoint.provider, model: endpoint.name, reason: "empty_response" });
        continue;
      }
      const accepted = args.accept(content, endpoint);
      if (!accepted.ok) {
        attempts.push({ provider: endpoint.provider, model: endpoint.name, reason: accepted.reason });
        continue;
      }
      return { value: accepted.value, endpoint };
    } catch (error) {
      attempts.push({
        provider: endpoint.provider,
        model: endpoint.name,
        reason: error instanceof Error ? error.name : "request_failed",
      });
    }
  }
  throw new ModelUnavailableError(attempts);
}
