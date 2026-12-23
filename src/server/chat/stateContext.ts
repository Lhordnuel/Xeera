import type { CompanyResearchReport, JobSourcingRun, PitchDraft } from "../../shared/domain";

/**
 * Compact, grounded snapshot of the talent workspace for free-form chat so
 * questions like "what did the research find?" or "which job fits best?" are
 * answered from real data instead of "I can't see that".
 */
export function buildTalentStateContext(input: {
  run: JobSourcingRun | null;
  research: CompanyResearchReport | null;
  pitch: PitchDraft | null;
}): string[] {
  const parts: string[] = [];

  if (input.run?.jobs?.length) {
    const scope = input.run.scope === "web" ? "across the net" : "Vaultio";
    const jobs = input.run.jobs.slice(0, 6).map((job, index) =>
      `#${index + 1} ${job.title}${job.company ? ` at ${job.company}` : ""}${job.location ? ` (${job.location})` : ""} [${job.source}]`,
    );
    parts.push(`Latest sourced jobs (${scope}, ${input.run.jobs.length}): ${jobs.join("; ")}.`);
  }

  if (input.research) {
    const research = input.research;
    const needs = research.solution_angle.job_needs.slice(0, 3).map((need) => need.text).join("; ");
    const pains = (research.solution_angle.customer_pain_points ?? [])
      .slice(0, 2)
      .map((pain) => `"${pain.quote.replace(/\s+/g, " ").slice(0, 140)}" (${pain.source})`)
      .join("; ");
    const questions = research.candidate_questions ?? [];
    const answered = questions.filter((question) => question.answer?.trim()).length;
    const fetched = (research.sources ?? []).filter((source) => source.status === "fetched").length;
    parts.push(
      `Latest research: ${research.job.title}${research.job.company ? ` at ${research.job.company}` : ""} — web research ${research.web_research_status}; ${research.citations.length} citation(s), ${fetched} fetched page(s); needs: ${needs || "none extracted"}${pains ? `; cited pain points: ${pains}` : ""}; candidate questions: ${questions.length} (${answered} answered${research.candidate_questions_skipped ? ", skipped" : ""}).`,
    );
  }

  if (input.pitch) {
    const pitch = input.pitch;
    parts.push(
      `Latest pitch: ${pitch.job.title}${pitch.job.company ? ` at ${pitch.job.company}` : ""} — status ${pitch.status}; subject "${pitch.subject}"; sent_by_xeera false; delivery ${pitch.delivery}; attachment ${pitch.attachment?.url ? "Vaultio Verified profile attached" : "none"}; ${pitch.recipient_drafts?.length ?? 0} personalised draft(s).`,
    );
  }

  return parts.length
    ? [`Grounded workspace state (answer questions about jobs, research, pitches and contacts from this; do not invent beyond it): ${parts.join(" | ")}`]
    : [];
}
