import type { ApprovalView, VaultioInvitation } from "../../shared/domain";
import { z } from "zod";
import type { XeeraConfig } from "../config";
import { newId, nowIso } from "../crypto";
import type { XeeraDb } from "../db";
import { parseJson } from "../db";
import { IntegrationError, IntegrationStore } from "../integrations/store";
import { ToolExecutor } from "../agent/executor";
import { approvalIdempotencyKey, PolicyError } from "../agent/policy";
import { VaultioApiError } from "../vaultio/client";
import { enqueueEvent } from "../worker/outbox";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const CONSENT_TEXT =
  "The candidate has been informed about this assessment invitation and consents to receiving it. Confirming records this attestation in the audit ledger.";

export class ApprovalError extends Error {
  code: string;
  status: number;
  details?: unknown;
  constructor(code: string, message: string, status = 400, details?: unknown) {
    super(message);
    this.name = "ApprovalError";
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

class VerificationError extends Error {
  code = "verification_failed";
}

interface ApprovalRow {
  id: string;
  organization_id: string;
  mission_id: string;
  requested_from: string;
  action_type: string;
  action_payload: string;
  status: "pending" | "approved" | "rejected" | "expired" | "executed";
  execution_status: "not_started" | "queued" | "started" | "retrying" | "succeeded" | "failed" | "blocked";
  decided_by: string | null;
  decided_at: string | null;
  consent: string | null;
  result: string | null;
  last_error: string | null;
  idempotency_key: string | null;
  created_at: string;
  updated_at: string;
  requested_by_name?: string | null;
  decided_by_name?: string | null;
}

const approveSchema = z.object({
  consent_confirmed: z.literal(true),
  consent_basis: z.string().trim().min(3).max(500),
  note: z.string().max(1000).optional(),
});

export class ApprovalService {
  constructor(
    private readonly db: XeeraDb,
    private readonly config: XeeraConfig,
    private readonly integrations: IntegrationStore,
  ) {}

  async create(organizationId: string, userId: string, missionId: string, input: Record<string, unknown>): Promise<ApprovalView> {
    const candidateId = typeof input.candidate_id === "string" ? input.candidate_id : "";
    if (!UUID_RE.test(candidateId)) throw new ApprovalError("validation_error", "candidate_id must be a UUID.");
    const customMessage = input.custom_message === undefined || input.custom_message === null
      ? null
      : String(input.custom_message).trim();
    if (customMessage !== null && customMessage.length > 2000) {
      throw new ApprovalError("validation_error", "custom_message must be at most 2000 characters.");
    }
    let deadlineAt: string | null = null;
    if (input.deadline_at !== undefined && input.deadline_at !== null && input.deadline_at !== "") {
      if (typeof input.deadline_at !== "string" || Number.isNaN(Date.parse(input.deadline_at))) {
        throw new ApprovalError("validation_error", "deadline_at must be an ISO-8601 timestamp.");
      }
      deadlineAt = new Date(input.deadline_at).toISOString();
    }

    const mission = await this.db.get<{ id: string; organization_id: string; conversation_id: string | null; external_role_id: string | null; role_title: string | null; status: string }>(
      `SELECT id, organization_id, conversation_id, external_role_id, role_title, status FROM missions WHERE id = ? AND organization_id = ?`,
      missionId,
      organizationId,
    );
    if (!mission) throw new ApprovalError("not_found", "Mission not found.", 404);
    if (mission.status !== "completed") {
      throw new ApprovalError("report_not_ready", "Invitations can only be prepared after the screening report is complete.", 409);
    }
    const report = await this.db.get<{ id: string }>(
      `SELECT id FROM screening_reports WHERE mission_id = ? AND organization_id = ?`,
      missionId,
      organizationId,
    );
    const finding = report
      ? await this.db.get<{ candidate_name: string | null }>(
          `SELECT candidate_name FROM screening_findings WHERE report_id = ? AND organization_id = ? AND external_candidate_id = ?`,
          report.id,
          organizationId,
          candidateId,
        )
      : undefined;
    if (!report || !finding) {
      throw new ApprovalError("candidate_not_in_report", "That candidate is not part of this mission's report.", 404);
    }

    // Only keys carrying the separate invitation scope can propose this action.
    const { scopes } = await this.integrations.clientFor(organizationId);
    if (!scopes.includes("assessment:invite")) {
      throw new ApprovalError(
        "missing_scope",
        "The connected Vaultio key does not include the optional assessment:invite scope. Reconnect with a key that grants it to prepare invitations.",
        409,
      );
    }

    const existing = await this.db.get<ApprovalRow>(
      `SELECT * FROM approvals WHERE organization_id = ? AND mission_id = ? AND action_type = 'assessment_invitation'
         AND status IN ('pending','approved','executed')
         AND json_extract(action_payload, '$.candidate_id') = ?
       ORDER BY created_at DESC LIMIT 1`,
      organizationId,
      missionId,
      candidateId,
    );
    if (existing) return this.view(existing);

    const id = newId();
    const timestamp = nowIso();
    const candidateName = finding.candidate_name ?? "Candidate";
    const payload = {
      role_id: mission.external_role_id,
      role_title: mission.role_title ?? "the role",
      candidate_id: candidateId,
      candidate_name: candidateName,
      custom_message: customMessage,
      deadline_at: deadlineAt,
      consent_required: true,
      consent_text: CONSENT_TEXT,
      invite_url_preview: "Vaultio creates the invitation link when the approved action runs.",
      delivery_note:
        "Vaultio creates an invitation link only. It does not send email on Xeera's behalf, so delivery is not confirmed.",
    };

    await this.db.transaction(async () => {
      await this.db.run(
        `INSERT INTO approvals (id, organization_id, mission_id, requested_from, action_type, action_payload, status, execution_status, idempotency_key, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'assessment_invitation', ?, 'pending', 'not_started', ?, ?, ?)`,
        id,
        organizationId,
        missionId,
        userId,
        JSON.stringify(payload),
        approvalIdempotencyKey(id),
        timestamp,
        timestamp,
      );
      await this.ledger(organizationId, missionId, "user", userId, "approval.requested", "approval", id, "pending", {
        candidate_id: candidateId,
        role_id: mission.external_role_id,
      });
      if (mission.conversation_id) {
        await this.postMessage(
          mission.conversation_id,
          `I prepared an assessment invitation for **${candidateName}** (${mission.role_title ?? "role"}). It will only be created after you approve it and confirm the candidate has consented.`,
          { mission_id: missionId, actions: [{ label: "Review approval", kind: "open_approvals" }] },
          `approval:${id}:requested`,
        );
      }
    });
    return (await this.get(organizationId, id))!;
  }

  async list(organizationId: string, status?: string | null): Promise<ApprovalView[]> {
    const base = `SELECT a.*, COALESCE(req.display_name, req.email) AS requested_by_name, COALESCE(dec.display_name, dec.email) AS decided_by_name
      FROM approvals a
      LEFT JOIN users req ON req.id = a.requested_from
      LEFT JOIN users dec ON dec.id = a.decided_by
      WHERE a.organization_id = ?`;
    const rows = status === "pending"
      ? await this.db.all<ApprovalRow>(`${base} AND a.status = 'pending' ORDER BY a.created_at DESC LIMIT 100`, organizationId)
      : await this.db.all<ApprovalRow>(`${base} ORDER BY a.created_at DESC LIMIT 100`, organizationId);
    return rows.map((row) => this.approvalView(row));
  }

  async get(organizationId: string, id: string): Promise<ApprovalView | null> {
    const row = await this.row(organizationId, id);
    return row ? this.approvalView(row) : null;
  }

  private async row(organizationId: string, id: string): Promise<ApprovalRow | undefined> {
    return this.db.get<ApprovalRow>(
      `SELECT a.*, COALESCE(req.display_name, req.email) AS requested_by_name, COALESCE(dec.display_name, dec.email) AS decided_by_name
       FROM approvals a
       LEFT JOIN users req ON req.id = a.requested_from
       LEFT JOIN users dec ON dec.id = a.decided_by
       WHERE a.id = ? AND a.organization_id = ?`,
      id,
      organizationId,
    );
  }

  async approve(organizationId: string, userId: string, id: string, input: Record<string, unknown>): Promise<ApprovalView> {
    const parsed = approveSchema.safeParse(input);
    if (!parsed.success) {
      if (input?.consent_confirmed !== true) {
        throw new ApprovalError(
          "consent_required",
          "Candidate consent must be explicitly confirmed before approving an invitation.",
          422,
        );
      }
      throw new ApprovalError(
        "validation_error",
        "Add a short basis describing how the candidate consented (3–500 characters).",
        400,
      );
    }
    const row = await this.row(organizationId, id);
    if (!row) throw new ApprovalError("not_found", "Approval not found.", 404);
    if (row.status !== "pending") {
      throw new ApprovalError("approval_not_pending", `This approval is already ${row.status}.`, 409);
    }
    const timestamp = nowIso();
    const consent = {
      confirmed: true,
      basis: parsed.data.consent_basis,
      confirmed_by: userId,
      confirmed_at: timestamp,
      text: CONSENT_TEXT,
    };
    await this.db.transaction(async () => {
      const update = await this.db.run(
        `UPDATE approvals SET status = 'approved', execution_status = 'queued', decided_by = ?, decided_at = ?, consent = ?, updated_at = ?
         WHERE id = ? AND organization_id = ? AND status = 'pending'`,
        userId,
        timestamp,
        JSON.stringify(consent),
        timestamp,
        id,
        organizationId,
      );
      if (update.changes !== 1) throw new ApprovalError("approval_not_pending", "This approval was already decided.", 409);
      await this.ledger(organizationId, row.mission_id, "user", userId, "approval.approved", "approval", id, "approved", {
        candidate_id: parseJson<{ candidate_id?: string }>(row.action_payload, {}).candidate_id,
        consent_basis: parsed.data.consent_basis,
        consent_confirmed: true,
      });
      await enqueueEvent(this.db, {
        organizationId,
        aggregateType: "approval",
        aggregateId: id,
        eventType: "approval.execute",
        payload: { approval_id: id },
        dedupeKey: `approval:${id}:execute`,
        maxAttempts: this.config.worker.maxAttempts,
      });
    });
    return (await this.get(organizationId, id))!;
  }

  async reject(organizationId: string, userId: string, id: string, reason?: string): Promise<ApprovalView> {
    const row = await this.row(organizationId, id);
    if (!row) throw new ApprovalError("not_found", "Approval not found.", 404);
    if (row.status !== "pending") {
      throw new ApprovalError("approval_not_pending", `This approval is already ${row.status}.`, 409);
    }
    const timestamp = nowIso();
    await this.db.transaction(async () => {
      const update = await this.db.run(
        `UPDATE approvals SET status = 'rejected', decided_by = ?, decided_at = ?, last_error = ?, updated_at = ?
         WHERE id = ? AND organization_id = ? AND status = 'pending'`,
        userId,
        timestamp,
        typeof reason === "string" && reason.trim() ? JSON.stringify({ code: "rejected_by_recruiter", message: reason.trim().slice(0, 500) }) : null,
        timestamp,
        id,
        organizationId,
      );
      if (update.changes !== 1) throw new ApprovalError("approval_not_pending", "This approval was already decided.", 409);
      await this.ledger(organizationId, row.mission_id, "user", userId, "approval.rejected", "approval", id, "rejected", {
        reason: typeof reason === "string" ? reason.trim().slice(0, 500) : null,
      });
    });
    return (await this.get(organizationId, id))!;
  }

  /** Re-enqueue execution for an approved action that was blocked or failed. Safe: same idempotency key. */
  async retryExecution(organizationId: string, userId: string, id: string): Promise<ApprovalView> {
    const row = await this.row(organizationId, id);
    if (!row) throw new ApprovalError("not_found", "Approval not found.", 404);
    if (row.status !== "approved") {
      throw new ApprovalError("approval_not_retryable", "Only approved actions can be retried.", 409);
    }
    if (!["blocked", "failed", "retrying"].includes(row.execution_status)) {
      throw new ApprovalError("approval_not_retryable", `This action is ${row.execution_status}; it cannot be retried.`, 409);
    }
    // Fail fast with an explicit connection error if Vaultio is not usable.
    await this.integrations.clientFor(organizationId);
    const timestamp = nowIso();
    await this.db.transaction(async () => {
      await this.db.run(
        `UPDATE approvals SET execution_status = 'queued', last_error = NULL, updated_at = ? WHERE id = ? AND organization_id = ?`,
        timestamp,
        id,
        organizationId,
      );
      await enqueueEvent(this.db, {
        organizationId,
        aggregateType: "approval",
        aggregateId: id,
        eventType: "approval.execute",
        payload: { approval_id: id },
        dedupeKey: `approval:${id}:retry:${newId()}`,
        maxAttempts: this.config.worker.maxAttempts,
      });
      await this.ledger(organizationId, row.mission_id, "user", userId, "approval.execution_retried", "approval", id, "queued", {
        previous_execution_status: row.execution_status,
      });
    });
    return (await this.get(organizationId, id))!;
  }

  /**
   * Worker entry point. Persists intent before dispatch, sends the stored
   * Idempotency-Key, then independently GETs the invitation to verify it.
   * Only a verified read marks the action executed. Transient failures throw so
   * the outbox retries with the same key.
   */
  async execute(id: string): Promise<void> {
    const row = await this.db.get<ApprovalRow>(`SELECT * FROM approvals WHERE id = ?`, id);
    if (!row) return;
    if (row.status !== "approved") return;
    if (["succeeded", "blocked", "failed"].includes(row.execution_status)) return;

    const payload = parseJson<{
      role_id: string;
      role_title: string;
      candidate_id: string;
      candidate_name: string;
      custom_message: string | null;
      deadline_at: string | null;
    }>(row.action_payload, {} as any);
    const consent = parseJson<{ confirmed: boolean; basis: string }>(row.consent, { confirmed: false, basis: "" });

    await this.db.run(
      `UPDATE approvals SET execution_status = 'started', updated_at = ? WHERE id = ?`,
      nowIso(),
      id,
    );

    let clientBundle;
    try {
      clientBundle = await this.integrations.clientFor(row.organization_id);
    } catch (error) {
      if (error instanceof IntegrationError) {
        await this.block(row, error.code, error.message, "Reconnect Vaultio, then retry execution from the approvals queue.");
        return;
      }
      throw error;
    }
    const { client, scopes } = clientBundle;
    if (!scopes.includes("assessment:invite")) {
      await this.block(
        row,
        "missing_scope",
        "The connected Vaultio key does not include the assessment:invite scope.",
        "Reconnect with a key that grants assessment:invite, then retry execution.",
      );
      return;
    }

    const executor = new ToolExecutor(this.db, {
      organizationId: row.organization_id,
      missionId: row.mission_id,
      userId: row.decided_by,
      scopes,
      client,
      approval: {
        approvalId: row.id,
        consentConfirmed: consent.confirmed === true,
        consentBasis: consent.basis ?? "",
        candidateId: payload.candidate_id,
        roleId: payload.role_id,
      },
    });

    try {
      const invitation = await executor.run<VaultioInvitation>(
        "vaultio.create_invitation",
        {
          role_id: payload.role_id,
          candidate_id: payload.candidate_id,
          custom_message: payload.custom_message ?? null,
          deadline_at: payload.deadline_at ?? null,
          consent: { confirmed: true, basis: consent.basis },
        },
        {
          idempotencyKey: row.idempotency_key ?? approvalIdempotencyKey(row.id),
          input: { role_id: payload.role_id, candidate_id: payload.candidate_id, custom_message: payload.custom_message ?? null, deadline_at: payload.deadline_at ?? null },
        },
      );
      const verified = await executor.run<VaultioInvitation>(
        "vaultio.get_invitation",
        { invitation_id: invitation.id },
        {
          idempotencyKey: `approval:${row.id}:verify:${invitation.id}`,
          input: { invitation_id: invitation.id },
        },
      );
      if (
        verified.id !== invitation.id ||
        verified.role_id !== payload.role_id ||
        verified.is_active !== true ||
        typeof verified.invite_url !== "string" ||
        !/^https?:\/\//.test(verified.invite_url)
      ) {
        throw new VerificationError("Vaultio returned an invitation that did not match the approved action.");
      }

      const timestamp = nowIso();
      const result = {
        invitation_id: verified.id,
        invite_url: verified.invite_url,
        role_id: verified.role_id,
        role_title: verified.role_title ?? payload.role_title,
        created: (invitation as VaultioInvitation & { created?: boolean }).created ?? null,
        verified: true,
        verified_at: timestamp,
        delivery: "link_only_not_sent",
        delivery_note: verified.delivery_note,
      };
      await this.db.transaction(async () => {
        await this.db.run(
          `UPDATE approvals SET status = 'executed', execution_status = 'succeeded', result = ?, last_error = NULL, updated_at = ? WHERE id = ?`,
          JSON.stringify(result),
          timestamp,
          id,
        );
        await this.ledger(row.organization_id, row.mission_id, "integration", null, "invitation.created_and_verified", "invitation", verified.id, "succeeded", {
          approval_id: id,
          role_id: verified.role_id,
          candidate_id: payload.candidate_id,
          verified: true,
          delivery: "link_only_not_sent",
        });
        const mission = await this.db.get<{ conversation_id: string | null }>(`SELECT conversation_id FROM missions WHERE id = ?`, row.mission_id);
        if (mission?.conversation_id) {
          await this.postMessage(
            mission.conversation_id,
            `The assessment invitation for **${payload.candidate_name}** (${payload.role_title}) is ready: ${verified.invite_url}\n\nVaultio created the link and I verified it is active. **Vaultio has not sent or confirmed delivery** — share it with the candidate yourself and keep their consent on file.`,
            {
              mission_id: row.mission_id,
              approval_id: id,
              actions: [{ label: "View approval", kind: "open_approvals" }],
            },
            `approval:${id}:executed`,
          );
        }
      });
    } catch (error) {
      if (error instanceof IntegrationError) {
        await this.block(row, error.code, error.message, "Reconnect Vaultio, then retry execution.");
        return;
      }
      if (error instanceof PolicyError) {
        await this.failPermanent(row, error.code, error.message, payload);
        return;
      }
      if (error instanceof VerificationError) {
        // Safe to retry: creating again with the same key returns the same
        // invite, and then the verification read is repeated.
        await this.retryLater(row, error.code, error.message);
        throw error;
      }
      if (error instanceof VaultioApiError) {
        if (error.status === 401) {
          const integration = await this.integrations.row(row.organization_id);
          if (integration) {
            await this.integrations.markReauthorizationRequired(integration.id, "invalid_credentials", error.message);
          }
          await this.block(row, "reauthorization_required", "Vaultio rejected the connected key while creating the invitation.", "Reconnect Vaultio, then retry execution. The same idempotency key is reused.");
          return;
        }
        if (error.status === 403) {
          await this.block(row, "missing_scope", error.message, "Reconnect with a key that grants assessment:invite, then retry execution.");
          return;
        }
        if (error.status === 409) {
          await this.failPermanent(row, error.code, error.message, payload);
          return;
        }
        if (error.status === 0 || error.status === 408 || error.status === 429 || error.status >= 500) {
          await this.retryLater(row, error.code, error.message);
          throw error;
        }
        await this.failPermanent(row, error.code, error.message, payload);
        return;
      }
      await this.failPermanent(row, "execution_error", error instanceof Error ? error.message : "The invitation action failed.", payload);
    }
  }

  async failRetryExhausted(approvalId: string, error: unknown): Promise<void> {
    const row = await this.db.get<ApprovalRow>(`SELECT * FROM approvals WHERE id = ?`, approvalId);
    if (!row || row.status !== "approved" || ["succeeded", "blocked", "failed"].includes(row.execution_status)) return;
    const message = error instanceof Error ? error.message : "Vaultio did not respond.";
    const timestamp = nowIso();
    await this.db.run(
      `UPDATE approvals SET execution_status = 'failed', last_error = ?, updated_at = ? WHERE id = ?`,
      JSON.stringify({
        code: "retry_exhausted",
        message: `Vaultio did not confirm the invitation after several attempts. The outcome is unverified — do not assume a link exists. ${message}`,
      }),
      timestamp,
      approvalId,
    );
    const payload = parseJson<Record<string, unknown>>(row.action_payload, {});
    await this.ledger(row.organization_id, row.mission_id, "system", null, "invitation.execution_failed", "approval", approvalId, "failed", {
      code: "retry_exhausted",
      candidate_id: payload.candidate_id,
    });
  }

  private async retryLater(row: ApprovalRow, code: string, message: string): Promise<void> {
    await this.db.run(
      `UPDATE approvals SET execution_status = 'retrying', last_error = ?, updated_at = ? WHERE id = ?`,
      JSON.stringify({ code, message }),
      nowIso(),
      row.id,
    );
    await this.ledger(row.organization_id, row.mission_id, "system", null, "invitation.execution_retrying", "approval", row.id, "retrying", {
      code,
    });
  }

  private async block(row: ApprovalRow, code: string, message: string, recovery: string): Promise<void> {
    await this.db.run(
      `UPDATE approvals SET execution_status = 'blocked', last_error = ?, updated_at = ? WHERE id = ?`,
      JSON.stringify({ code, message, recovery }),
      nowIso(),
      row.id,
    );
    await this.ledger(row.organization_id, row.mission_id, "system", null, "invitation.execution_blocked", "approval", row.id, "blocked", {
      code,
    });
  }

  private async failPermanent(row: ApprovalRow, code: string, message: string, payload: Record<string, unknown>): Promise<void> {
    await this.db.run(
      `UPDATE approvals SET execution_status = 'failed', last_error = ?, updated_at = ? WHERE id = ?`,
      JSON.stringify({ code, message, recovery: `Vaultio reported: ${message}` }),
      nowIso(),
      row.id,
    );
    await this.ledger(row.organization_id, row.mission_id, "system", null, "invitation.execution_failed", "approval", row.id, "failed", {
      code,
      candidate_id: payload.candidate_id ?? null,
    });
  }

  private async postMessage(conversationId: string, content: string, metadata: Record<string, unknown>, dedupeKey: string): Promise<void> {
    const timestamp = nowIso();
    await this.db.run(
      `INSERT INTO messages (id, conversation_id, role, content, metadata, dedupe_key, created_at)
       VALUES (?, ?, 'assistant', ?, ?, ?, ?) ON CONFLICT(dedupe_key) DO NOTHING`,
      newId(),
      conversationId,
      content,
      JSON.stringify(metadata),
      dedupeKey,
      timestamp,
    );
    await this.db.run(`UPDATE conversations SET updated_at = ? WHERE id = ?`, timestamp, conversationId);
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

  private approvalView(row: ApprovalRow): ApprovalView {
    return {
      id: row.id,
      mission_id: row.mission_id,
      organization_id: row.organization_id,
      action_type: row.action_type,
      action_payload: parseJson(row.action_payload, {} as ApprovalView["action_payload"]),
      status: row.status,
      execution_status: row.execution_status,
      execution_error: row.last_error,
      requested_from: row.requested_from,
      requested_by_name: row.requested_by_name ?? null,
      decided_by: row.decided_by,
      decided_by_name: row.decided_by_name ?? null,
      decided_at: row.decided_at,
      created_at: row.created_at,
      updated_at: row.updated_at,
      consent: parseJson(row.consent, null),
      result: parseJson(row.result, null),
      last_error: parseJson(row.last_error, null),
    };
  }

  private view(row: ApprovalRow): ApprovalView {
    return this.approvalView(row);
  }
}
