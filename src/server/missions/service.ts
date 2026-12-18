import type {
  MissionProgress,
  MissionStatus,
  MissionView,
  ReportView,
  VaultioApplicant,
  VaultioCandidate,
  VaultioEvidence,
  VaultioRole,
} from "../../shared/domain";
import type { ActivityLog } from "../activity";
import type { XeeraConfig } from "../config";
import { newId, nowIso } from "../crypto";
import type { XeeraDb } from "../db";
import { parseJson } from "../db";
import { IntegrationError, IntegrationStore } from "../integrations/store";
import { PolicyError } from "../agent/policy";
import { ToolExecutor } from "../agent/executor";
import { buildNarrative, evaluateScreening, type EvaluatorOutput } from "../screening/evaluator";
import { ModelUnavailableError } from "../model/endpoints";
import { generateNarrative } from "../model/narrative";
import { VaultioApiError, VaultioSchemaError } from "../vaultio/client";
import { enqueueEvent } from "../worker/outbox";
import { loadReport } from "./report";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface MissionRow {
  id: string;
  organization_id: string;
  requested_by: string;
  conversation_id: string | null;
  mission_type: string;
  objective: string;
  status: MissionStatus;
  external_role_id: string | null;
  role_title: string | null;
  input: string;
  progress: string;
  checkpoint: string;
  result: string | null;
  error: string | null;
  idempotency_key: string | null;
  started_at: string | null;
  finished_at: string | null;
  created_at: string;
  updated_at: string;
}

interface CandidateSnapshot {
  applicant: VaultioApplicant;
  profile: VaultioCandidate | null;
  evidence: VaultioEvidence | null;
  error: string | null;
}

interface MissionCheckpoint {
  role?: VaultioRole;
  applicants?: VaultioApplicant[];
  cursor?: string | null;
  pages?: number;
  truncated?: boolean;
  applicantsComplete?: boolean;
  results?: Record<string, CandidateSnapshot>;
}

export class MissionError extends Error {
  code: string;
  status: number;
  constructor(code: string, message: string, status = 400) {
    super(message);
    this.name = "MissionError";
    this.code = code;
    this.status = status;
  }
}

function progress(phase: string, label: string, completed = 0, total: number | null = null): MissionProgress {
  return { phase, label, completed, total, updated_at: nowIso() };
}

function isTransient(error: unknown): boolean {
  return error instanceof VaultioApiError && error.isTransient;
}

type FailureKind = "retry" | "blocked" | "failed";

interface FailureClassification {
  kind: FailureKind;
  code: string;
  message: string;
  recovery?: string;
}

export class MissionService {
  constructor(
    private readonly db: XeeraDb,
    private readonly config: XeeraConfig,
    private readonly integrations: IntegrationStore,
  ) {}

  private activityLog: ActivityLog | null = null;

  setActivity(activity: ActivityLog): void {
    this.activityLog = activity;
  }

  async create(input: {
    organizationId: string;
    userId: string;
    roleId: string;
    conversationId?: string | null;
    objective?: string;
    idempotencyKey?: string | null;
  }): Promise<MissionView> {
    if (!UUID_RE.test(input.roleId)) throw new MissionError("validation_error", "role_id must be a UUID.");
    if (input.conversationId) {
      const conversation = await this.db.get<{ id: string }>(
        `SELECT id FROM conversations WHERE id = ? AND organization_id = ?`,
        input.conversationId,
        input.organizationId,
      );
      if (!conversation) throw new MissionError("not_found", "Conversation not found.", 404);
    }
    if (input.idempotencyKey) {
      const existing = await this.db.get<MissionRow>(
        `SELECT * FROM missions WHERE organization_id = ? AND idempotency_key = ?`,
        input.organizationId,
        input.idempotencyKey,
      );
      if (existing) return this.view(existing);
    }

    // Fail fast if the connection is missing, needs reauthorisation, or cannot
    // grant the reads a screening mission requires.
    const { scopes } = await this.integrations.clientFor(input.organizationId);
    const missing = (["roles:read", "applicants:read", "candidates:read", "evidence:read"] as const).filter(
      (scope) => !scopes.includes(scope),
    );
    if (missing.length) {
      throw new IntegrationError(
        "missing_scope",
        `The connected key is missing: ${missing.join(", ")}.`,
        409,
        { missing_scopes: missing },
      );
    }

    const id = newId();
    const timestamp = nowIso();
    const objective = input.objective?.trim() ||
      "Screen the role's applicants against its stated requirements and produce an evidence-backed report for human review.";
    await this.db.transaction(async () => {
      await this.db.run(
        `INSERT INTO missions (id, organization_id, requested_by, conversation_id, mission_type, objective, status,
           input, progress, checkpoint, idempotency_key, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'role_screening', ?, 'queued', ?, ?, '{}', ?, ?, ?)`,
        id,
        input.organizationId,
        input.userId,
        input.conversationId ?? null,
        objective,
        JSON.stringify({ role_id: input.roleId }),
        JSON.stringify(progress("queued", "Queued for the screening worker")),
        input.idempotencyKey ?? null,
        timestamp,
        timestamp,
      );
      await enqueueEvent(this.db, {
        organizationId: input.organizationId,
        aggregateType: "mission",
        aggregateId: id,
        eventType: "mission.run",
        payload: { mission_id: id },
        dedupeKey: `mission:${id}:run`,
        maxAttempts: this.config.worker.maxAttempts,
      });
      await this.ledger(input.organizationId, id, "user", input.userId, "mission.created", "mission", id, "queued", {
        role_id: input.roleId,
        objective,
      });
      await this.activityLog?.record({
        organizationId: input.organizationId,
        userId: input.userId,
        kind: "mission.created",
        title: "Screening mission queued",
        detail: objective,
        status: "info",
        refs: { mission_id: id, role_id: input.roleId },
      });
    });
    return (await this.get(input.organizationId, id))!;
  }

  async get(organizationId: string, missionId: string): Promise<MissionView | null> {
    const row = await this.db.get<MissionRow>(
      `SELECT * FROM missions WHERE id = ? AND organization_id = ?`,
      missionId,
      organizationId,
    );
    return row ? this.view(row) : null;
  }

  async list(organizationId: string, conversationId?: string | null): Promise<MissionView[]> {
    const rows = conversationId
      ? await this.db.all<MissionRow>(
          `SELECT * FROM missions WHERE organization_id = ? AND conversation_id = ? ORDER BY created_at DESC LIMIT 50`,
          organizationId,
          conversationId,
        )
      : await this.db.all<MissionRow>(
          `SELECT * FROM missions WHERE organization_id = ? ORDER BY created_at DESC LIMIT 50`,
          organizationId,
        );
    return await Promise.all(rows.map((row) => this.view(row)));
  }

  async detail(organizationId: string, missionId: string): Promise<{ mission: MissionView; report: ReportView | null } | null> {
    const mission = await this.get(organizationId, missionId);
    if (!mission) return null;
    return { mission, report: await loadReport(this.db, organizationId, missionId) };
  }

  /** Worker entry point. Throws only when a retry should be scheduled. */
  async run(missionId: string): Promise<void> {
    const mission = await this.db.get<MissionRow>(`SELECT * FROM missions WHERE id = ?`, missionId);
    if (!mission) return;
    if (["completed", "cancelled", "awaiting_approval"].includes(mission.status)) return;

    await this.db.run(
      `UPDATE missions SET status = 'running', started_at = COALESCE(started_at, ?), error = NULL, updated_at = ? WHERE id = ?`,
      nowIso(),
      nowIso(),
      mission.id,
    );
    await this.updateProgress(mission.id, progress("starting", "Connecting to Vaultio"));
    await this.ledger(mission.organization_id, mission.id, "system", null, "mission.started", "mission", mission.id, "running", {});

    try {
      const { client, scopes } = await this.integrations.clientFor(mission.organization_id);
      const executor = new ToolExecutor(this.db, {
        organizationId: mission.organization_id,
        missionId: mission.id,
        userId: mission.requested_by,
        scopes,
        client,
      });
      const checkpoint = parseJson<MissionCheckpoint>(mission.checkpoint, {});
      const roleId = String(parseJson<{ role_id?: string }>(mission.input, {}).role_id ?? "");
      if (!UUID_RE.test(roleId)) throw new MissionError("invalid_mission", "The mission has no valid role reference.");

      // 1. Role -------------------------------------------------------------
      let role = checkpoint.role;
      if (!role) {
        role = await executor.run<VaultioRole>("vaultio.get_role", { role_id: roleId }, {
          idempotencyKey: `mission:${mission.id}:role`,
          input: { role_id: roleId },
        });
        checkpoint.role = role;
        await this.db.run(
          `UPDATE missions SET external_role_id = ?, role_title = ?, checkpoint = ?, updated_at = ? WHERE id = ?`,
          role.id,
          role.title,
          JSON.stringify(checkpoint),
          nowIso(),
          mission.id,
        );
      }
      await this.updateProgress(mission.id, progress("role_loaded", `Role loaded: ${role.title}`));

      // 2. Applicants (cursor-checkpointed) ---------------------------------
      const applicants = checkpoint.applicants ?? [];
      const seen = new Set(applicants.map((applicant) => applicant.id));
      checkpoint.results = checkpoint.results ?? {};
      checkpoint.pages = checkpoint.pages ?? 0;
      // Once the list is fully paged (or hit a configured bound) a resumed
      // mission must not re-read page one or inflate its page count.
      while (!checkpoint.applicantsComplete && applicants.length < this.config.screening.maxApplicants) {
        if ((checkpoint.pages ?? 0) >= this.config.screening.maxPages) {
          checkpoint.truncated = true;
          checkpoint.applicantsComplete = true;
          break;
        }
        const page = await executor.run<{ data: VaultioApplicant[]; pagination: { next_cursor: string | null; has_more: boolean } }>(
          "vaultio.list_applicants",
          { role_id: role.id, limit: 50, cursor: checkpoint.cursor ?? null },
          {
            idempotencyKey: `mission:${mission.id}:applicants:${checkpoint.pages}`,
            input: { role_id: role.id, cursor: checkpoint.cursor ?? null },
          },
        );
        checkpoint.pages = (checkpoint.pages ?? 0) + 1;
        for (const applicant of page.data) {
          if (!seen.has(applicant.id)) {
            seen.add(applicant.id);
            applicants.push(applicant);
          }
        }
        checkpoint.applicants = applicants.slice(0, this.config.screening.maxApplicants);
        checkpoint.cursor = page.pagination.next_cursor;
        if (!page.pagination.has_more) {
          checkpoint.applicantsComplete = true;
        } else if (!page.pagination.next_cursor) {
          await this.saveCheckpoint(mission.id, checkpoint);
          throw new MissionError("pagination_error", "Vaultio pagination did not return a cursor.");
        } else if (applicants.length >= this.config.screening.maxApplicants) {
          checkpoint.truncated = true;
          checkpoint.applicantsComplete = true;
        }
        await this.saveCheckpoint(mission.id, checkpoint);
        await this.updateProgress(mission.id, progress(
          "fetching_applicants",
          `Retrieved ${applicants.length} applicant${applicants.length === 1 ? "" : "s"}`,
          applicants.length,
          null,
        ));
        if (checkpoint.applicantsComplete) break;
      }
      checkpoint.applicants = applicants.slice(0, this.config.screening.maxApplicants);
      await this.saveCheckpoint(mission.id, checkpoint);

      // 3. Candidate profiles + evidence ------------------------------------
      const total = checkpoint.applicants.length;
      let done = 0;
      for (const applicant of checkpoint.applicants) {
        if (checkpoint.results![applicant.candidate_id]) {
          done += 1;
          continue;
        }
        try {
          const profile = await executor.run<VaultioCandidate>(
            "vaultio.get_candidate",
            { candidate_id: applicant.candidate_id },
            {
              idempotencyKey: `mission:${mission.id}:candidate:${applicant.candidate_id}`,
              input: { candidate_id: applicant.candidate_id },
            },
          );
          const evidence = await executor.run<VaultioEvidence>(
            "vaultio.get_evidence",
            { candidate_id: applicant.candidate_id, role_id: role.id },
            {
              idempotencyKey: `mission:${mission.id}:evidence:${applicant.candidate_id}`,
              input: { candidate_id: applicant.candidate_id, role_id: role.id },
            },
          );
          checkpoint.results![applicant.candidate_id] = { applicant, profile, evidence, error: null };
        } catch (error) {
          if (error instanceof VaultioApiError && error.status === 404) {
            checkpoint.results![applicant.candidate_id] = {
              applicant,
              profile: null,
              evidence: null,
              error: "candidate_not_found",
            };
          } else if (error instanceof VaultioApiError && error.status === 401) {
            const integration = await this.integrations.row(mission.organization_id);
            if (integration) {
              await this.integrations.markReauthorizationRequired(
                integration.id,
                "invalid_credentials",
                "Vaultio rejected the stored API key during the mission.",
              );
            }
            throw new IntegrationError("reauthorization_required", "Vaultio rejected the stored key. Reconnect to continue.", 409);
          } else if (error instanceof VaultioApiError && error.status === 403) {
            throw new IntegrationError("missing_scope", "The connected key does not grant the required scopes.", 409);
          } else {
            throw error;
          }
        }
        done += 1;
        await this.saveCheckpoint(mission.id, checkpoint);
        await this.updateProgress(mission.id, progress(
          "reviewing_candidates",
          `Reviewed ${done} of ${total} applicant${total === 1 ? "" : "s"}`,
          done,
          total,
        ));
      }

      // 4. Evaluate ---------------------------------------------------------
      await this.updateProgress(mission.id, progress("evaluating", "Matching evidence to role requirements", done, total));
      const snapshots = Object.values(checkpoint.results!);
      const candidates: Parameters<typeof evaluateScreening>[0]["candidates"] = [];
      const unreviewed: Array<{ candidate_id: string; reason: string }> = [];
      for (const snapshot of snapshots) {
        if (!snapshot.profile || !snapshot.evidence) {
          unreviewed.push({
            candidate_id: snapshot.applicant.candidate_id,
            reason: snapshot.error ?? "Profile or evidence could not be retrieved.",
          });
          continue;
        }
        const application = snapshot.profile.applications.find((item) => item.role_id === role!.id);
        candidates.push({
          candidate_id: snapshot.applicant.candidate_id,
          display_name: snapshot.profile.full_name,
          profile_skills: Array.isArray(snapshot.profile.skills) ? snapshot.profile.skills : [],
          cover_letter: application?.cover_letter ?? null,
          bio: snapshot.profile.bio,
          years_of_experience: snapshot.profile.years_of_experience,
          profile_country: snapshot.profile.country,
          stage: snapshot.applicant.stage,
          applied_at: snapshot.applicant.applied_at,
          has_cv: Boolean(application?.has_cv),
          evidence: snapshot.evidence,
          assessment_attempts: snapshot.evidence.assessment_attempts,
        });
      }
      if (checkpoint.truncated) {
        unreviewed.push({
          candidate_id: "not-retrieved",
          reason: `The applicant list exceeded the configured bound of ${this.config.screening.maxApplicants}; additional applicants were not retrieved.`,
        });
      }

      const evaluation: EvaluatorOutput = evaluateScreening({
        role,
        candidates,
        totalApplicants: checkpoint.applicants.length,
        unreviewed,
        pagesRetrieved: checkpoint.pages ?? 0,
        truncated: Boolean(checkpoint.truncated),
      });
      const deterministicNarrative = evaluation.summary.narrative || buildNarrative(evaluation.summary);
      const narrative = await generateNarrative({
        summary: evaluation.summary,
        config: this.config,
        fallbackNarrative: deterministicNarrative,
      });
      evaluation.summary.narrative = narrative.narrative;
      evaluation.summary.sources.model = narrative.model;

      // 5. Persist the report, then mark the mission complete ---------------
      const reportId = await this.persistReport(mission, role, evaluation, checkpoint);
      await this.completeMission(mission, role, reportId, evaluation.summary, narrative.narrative);
    } catch (error) {
      const classification = this.classify(error);
      if (classification.kind === "retry") {
        const checkpoint = parseJson<MissionCheckpoint>(
          (await this.db.get<{ checkpoint: string }>(`SELECT checkpoint FROM missions WHERE id = ?`, mission.id))?.checkpoint ?? "{}",
          {},
        );
        const total = checkpoint.applicants?.length ?? null;
        const done = Object.keys(checkpoint.results ?? {}).length;
        await this.db.run(
          `UPDATE missions SET status = 'queued', progress = ?, error = ?, updated_at = ? WHERE id = ?`,
          JSON.stringify(progress("retrying", "Temporary Vaultio problem — retrying automatically", done, total)),
          JSON.stringify({ ...classification, retryable: true }),
          nowIso(),
          mission.id,
        );
        await this.ledger(mission.organization_id, mission.id, "system", null, "mission.retry_scheduled", "mission", mission.id, "queued", {
          code: classification.code,
        });
        throw error;
      }
      const status: MissionStatus = classification.kind === "blocked" ? "blocked" : "failed";
      await this.db.run(
        `UPDATE missions SET status = ?, progress = ?, error = ?, finished_at = ?, updated_at = ? WHERE id = ?`,
        status,
        JSON.stringify(progress(status, status === "blocked" ? "Blocked — human action needed" : "Mission failed", 0, null)),
        JSON.stringify(classification),
        nowIso(),
        nowIso(),
        mission.id,
      );
      await this.ledger(mission.organization_id, mission.id, "system", null, "mission.failed", "mission", mission.id, status, {
        code: classification.code,
        message: classification.message,
      });
    }
  }

  async failRetryExhausted(missionId: string, error: unknown): Promise<void> {
    const mission = await this.db.get<MissionRow>(`SELECT * FROM missions WHERE id = ?`, missionId);
    if (!mission || ["completed", "cancelled"].includes(mission.status)) return;
    const message = error instanceof Error ? error.message : "Vaultio did not respond successfully.";
    await this.db.run(
      `UPDATE missions SET status = 'failed', progress = ?, error = ?, finished_at = ?, updated_at = ? WHERE id = ?`,
      JSON.stringify(progress("failed", "Retries exhausted — the mission is not complete")),
      JSON.stringify({
        code: "retry_exhausted",
        message: `The mission is not complete: Vaultio could not be reached after several attempts. ${message}`,
        recovery: "The mission is not complete. Retrying is safe because Xeera only repeats reads and reuses idempotency keys for writes.",
        retryable: true,
      }),
      nowIso(),
      nowIso(),
      mission.id,
    );
    await this.ledger(mission.organization_id, mission.id, "system", null, "mission.retry_exhausted", "mission", mission.id, "failed", {});
    await this.activityLog?.record({
      organizationId: mission.organization_id,
      userId: null,
      kind: "mission.failed",
      title: "Screening mission failed ? retries exhausted",
      detail: "The mission is not complete; the report was not written.",
      status: "error",
      refs: { mission_id: mission.id },
    });
  }

  async resume(organizationId: string, missionId: string, userId: string): Promise<MissionView> {
    const mission = await this.db.get<MissionRow>(
      `SELECT * FROM missions WHERE id = ? AND organization_id = ?`,
      missionId,
      organizationId,
    );
    if (!mission) throw new MissionError("not_found", "Mission not found.", 404);
    if (!["queued", "blocked", "failed"].includes(mission.status)) {
      throw new MissionError("mission_not_resumable", "Only queued, blocked or failed missions can be resumed.", 409);
    }
    await this.integrations.clientFor(organizationId);
    const timestamp = nowIso();
    await this.db.transaction(async () => {
      await this.db.run(
        `UPDATE missions SET status = 'queued', error = NULL, finished_at = NULL, progress = ?, updated_at = ? WHERE id = ?`,
        JSON.stringify(progress("queued", "Resuming from the saved checkpoint")),
        timestamp,
        missionId,
      );
      await enqueueEvent(this.db, {
        organizationId,
        aggregateType: "mission",
        aggregateId: missionId,
        eventType: "mission.run",
        payload: { mission_id: missionId },
        dedupeKey: `mission:${missionId}:resume:${newId()}`,
        maxAttempts: this.config.worker.maxAttempts,
      });
      await this.ledger(organizationId, missionId, "user", userId, "mission.resumed", "mission", missionId, "queued", {
        previous_status: mission.status,
      });
    });
    return (await this.get(organizationId, missionId))!;
  }

  async cancel(organizationId: string, missionId: string, userId: string): Promise<MissionView> {
    const mission = await this.db.get<MissionRow>(
      `SELECT * FROM missions WHERE id = ? AND organization_id = ?`,
      missionId,
      organizationId,
    );
    if (!mission) throw new MissionError("not_found", "Mission not found.", 404);
    if (["completed", "cancelled"].includes(mission.status)) {
      throw new MissionError("mission_not_cancellable", "This mission has already finished.", 409);
    }
    await this.db.transaction(async () => {
      await this.db.run(
        `UPDATE missions SET status = 'cancelled', progress = ?, finished_at = ?, updated_at = ? WHERE id = ?`,
        JSON.stringify(progress("cancelled", "Cancelled by a recruiter")),
        nowIso(),
        nowIso(),
        missionId,
      );
      await this.ledger(organizationId, missionId, "user", userId, "mission.cancelled", "mission", missionId, "cancelled", {});
      await this.activityLog?.record({
        organizationId,
        userId,
        kind: "mission.cancelled",
        title: "Screening mission cancelled",
        detail: "No report was written for the cancelled mission.",
        status: "info",
        refs: { mission_id: missionId },
      });
    });
    return (await this.get(organizationId, missionId))!;
  }

  // -------------------------------------------------------------------------
  private async persistReport(
    mission: MissionRow,
    role: VaultioRole,
    evaluation: EvaluatorOutput,
    checkpoint: MissionCheckpoint,
  ): Promise<string> {
    const reportId = newId();
    const timestamp = nowIso();
    await this.db.transaction(async () => {
      const existing = await this.db.get<{ id: string }>(
        `SELECT id FROM screening_reports WHERE mission_id = ?`,
        mission.id,
      );
      if (existing) {
        await this.db.run(`DELETE FROM screening_findings WHERE report_id = ?`, existing.id);
        await this.db.run(`DELETE FROM screening_reports WHERE id = ?`, existing.id);
      }
      await this.db.run(`DELETE FROM candidate_refs WHERE mission_id = ?`, mission.id);
      await this.db.run(
        `INSERT INTO screening_reports (id, mission_id, organization_id, external_role_id, criteria, summary, methodology_version, generated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        reportId,
        mission.id,
        mission.organization_id,
        role.id,
        JSON.stringify({ criteria: evaluation.summary.criteria, ranking_method: evaluation.summary.ranking_method }),
        JSON.stringify(evaluation.summary),
        evaluation.summary.methodology_version,
        timestamp,
      );
      for (const finding of evaluation.findings) {
        await this.db.run(
          `INSERT INTO screening_findings (id, report_id, organization_id, external_candidate_id, candidate_name, evidence_status,
             strengths, gaps, evidence_refs, skills, profile_summary, assessment_attempts, confidence, confidence_label, human_review_required,
             review_priority, priority_explanation, uncertainty_notes, untrusted_content_flags, suggested_next_step, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          newId(),
          reportId,
          mission.organization_id,
          finding.candidate_id,
          finding.candidate_name,
          finding.evidence_status,
          JSON.stringify(finding.strengths),
          JSON.stringify(finding.gaps),
          JSON.stringify(finding.evidence_refs),
          JSON.stringify(finding.skills),
          JSON.stringify(finding.candidate_profile_summary),
          finding.assessment_attempts ? JSON.stringify(finding.assessment_attempts) : "[]",
          finding.confidence,
          finding.confidence_label,
          finding.human_review_required ? 1 : 0,
          finding.review_priority,
          finding.priority_explanation,
          JSON.stringify(finding.uncertainty_notes),
          JSON.stringify(finding.untrusted_content_flags),
          finding.suggested_next_step,
          timestamp,
        );
        const snapshot = checkpoint.results?.[finding.candidate_id];
        await this.db.run(
          `INSERT INTO candidate_refs (id, organization_id, mission_id, provider, external_candidate_id, external_role_id,
             display_name, evidence_snapshot, source_updated_at, retrieved_at)
           VALUES (?, ?, ?, 'vaultio', ?, ?, ?, ?, ?, ?)`,
          newId(),
          mission.organization_id,
          mission.id,
          finding.candidate_id,
          role.id,
          finding.candidate_name,
          JSON.stringify({
            evidence_status: finding.evidence_status,
            label_counts: finding.skills.reduce<Record<string, number>>((counts, skill) => {
              counts[skill.status] = (counts[skill.status] ?? 0) + 1;
              return counts;
            }, {}),
            evidence_generated_at: snapshot?.evidence?.generated_at ?? null,
            sources_consulted: snapshot?.evidence?.sources_consulted ?? [],
            items_count: snapshot?.evidence?.items.length ?? 0,
          }),
          snapshot?.evidence?.generated_at ?? null,
          timestamp,
        );
      }
      await this.ledger(mission.organization_id, mission.id, "agent", null, "report.created", "report", reportId, "succeeded", {
        reviewed: evaluation.findings.length,
        label_counts: evaluation.summary.label_counts,
      });
    });
    return reportId;
  }

  private async completeMission(
    mission: MissionRow,
    role: VaultioRole,
    reportId: string,
    summary: EvaluatorOutput["summary"],
    narrative: string,
  ): Promise<void> {
    const current = await this.db.get<{ status: MissionStatus }>(`SELECT status FROM missions WHERE id = ?`, mission.id);
    if (current?.status === "cancelled") return;
    const timestamp = nowIso();
    await this.db.transaction(async () => {
      await this.db.run(
        `UPDATE missions SET status = 'completed', result = ?, error = NULL, progress = ?, finished_at = ?, updated_at = ? WHERE id = ?`,
        JSON.stringify({ report_id: reportId, reviewed: summary.reviewed, label_counts: summary.label_counts }),
        JSON.stringify(progress("completed", "Report ready for human review", summary.reviewed, summary.reviewed)),
        timestamp,
        timestamp,
        mission.id,
      );
      await this.ledger(mission.organization_id, mission.id, "agent", null, "mission.completed", "mission", mission.id, "completed", {
        report_id: reportId,
        reviewed: summary.reviewed,
      });
      await this.activityLog?.record({
        organizationId: mission.organization_id,
        userId: null,
        kind: "mission.completed",
        title: `Screening report ready ? ${role.title}`,
        detail: `${summary.reviewed} applicant(s) reviewed and labelled for human review. Nothing was sent or rejected.`,
        status: "ok",
        refs: { mission_id: mission.id, report_id: reportId },
      });
      if (mission.conversation_id) {
        const content = [
          `Screening report ready for **${role.title}**.`,
          narrative,
          summary.unreviewed.length
            ? `${summary.unreviewed.length} applicant${summary.unreviewed.length === 1 ? "" : "s"} could not be fully reviewed; the report lists why.`
            : null,
          "Every finding is evidence-labelled for human review. Xeera has not rejected or contacted anyone.",
          "When you're ready, open the report and choose **Prepare invitation** for anyone you'd like to invite — once you approve and confirm consent, Vaultio emails the invite for me. After that, just ask me to follow up with anyone who hasn't started.",
        ].filter(Boolean).join("\n\n");
        await this.db.run(
          `INSERT INTO messages (id, conversation_id, role, content, metadata, dedupe_key, created_at)
           VALUES (?, ?, 'assistant', ?, ?, ?, ?)
           ON CONFLICT(dedupe_key) DO NOTHING`,
          newId(),
          mission.conversation_id,
          content,
          JSON.stringify({
            mission_id: mission.id,
            actions: [
              { label: "Open report", kind: "open_report", mission_id: mission.id },
              { label: "Review approvals", kind: "open_approvals" },
            ],
          }),
          `mission:${mission.id}:completed`,
          timestamp,
        );
        await this.db.run(`UPDATE conversations SET updated_at = ? WHERE id = ?`, timestamp, mission.conversation_id);
      }
    });
  }

  private async saveCheckpoint(missionId: string, checkpoint: MissionCheckpoint): Promise<void> {
    await this.db.run(
      `UPDATE missions SET checkpoint = ?, updated_at = ? WHERE id = ?`,
      JSON.stringify(checkpoint),
      nowIso(),
      missionId,
    );
  }

  private async updateProgress(missionId: string, value: MissionProgress): Promise<void> {
    await this.db.run(`UPDATE missions SET progress = ?, updated_at = ? WHERE id = ?`, JSON.stringify(value), nowIso(), missionId);
  }

  private classify(error: unknown): FailureClassification {
    if (error instanceof ModelUnavailableError) {
      return {
        kind: "retry",
        code: "model_unavailable",
        message: "Xeera's AI was temporarily unavailable while writing the report summary. The mission will retry automatically.",
      };
    }
    if (error instanceof IntegrationError) {
      return {
        kind: "blocked",
        code: error.code,
        message: error.message,
        recovery:
          error.code === "missing_scope"
            ? "Connect a Vaultio key with roles, applicants, candidates and evidence read access, then resume this mission."
            : "Reconnect Vaultio in Settings, then resume this mission. Completed work is kept in the checkpoint.",
      };
    }
    if (error instanceof PolicyError) {
      return {
        kind: error.code === "missing_scope" ? "blocked" : "failed",
        code: error.code,
        message: error.message,
      };
    }
    if (error instanceof VaultioApiError) {
      if (error.status === 401) {
        return {
          kind: "blocked",
          code: "reauthorization_required",
          message: "Vaultio rejected the connected key during the mission.",
          recovery: "Reconnect Vaultio, then resume. Xeera never retries a rejected credential blindly.",
        };
      }
      if (error.status === 403) {
        return {
          kind: "blocked",
          code: "missing_scope",
          message: error.message,
          recovery: "Connect a key with the required scopes, then resume this mission.",
        };
      }
      if (error.status === 404) {
        return {
          kind: "failed",
          code: error.code,
          message: error.message,
          recovery: "Refresh the role list and start a new screening mission if the role was removed.",
        };
      }
      if (isTransient(error)) {
        return { kind: "retry", code: error.code, message: error.message };
      }
      return { kind: "failed", code: error.code, message: error.message };
    }
    if (error instanceof VaultioSchemaError) {
      return {
        kind: "failed",
        code: "provider_schema",
        message: "Vaultio returned a response Xeera could not safely interpret, so no report was produced.",
      };
    }
    if (error instanceof MissionError) {
      return { kind: "failed", code: error.code, message: error.message };
    }
    return {
      kind: "failed",
      code: "internal_error",
      message: error instanceof Error ? error.message : "The mission failed unexpectedly.",
    };
  }

  private async view(row: MissionRow): Promise<MissionView> {
    const report = await this.db.get<{ id: string }>(
      `SELECT id FROM screening_reports WHERE mission_id = ? AND organization_id = ?`,
      row.id,
      row.organization_id,
    );
    return {
      id: row.id,
      organization_id: row.organization_id,
      conversation_id: row.conversation_id,
      mission_type: row.mission_type,
      objective: row.objective,
      status: row.status,
      external_role_id: row.external_role_id,
      role_title: row.role_title,
      progress: parseJson<MissionProgress>(row.progress, progress("unknown", "Status unavailable")),
      error: parseJson(row.error, null),
      result: parseJson(row.result, null),
      report_id: report?.id ?? null,
      created_at: row.created_at,
      updated_at: row.updated_at,
      started_at: row.started_at,
      finished_at: row.finished_at,
    };
  }

  private async ledger(
    organizationId: string,
    missionId: string | null,
    actorType: "user" | "agent" | "system" | "integration",
    actorId: string | null,
    action: string,
    targetType: string,
    targetId: string,
    status: string,
    evidence: Record<string, unknown>,
  ): Promise<void> {
    await this.db.run(
      `INSERT INTO action_ledger (id, organization_id, mission_id, actor_type, actor_id, action, target_type, target_id, status, explanation, evidence, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
      newId(),
      organizationId,
      missionId,
      actorType,
      actorId,
      action,
      targetType,
      targetId,
      status,
      JSON.stringify(evidence),
      nowIso(),
    );
  }
}
