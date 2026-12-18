import { z } from "zod";
import type { ReportSummary } from "../../shared/domain";
import type { ModelEndpoint, XeeraConfig } from "../config";
import { chatCompletionsUrl, chatRequestBody, modelEndpoints } from "./endpoints";

const narrativeSchema = z
  .object({
    narrative: z.string().trim().min(1).max(1200),
  })
  .strict();

const DECISION_LANGUAGE =
  /\b(recommend|suggest|should|please|must|ought to|need to)\b[^.!?]{0,50}\b(reject|hire|hiring|decline|advance|shortlist|rank|ranked|select|choose|pick|prioriti[sz]e|disqualify)\b|(?:^|[.!?]\s+)(?:reject|hire|decline|advance|shortlist|rank|select|choose|pick|prioriti[sz]e|disqualify)\b[^.!?]{0,40}\b(candidate|applicant|profile|people|person|them|weakest|top|best|strongest)\b/i;

export interface NarrativeModelInfo {
  provider: string;
  model: string;
  prompt_version: string;
  used_for: string;
}

export interface NarrativeResult {
  narrative: string;
  model: NarrativeModelInfo;
  fallback_reason: string | null;
}

function failureLabel(reason: string): string {
  if (reason.startsWith("provider_http_")) return "provider error";
  if (reason === "empty_response") return "empty response";
  if (reason === "non_json_response") return "non-JSON";
  if (reason === "schema_rejected") return "schema rejected";
  if (reason === "decision_language") return "decision language";
  return "request failed";
}

/**
 * Optional model gateway for narrative only. It receives aggregate counts and
 * role context — never candidate text — and its output is schema-checked. The
 * primary model (Fireworks/Nexus) is tried first; if it fails, errors, times
 * out, or its output is rejected by the schema/guard, the optional fallback
 * (DeepSeek) is tried with the same checks. If every model fails, the
 * deterministic narrative is used. The model cannot change a finding, a label,
 * a ranking, or trigger an action.
 */
export async function generateNarrative(args: {
  summary: ReportSummary;
  config: XeeraConfig;
  fallbackNarrative: string;
  fetchImpl?: typeof fetch;
}): Promise<NarrativeResult> {
  const { summary, config, fallbackNarrative } = args;
  const fallbackModel: NarrativeModelInfo = {
    provider: "deterministic",
    model: "evidence-rules",
    prompt_version: "none",
    used_for: "labels, rationale, ranking, narrative (no model call)",
  };
  const endpoints = modelEndpoints(config.model);
  if (endpoints.length === 0) {
    return { narrative: fallbackNarrative, model: fallbackModel, fallback_reason: null };
  }
  const fetchImpl = args.fetchImpl ?? fetch;
  let failure: { endpoint: ModelEndpoint; reason: string } | null = null;

  for (const endpoint of endpoints) {
    const modelInfo: NarrativeModelInfo = {
      provider: endpoint.provider,
      model: endpoint.name ?? "unknown",
      prompt_version: "xeera-narrative/1.0",
      used_for: "narrative only (labels, ranking and actions remain deterministic)",
    };
    try {
      const response = await fetchImpl(chatCompletionsUrl(endpoint), {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${endpoint.apiKey}` },
        signal: AbortSignal.timeout(config.model.timeoutMs),
        body: JSON.stringify(
          chatRequestBody(endpoint, {
            temperature: 0.2,
            response_format: { type: "json_object" },
            messages: [
              {
                role: "system",
                content:
                  "You write a short recruiting screening summary. Use only the aggregate counts and role title provided. Never invent candidate details. Never recommend hiring, rejecting, or ranking people. Return JSON: {\"narrative\": string} with at most 120 words.",
              },
              {
                role: "user",
                content: JSON.stringify({
                  role_title: summary.role.title,
                  reviewed: summary.reviewed,
                  label_counts: summary.label_counts,
                  total_applicants: summary.total_applicants,
                  required_skills: summary.role.required_skills,
                }),
              },
            ],
          }),
        ),
      });
      if (!response.ok) {
        failure = { endpoint, reason: `provider_http_${response.status}` };
        continue;
      }
      const body = await response.json().catch(() => null);
      const content = body?.choices?.[0]?.message?.content;
      if (typeof content !== "string") {
        failure = { endpoint, reason: "empty_response" };
        continue;
      }
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(content);
      } catch {
        failure = { endpoint, reason: "non_json_response" };
        continue;
      }
      const parsed = narrativeSchema.safeParse(parsedJson);
      if (!parsed.success) {
        failure = { endpoint, reason: "schema_rejected" };
        continue;
      }
      if (DECISION_LANGUAGE.test(parsed.data.narrative)) {
        failure = { endpoint, reason: "decision_language" };
        continue;
      }
      return { narrative: parsed.data.narrative, model: modelInfo, fallback_reason: null };
    } catch (error) {
      failure = { endpoint, reason: error instanceof Error ? error.name : "request_failed" };
    }
  }

  const last = failure!;
  return {
    narrative: fallbackNarrative,
    model: {
      provider: last.endpoint.provider,
      model: last.endpoint.name ?? "unknown",
      prompt_version: "xeera-narrative/1.0",
      used_for: `narrative only (fallback: ${failureLabel(last.reason)})`,
    },
    fallback_reason: last.reason,
  };
}
