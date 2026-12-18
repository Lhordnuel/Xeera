import { z } from "zod";
import type { ReportSummary } from "../../shared/domain";
import type { XeeraConfig } from "../config";
import { generateModelValue, type ModelAcceptResult } from "./endpoints";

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
 * Model gateway for the report narrative only. It receives aggregate counts
 * and role context — never candidate text — and its output is schema- and
 * language-checked. The primary model (Fireworks/Nexus) is tried first; if it
 * fails, errors, times out, or its output is rejected, the fallback model
 * (DeepSeek) is tried with the same checks. If every configured model fails,
 * a ModelUnavailableError is thrown so the mission retries — Xeera does not
 * substitute a scripted narrative. (`MODEL_PROVIDER=deterministic` is the
 * explicit offline/test mode with no model configured at all.)
 */
export async function generateNarrative(args: {
  summary: ReportSummary;
  config: XeeraConfig;
  fallbackNarrative: string;
  fetchImpl?: typeof fetch;
}): Promise<NarrativeResult> {
  const { summary, config, fallbackNarrative } = args;
  if (config.model.provider === "deterministic") {
    return {
      narrative: fallbackNarrative,
      model: {
        provider: "deterministic",
        model: "evidence-rules",
        prompt_version: "none",
        used_for: "labels, rationale, ranking, narrative (no model call)",
      },
      fallback_reason: null,
    };
  }

  const { value, endpoint } = await generateModelValue<string>({
    model: config.model,
    fetchImpl: args.fetchImpl,
    buildBody: () => ({
      temperature: 0.2,
      response_format: { type: "json_object" },
      messages: [
        {
          role: "system",
          content:
            "You write a short, natural recruiting screening summary. Use only the aggregate counts and role title provided. Never invent candidate details. Never recommend hiring, rejecting, or ranking people. Return JSON: {\"narrative\": string} with at most 120 words.",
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
    accept: (content): ModelAcceptResult<string> => {
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(content);
      } catch {
        return { ok: false, reason: "non_json_response" };
      }
      const parsed = narrativeSchema.safeParse(parsedJson);
      if (!parsed.success) return { ok: false, reason: "schema_rejected" };
      if (DECISION_LANGUAGE.test(parsed.data.narrative)) return { ok: false, reason: "decision_language" };
      return { ok: true, value: parsed.data.narrative };
    },
  });

  return {
    narrative: value,
    model: {
      provider: endpoint.provider,
      model: endpoint.name ?? "unknown",
      prompt_version: "xeera-narrative/1.0",
      used_for: "narrative only (labels, ranking and actions remain deterministic)",
    },
    fallback_reason: null,
  };
}
