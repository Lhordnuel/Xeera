import type {
  EvidenceStatus,
  FindingView,
  ReportSummary,
  ReportView,
  SkillFinding,
} from "../../shared/domain";
import type { XeeraDb } from "../db";
import { parseJson } from "../db";

export async function loadReport(db: XeeraDb, organizationId: string, missionId: string): Promise<ReportView | null> {
  const report = await db.get<Record<string, any>>(
    `SELECT * FROM screening_reports WHERE mission_id = ? AND organization_id = ?`,
    missionId,
    organizationId,
  );
  if (!report) return null;
  const findings = await db.all<Record<string, any>>(
    `SELECT * FROM screening_findings WHERE report_id = ? AND organization_id = ? ORDER BY review_priority DESC, candidate_name ASC`,
    report.id,
    organizationId,
  );
  return {
    id: report.id,
    mission_id: report.mission_id,
    external_role_id: report.external_role_id,
    generated_at: report.generated_at,
    methodology_version: report.methodology_version,
    summary: parseJson<ReportSummary>(report.summary, {} as ReportSummary),
    findings: findings.map((row): FindingView => ({
      id: row.id,
      report_id: row.report_id,
      candidate_id: row.external_candidate_id,
      candidate_name: row.candidate_name ?? "Candidate",
      candidate_profile_summary: parseJson(row.profile_summary, {
        headline: null,
        years_of_experience: null,
        country: null,
        profile_skills: [],
        application_stage: null,
        applied_at: null,
        has_cv: false,
      }),
      evidence_status: row.evidence_status as EvidenceStatus,
      review_priority: Number(row.review_priority),
      priority_explanation: row.priority_explanation ?? "",
      strengths: parseJson<SkillFinding[]>(row.strengths, []),
      gaps: parseJson<SkillFinding[]>(row.gaps, []),
      skills: parseJson<SkillFinding[]>(row.skills, []),
      evidence_refs: parseJson(row.evidence_refs, []),
      confidence: row.confidence === null ? null : Number(row.confidence),
      confidence_label: row.confidence_label ?? "",
      human_review_required: Boolean(row.human_review_required),
      uncertainty_notes: parseJson(row.uncertainty_notes, []),
      untrusted_content_flags: parseJson(row.untrusted_content_flags, []),
      suggested_next_step: row.suggested_next_step ?? null,
      assessment_attempts: parseJson(row.assessment_attempts, []),
    })),
  };
}
