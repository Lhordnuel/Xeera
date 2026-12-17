import { z } from "zod";
import type { ReportSummary } from "../../shared/domain";
import type { XeeraConfig } from "../config";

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

/**
 * Optional model gateway for narrative only. It receives aggregate counts and
 * role context — never candidate text — and its output is schema-checked. Any
 * failure falls back to the deterministic narrative. The model cannot change a
 * finding, a label, a ranking, or trigger an action.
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
  const { provider, apiKey, baseUrl, name, timeoutMs } = config.model;
  if (provider === "deterministic" || !apiKey || !baseUrl || !name) {
    return { narrative: fallbackNarrative, model: fallbackModel, fallback_reason: null };
  }

  const modelInfo: NarrativeModelInfo = {
    provider,
    model: name,
    prompt_version: "xeera-narrative/1.0",
    used_for: "narrative only (labels, ranking and actions remain deterministic)",
  };
  const fetchImpl = args.fetchImpl ?? fetch;

  try {
    const response = await fetchImpl(`${baseUrl.replace(/\/+$/, "")}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(timeoutMs),
      body: JSON.stringify({
        model: name,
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
    });
    if (!response.ok) {
      return { narrative: fallbackNarrative, model: { ...modelInfo, used_for: "narrative only (fallback: provider error)" }, fallback_reason: `provider_http_${response.status}` };
    }
    const body = await response.json().catch(() => null);
    const content = body?.choices?.[0]?.message?.content;
    if (typeof content !== "string") {
      return { narrative: fallbackNarrative, model: { ...modelInfo, used_for: "narrative only (fallback: empty response)" }, fallback_reason: "empty_response" };
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(content);
    } catch {
      return { narrative: fallbackNarrative, model: { ...modelInfo, used_for: "narrative only (fallback: non-JSON)" }, fallback_reason: "non_json_response" };
    }
    const parsed = narrativeSchema.safeParse(parsedJson);
    if (!parsed.success) {
      return { narrative: fallbackNarrative, model: { ...modelInfo, used_for: "narrative only (fallback: schema rejected)" }, fallback_reason: "schema_rejected" };
    }
    if (DECISION_LANGUAGE.test(parsed.data.narrative)) {
      return { narrative: fallbackNarrative, model: { ...modelInfo, used_for: "narrative only (fallback: decision language)" }, fallback_reason: "decision_language" };
    }
    return { narrative: parsed.data.narrative, model: modelInfo, fallback_reason: null };
  } catch (error) {
    return {
      narrative: fallbackNarrative,
      model: { ...modelInfo, used_for: "narrative only (fallback: request failed)" },
      fallback_reason: error instanceof Error ? error.name : "request_failed",
    };
  }
}
