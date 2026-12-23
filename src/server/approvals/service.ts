import type {
  ApprovalFollowUpCandidate,
  ApprovalFollowUpOutcome,
  ApprovalRoleChanges,
  ApprovalView,
  VaultioFollowUpEmailResult,
  VaultioInvitation,
  VaultioInvitationEmailResult,
  VaultioRole,
} from "../../shared/domain";
import { z } from "zod";
import type { XeeraConfig } from "../config";
import { hashJson, newId, nowIso } from "../crypto";
import type { XeeraDb } from "../db";
import { parseJson } from "../db";
import { IntegrationError, IntegrationStore } from "../integrations/store";
import { ToolExecutor } from "../agent/executor";
import { approvalIdempotencyKey, PolicyError } from "../agent/policy";
import { roleCreateInputSchema, roleUpdateInputSchema } from "../agent/registry";
import { VaultioApiError } from "../vaultio/client";
import { enqueueEvent } from "../worker/outbox";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const ROLE_CREATE_FIELDS = [
  "title", "description", "required_skills", "location", "is_remote", "job_type",
  "experience_level", "role_domain", "budget", "deadline", "benefits", "application_instructions",
] as const;
const ROLE_POST_INPUT_KEYS = new Set<string>(["kind", "operation", "conversation_id", ...ROLE_CREATE_FIELDS]);
const ROLE_UPDATE_INPUT_KEYS = new Set<string>(["kind", "operation", "conversation_id", "role_id", "status", ...ROLE_CREATE_FIELDS]);

function isRoleActionType(actionType: string): actionType is "role_post" | "role_update" {
  return actionType === "role_post" || actionType === "role_update";
}

function zodIssueMessage(error: z.ZodError): string {
  return error.issues.map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`).join("; ");
}

/**
 * Verified role state must match every field of the approved mutation that the
 * Vaultio role read exposes. Fields Vaultio does not return on roleDto
 * (deadline, benefits, application_instructions) are not asserted here.
 */
function roleMatchesApprovedMutation(role: VaultioRole, mutation: Record<string, unknown>, isCreate: boolean): boolean {
  if (!role.id) return false;
  if ("title" in mutation && role.title !== mutation.title) return false;
  if ("description" in mutation && role.description !== mutation.description) return false;
  if ("required_skills" in mutation && hashJson(role.required_skills ?? []) !== hashJson(mutation.required_skills ?? [])) return false;
  if ("status" in mutation && role.status !== mutation.status) return false;
  if ("job_type" in mutation && (role.job_type ?? null) !== ((mutation.job_type ?? null) as string | null)) return false;
  if ("experience_level" in mutation && (role.experience_level ?? null) !== ((mutation.experience_level ?? null) as string | null)) return false;
  if ("is_remote" in mutation && role.is_remote !== mutation.is_remote) return false;
  if ("location" in mutation) {
    const expected = mutation.location === null || mutation.location === "" || mutation.location === undefined ? "Remote" : mutation.location;
    if ((role.location ?? null) !== expected) return false;
  }
  if ("role_domain" in mutation) {
    const expected = (mutation.role_domain ?? null) as string | null;
    if (isCreate && !expected) {
      // Vaultio classifies by rules when the domain is omitted or empty.
      if (!role.role_domain) return false;
    } else if ((role.role_domain ?? null) !== expected) {
      return false;
    }
  }
  if ("budget" in mutation) {
    if (role.budget === null || role.budget === undefined) return false;
    if (Number(role.budget) !== Number(mutation.budget)) return false;
  }
  if (isCreate) {
    if (!("location" in mutation) && role.location !== "Remote") return false;
    if (!("is_remote" in mutation) && role.is_remote !== true) return false;
    if (role.status !== "open") return false;
  }
  return true;
}

export const CONSENT_TEXT =
  "The candidate has been informed about this assessment invitation and consents to receiving it by email. Confirming records this attestation in the audit ledger.";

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
      invite_url_preview: "Vaultio creates the invitation link and emails it to the candidate when the approved action runs.",
      delivery_note:
        "After approval and recorded candidate consent, Vaultio creates the invitation link and emails it to the candidate through Vaultio's email service.",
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
          `I prepared an assessment invitation for **${candidateName}** (${mission.role_title ?? "role"}). Once you approve it and confirm the candidate has consented, Vaultio will create the invitation link and email it to them for me.`,
          { mission_id: missionId, actions: [{ label: "Review approval", kind: "open_approvals" }] },
          `approval:${id}:requested`,
        );
      }
    });
    return (await this.get(organizationId, id))!;
  }

  /**
   * Prepares a human-approved role posting or update. Nothing is written to
   * Vaultio here: the exact normalised mutation is stored with its hash and
   * only executed after a recruiter approves this specific approval.
   */
  async prepareRoleApproval(
    organizationId: string,
    userId: string,
    input: Record<string, unknown>,
  ): Promise<ApprovalView> {
    const rawKind = input.kind ?? input.operation;
    const actionType: "role_post" | "role_update" | null =
      rawKind === "role_post" || rawKind === "create"
        ? "role_post"
        : rawKind === "role_update" || rawKind === "update"
          ? "role_update"
          : null;
    if (!actionType) {
      throw new ApprovalError("validation_error", "kind must be role_post (create) or role_update.", 400);
    }
    const allowedKeys = actionType === "role_post" ? ROLE_POST_INPUT_KEYS : ROLE_UPDATE_INPUT_KEYS;
    const body: Record<string, unknown> = {};
    for (const key of Object.keys(input)) {
      if (!allowedKeys.has(key)) {
        throw new ApprovalError("validation_error", `Unknown field: ${key}`, 400);
      }
      if (key === "kind" || key === "operation" || key === "conversation_id") continue;
      if (input[key] !== undefined) body[key] = input[key];
    }

    // Only keys carrying the separate roles:write scope can propose role writes.
    const { client, scopes } = await this.integrations.clientFor(organizationId);
    if (!scopes.includes("roles:write")) {
      throw new ApprovalError(
        "missing_scope",
        "The connected Vaultio key does not include the optional roles:write scope. Reconnect with a key that grants it to post or update roles.",
        409,
      );
    }

    // Never post into a conversation owned by another organisation.
    let conversationId: string | null = null;
    if (typeof input.conversation_id === "string" && UUID_RE.test(input.conversation_id)) {
      const conversation = await this.db.get<{ id: string }>(
        `SELECT id FROM conversations WHERE id = ? AND organization_id = ? AND user_id = ?`,
        input.conversation_id,
        organizationId,
        userId,
      );
      conversationId = conversation?.id ?? null;
    }

    let mutation: Record<string, unknown>;
    let payloadHash: string;
    let roleId: string | null = null;
    let roleTitle: string;
    let current: VaultioRole | null = null;
    let proposedRole: Record<string, unknown>;
    let changes: ApprovalRoleChanges | null = null;

    if (actionType === "role_post") {
      const parsed = roleCreateInputSchema.safeParse(body);
      if (!parsed.success) {
        throw new ApprovalError("validation_error", zodIssueMessage(parsed.error), 400);
      }
      mutation = parsed.data as Record<string, unknown>;
      payloadHash = hashJson(mutation);
      roleTitle = parsed.data.title;
      proposedRole = mutation;
    } else {
      const parsed = roleUpdateInputSchema.safeParse(body);
      if (!parsed.success) {
        throw new ApprovalError("validation_error", zodIssueMessage(parsed.error), 400);
      }
      const { role_id, ...patch } = parsed.data;
      mutation = parsed.data as Record<string, unknown>;
      payloadHash = hashJson(mutation);
      roleId = role_id;
      proposedRole = patch as Record<string, unknown>;

      const reader = new ToolExecutor(this.db, { organizationId, missionId: null, userId, scopes, client });
      try {
        current = await reader.run<VaultioRole>(
          "vaultio.get_role",
          { role_id: roleId },
          { idempotencyKey: `role-approval-read:${newId()}`, input: { role_id: roleId } },
        );
      } catch (error) {
        if (error instanceof VaultioApiError && error.status === 404) {
          throw new ApprovalError("role_not_found", "That role was not found in the connected Vaultio organisation.", 404);
        }
        throw error;
      }
      roleTitle = typeof patch.title === "string" ? patch.title : current.title;
      changes = this.roleChanges(current, patch);
    }

    const existing = await this.db.get<ApprovalRow>(
      `SELECT * FROM approvals WHERE organization_id = ? AND action_type = ? AND status IN ('pending','approved','executed')
         AND json_extract(action_payload, '$.payload_hash') = ?
         AND COALESCE(json_extract(action_payload, '$.role_id'), '') = ?
       ORDER BY created_at DESC LIMIT 1`,
      organizationId,
      actionType,
      payloadHash,
      roleId ?? "",
    );
    if (existing) return this.view(existing);

    const id = newId();
    const missionId = newId();
    const timestamp = nowIso();
    const payload = {
      kind: actionType,
      payload_hash: payloadHash,
      ...(roleId ? { role_id: roleId } : {}),
      role_title: roleTitle,
      role: proposedRole,
      ...(changes ? { changes } : {}),
      consent_required: false,
      consent_note:
        actionType === "role_post"
          ? "Posting a role does not contact candidates. A human must approve this exact role payload."
          : "Updating a role does not contact candidates. A human must approve this exact role change.",
    };
    const objective = actionType === "role_post" ? `Post role: ${roleTitle}` : `Update role: ${roleTitle}`;
    const cardSummary = changes && Object.keys(changes).length
      ? this.describeRoleChanges(changes)
      : "updated role details";

    await this.db.transaction(async () => {
      await this.db.run(
        `INSERT INTO missions (id, organization_id, requested_by, conversation_id, mission_type, objective, status,
           external_role_id, role_title, input, progress, checkpoint, started_at, finished_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'role_management', ?, 'completed', ?, ?, ?, ?, '{}', ?, ?, ?, ?)`,
        missionId,
        organizationId,
        userId,
        conversationId,
        objective,
        roleId,
        roleTitle,
        JSON.stringify({ operation: actionType === "role_post" ? "create" : "update", role_id: roleId }),
        JSON.stringify({ stage: "completed", message: "Awaiting human approval of the exact role change" }),
        timestamp,
        timestamp,
        timestamp,
        timestamp,
      );
      await this.db.run(
        `INSERT INTO approvals (id, organization_id, mission_id, requested_from, action_type, action_payload, status, execution_status, idempotency_key, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', 'not_started', ?, ?, ?)`,
        id,
        organizationId,
        missionId,
        userId,
        actionType,
        JSON.stringify(payload),
        approvalIdempotencyKey(id),
        timestamp,
        timestamp,
      );
      await this.ledger(organizationId, missionId, "user", userId, "approval.requested", "approval", id, "pending", {
        kind: actionType,
        role_id: roleId,
        role_title: roleTitle,
        payload_hash: payloadHash,
      });
      if (conversationId) {
        await this.postMessage(
          conversationId,
          actionType === "role_post"
            ? `I prepared a new role posting for **${roleTitle}**. Review the exact details and approve when you're ready - Vaultio will only post it after you approve, and I'll verify the saved role afterwards.`
            : `I prepared an update to **${roleTitle}** (${cardSummary}). Review the exact change and approve when you're ready - Vaultio will only update the role after you approve, and I'll verify the change afterwards.`,
          { mission_id: missionId, actions: [{ label: "Review approval", kind: "open_approvals" }] },
          `approval:${id}:requested`,
        );
      }
    });
    return (await this.get(organizationId, id))!;
  }

  private roleChanges(current: VaultioRole, patch: Record<string, unknown>): ApprovalRoleChanges {
    const changes: ApprovalRoleChanges = {};
    const has = (key: string) => Object.prototype.hasOwnProperty.call(patch, key);
    for (const key of ["title", "description", "required_skills", "location", "is_remote", "job_type", "experience_level", "role_domain", "budget", "status"]) {
      if (!has(key)) continue;
      const from = (current as any)[key] ?? null;
      let to = (patch as any)[key] ?? null;
      let differs: boolean;
      if (key === "required_skills") {
        differs = hashJson(current.required_skills ?? []) !== hashJson(to ?? []);
      } else if (key === "budget") {
        differs = current.budget === null || current.budget === undefined || Number(current.budget) !== Number(to);
      } else if (key === "location") {
        if (to === null || to === "") to = "Remote";
        differs = (current.location ?? null) !== to;
      } else {
        differs = from !== to;
      }
      if (differs) changes[key] = { from, to };
    }
    // Vaultio's role read does not return these fields, so the previous value
    // is unknown; show them as additions the approver is accepting.
    for (const key of ["deadline", "benefits", "application_instructions"]) {
      if (!has(key)) continue;
      changes[key] = { from: null, to: (patch as any)[key] ?? null, previous_known: false };
    }
    return changes;
  }

  private describeRoleChanges(changes: ApprovalRoleChanges): string {
    const show = (value: unknown) => {
      if (value === null || value === undefined) return "none";
      if (Array.isArray(value)) return value.length ? value.join(", ") : "none";
      const text = String(value);
      return text.length > 80 ? `${text.slice(0, 77)}...` : text;
    };
    return Object.entries(changes)
      .slice(0, 8)
      .map(([field, change]) => change.previous_known === false
        ? `${field.replace(/_/g, " ")} -> ${show(change.to)}`
        : `${field.replace(/_/g, " ")}: ${show(change.from)} -> ${show(change.to)}`)
      .join("; ");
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
    const row = await this.row(organizationId, id);
    if (!row) throw new ApprovalError("not_found", "Approval not found.", 404);
    if (row.status !== "pending") {
      throw new ApprovalError("approval_not_pending", `This approval is already ${row.status}.`, 409);
    }
    const payload = parseJson<Record<string, any>>(row.action_payload, {});
    const isFollowUp = row.action_type === "assessment_follow_up";
    const isRole = isRoleActionType(row.action_type);
    const timestamp = nowIso();

    let consent: { confirmed: boolean; basis: string; confirmed_by: string; confirmed_at: string; text: string };
    if (isRole) {
      // Role writes never involve candidate consent: approving records the
      // recruiter's decision on the exact role posting/update shown to them.
      const note = typeof input?.note === "string" ? input.note.trim() : "";
      const basis = (note || (typeof input?.consent_basis === "string" ? input.consent_basis.trim() : "") || "Role change approved by a recruiter in Xeera").slice(0, 500);
      consent = {
        confirmed: true,
        basis,
        confirmed_by: userId,
        confirmed_at: timestamp,
        text: row.action_type === "role_post"
          ? "This approves posting the exact role shown in Xeera. No candidate is contacted by this action."
          : "This approves the exact role update shown in Xeera. No candidate is contacted by this action.",
      };
    } else if (isFollowUp) {
      // Follow-up reminders reuse the consent recorded with the original
      // invitation; the recruiter still explicitly approves this batch.
      const note = typeof input?.note === "string" ? input.note.trim().slice(0, 500) : "";
      consent = {
        confirmed: true,
        basis: note || "Original invitation consent on file",
        confirmed_by: userId,
        confirmed_at: timestamp,
        text: "Follow-up reminders go only to candidates who were invited after recorded consent and have not completed the assessment.",
      };
    } else {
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
          "Add a short basis describing how the candidate consented (3-500 characters).",
          400,
        );
      }
      consent = {
        confirmed: true,
        basis: parsed.data.consent_basis,
        confirmed_by: userId,
        confirmed_at: timestamp,
        text: CONSENT_TEXT,
      };
    }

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
        candidate_id: payload.candidate_id ?? null,
        candidate_ids: Array.isArray(payload.candidates) ? payload.candidates.map((c: any) => c.candidate_id) : undefined,
        kind: isRole ? row.action_type : isFollowUp ? "assessment_follow_up" : "assessment_invitation",
        ...(isRole ? {
          role_id: payload.role_id ?? null,
          role_title: payload.role_title ?? null,
          payload_hash: payload.payload_hash ?? null,
        } : {}),
        consent_basis: consent.basis,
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
  /**
   * Worker entry point. Dispatches by approval action type. Every side effect
   * is persisted and independently verified before Xeera marks it done;
   * transient failures throw so the outbox retries with the same keys.
   */
  async execute(id: string): Promise<void> {
    const row = await this.db.get<ApprovalRow>(`SELECT * FROM approvals WHERE id = ?`, id);
    if (!row) return;
    if (row.status !== "approved") return;
    if (["succeeded", "blocked", "failed"].includes(row.execution_status)) return;
    if (row.action_type === "assessment_follow_up") {
      await this.executeFollowUps(row);
      return;
    }
    if (isRoleActionType(row.action_type)) {
      await this.executeRoleChange(row);
      return;
    }
    await this.executeInvitation(row);
  }

  /**
   * Creates the invitation with the stored Idempotency-Key, independently GETs
   * it to verify it, then asks Vaultio to email it to the candidate through
   * Vaultio's existing transactional email service.
   */
  private async executeInvitation(row: ApprovalRow): Promise<void> {
    const id = row.id;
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
        kind: "assessment_invitation",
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
      const baseResult = {
        invitation_id: verified.id,
        invite_url: verified.invite_url,
        role_id: verified.role_id,
        role_title: verified.role_title ?? payload.role_title,
        created: (invitation as VaultioInvitation & { created?: boolean }).created ?? null,
        verified: true,
        verified_at: timestamp,
      };

      // Email the invitation through Vaultio's existing email infrastructure.
      let email: VaultioInvitationEmailResult | null = null;
      let emailFailure: { code: string; message: string } | null = null;
      try {
        email = await executor.run<VaultioInvitationEmailResult>(
          "vaultio.send_invitation_email",
          {
            invitation_id: verified.id,
            role_id: payload.role_id,
            candidate_id: payload.candidate_id,
            custom_message: payload.custom_message ?? null,
            consent: { confirmed: true, basis: consent.basis },
          },
          {
            idempotencyKey: `approval:${row.id}:email:${verified.id}`,
            input: {
              invitation_id: verified.id,
              role_id: payload.role_id,
              candidate_id: payload.candidate_id,
              custom_message: payload.custom_message ?? null,
            },
          },
        );
      } catch (error) {
        if (error instanceof VaultioApiError && (error.status === 0 || error.status === 408 || error.status === 429 || error.status >= 500)) throw error;
        if (error instanceof IntegrationError) throw error;
        emailFailure = {
          code: (error as any)?.code ?? "email_failed",
          message: error instanceof Error ? error.message : "Vaultio could not email the invitation.",
        };
      }

      if (emailFailure || !email) {
        const emailErrorMessage = emailFailure?.message ?? "Vaultio did not confirm the email.";
        const failedResult = {
          ...baseResult,
          delivery: "email_failed",
          delivery_note: "The invitation link is active, but Vaultio could not email it to the candidate.",
          email_sent: false,
          email_error: emailErrorMessage,
        };
        await this.db.transaction(async () => {
          // Keep status 'approved' so the recruiter can retry the email from the
          // approvals queue; the verified link is already saved in result.
          await this.db.run(
            `UPDATE approvals SET execution_status = 'failed', result = ?, last_error = ?, updated_at = ? WHERE id = ?`,
            JSON.stringify(failedResult),
            JSON.stringify({
              code: emailFailure?.code ?? "email_failed",
              message: emailErrorMessage,
              recovery: "Copy the verified link from the approval card, or retry execution to send the email again.",
            }),
            nowIso(),
            id,
          );
          await this.ledger(row.organization_id, row.mission_id, "integration", null, "invitation.email_failed", "invitation", verified.id, "failed", {
            approval_id: id,
            role_id: verified.role_id,
            candidate_id: payload.candidate_id,
            code: emailFailure?.code ?? "email_failed",
          });
          const mission = await this.db.get<{ conversation_id: string | null }>(`SELECT conversation_id FROM missions WHERE id = ?`, row.mission_id);
          if (mission?.conversation_id) {
            await this.postMessage(
              mission.conversation_id,
              `I created and verified the invitation link for **${payload.candidate_name}** (${baseResult.role_title}), but Vaultio couldn't email it: ${emailErrorMessage}\n\nYou can copy the link from the approval card, or retry sending from there.`,
              {
                mission_id: row.mission_id,
                approval_id: id,
                actions: [{ label: "View approval", kind: "open_approvals" }],
              },
              `approval:${id}:email_failed`,
            );
          }
        });
        return;
      }

      const result = {
        ...baseResult,
        delivery: "email_sent",
        delivery_note: "Vaultio created the link, emailed the invitation to the candidate, and the link is active.",
        email_sent: true,
        email_sent_at: email.sent_at,
        recipient_masked: email.recipient_masked,
        email_message_id: email.message_id ?? null,
      };
      await this.db.transaction(async () => {
        await this.db.run(
          `UPDATE approvals SET status = 'executed', execution_status = 'succeeded', result = ?, last_error = NULL, updated_at = ? WHERE id = ?`,
          JSON.stringify(result),
          nowIso(),
          id,
        );
        await this.db.run(
          `INSERT INTO invitation_deliveries (id, organization_id, mission_id, approval_id, role_id, role_title, candidate_id, candidate_name, invitation_id, invite_url, delivery_status, recipient_masked, message_id, sent_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'sent', ?, ?, ?, ?, ?)
           ON CONFLICT(organization_id, role_id, candidate_id) DO UPDATE SET
             mission_id = excluded.mission_id, approval_id = excluded.approval_id, role_title = excluded.role_title,
             candidate_name = excluded.candidate_name, invitation_id = excluded.invitation_id, invite_url = excluded.invite_url,
             delivery_status = 'sent', recipient_masked = excluded.recipient_masked, message_id = excluded.message_id,
             sent_at = excluded.sent_at, updated_at = excluded.updated_at`,
          newId(),
          row.organization_id,
          row.mission_id,
          id,
          payload.role_id,
          result.role_title,
          payload.candidate_id,
          payload.candidate_name,
          verified.id,
          verified.invite_url,
          email.recipient_masked,
          email.message_id ?? null,
          email.sent_at,
          timestamp,
          timestamp,
        );
        await this.ledger(row.organization_id, row.mission_id, "integration", null, "invitation.created_and_verified", "invitation", verified.id, "succeeded", {
          approval_id: id,
          role_id: verified.role_id,
          candidate_id: payload.candidate_id,
          verified: true,
          delivery: "email_sent",
          recipient_masked: email.recipient_masked,
        });
        await this.ledger(row.organization_id, row.mission_id, "integration", null, "invitation.email_sent", "invitation", verified.id, "succeeded", {
          approval_id: id,
          role_id: verified.role_id,
          candidate_id: payload.candidate_id,
          recipient_masked: email.recipient_masked,
          message_id: email.message_id ?? null,
        });
        const mission = await this.db.get<{ conversation_id: string | null }>(`SELECT conversation_id FROM missions WHERE id = ?`, row.mission_id);
        if (mission?.conversation_id) {
          await this.postMessage(
            mission.conversation_id,
            `Invitation sent - Vaultio emailed **${payload.candidate_name}** (${result.role_title}) at ${email.recipient_masked} and I verified the link is active: ${verified.invite_url}\n\nI'll keep an eye on who hasn't started. Say "follow up with pending candidates" whenever you'd like me to send a gentle reminder.`,
            {
              mission_id: row.mission_id,
              approval_id: id,
              actions: [
                { label: "View approval", kind: "open_approvals" },
                { label: "Follow up with pending candidates", kind: "follow_up_pending" },
              ],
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
          await this.block(row, "reauthorization_required", "Vaultio rejected the connected key while creating the invitation.", "Reconnect Vaultio, then retry execution. The invitation was not created.");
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

  /**
   * Creates or updates a role with the stored Idempotency-Key, independently
   * GETs the role to verify it, and only then marks the approval executed.
   */
  private async executeRoleChange(row: ApprovalRow): Promise<void> {
    const id = row.id;
    const payload = parseJson<{
      kind?: string;
      payload_hash?: string;
      role_id?: string;
      role_title?: string;
      role?: Record<string, unknown>;
      changes?: ApprovalRoleChanges;
    }>(row.action_payload, {});
    const consent = parseJson<{ confirmed: boolean; basis: string }>(row.consent, { confirmed: false, basis: "" });
    const isCreate = row.action_type === "role_post";
    const mutation = payload.role && typeof payload.role === "object" && !Array.isArray(payload.role) ? payload.role : null;
    const roleId = typeof payload.role_id === "string" ? payload.role_id : "";
    const payloadHash = typeof payload.payload_hash === "string" ? payload.payload_hash : "";
    const toolInput = isCreate
      ? mutation
      : mutation && UUID_RE.test(roleId)
        ? { role_id: roleId, ...mutation }
        : null;
    if (payload.kind !== row.action_type || !mutation || !payloadHash || !toolInput || hashJson(toolInput) !== payloadHash) {
      await this.failPermanent(row, "invalid_payload", "This role approval payload is incomplete or does not match its approved hash.", payload as any);
      return;
    }

    await this.db.run(`UPDATE approvals SET execution_status = 'started', updated_at = ? WHERE id = ?`, nowIso(), id);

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
    if (!scopes.includes("roles:write")) {
      await this.block(
        row,
        "missing_scope",
        "The connected Vaultio key does not include the roles:write scope.",
        "Reconnect with a key that grants roles:write, then retry execution.",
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
        candidateId: "",
        roleId,
        kind: isCreate ? "role_post" : "role_update",
        payloadHash,
      },
    });

    try {
      const written = await executor.run<VaultioRole>(
        isCreate ? "vaultio.create_role" : "vaultio.update_role",
        toolInput,
        {
          idempotencyKey: row.idempotency_key ?? approvalIdempotencyKey(row.id),
          input: toolInput,
        },
      );
      const writtenRoleId = written?.id;
      if (!writtenRoleId || (roleId && writtenRoleId !== roleId)) {
        throw new VerificationError("Vaultio returned a role that did not match the approved action.");
      }
      const verified = await executor.run<VaultioRole>(
        "vaultio.get_role",
        { role_id: writtenRoleId },
        {
          idempotencyKey: `approval:${row.id}:verify:${writtenRoleId}`,
          input: { role_id: writtenRoleId },
        },
      );
      if (verified.id !== writtenRoleId || !roleMatchesApprovedMutation(verified, mutation, isCreate)) {
        throw new VerificationError("Vaultio returned a role that did not match the approved action.");
      }

      const timestamp = nowIso();
      const title = verified.title || (typeof mutation.title === "string" ? mutation.title : payload.role_title ?? "the role");
      const changedFields = Object.keys(payload.changes ?? {});
      const result = {
        role_id: verified.id,
        role_title: title,
        operation: isCreate ? "created" as const : "updated" as const,
        status: verified.status,
        role_domain: verified.role_domain ?? null,
        experience_level: verified.experience_level ?? null,
        location: verified.location ?? null,
        is_remote: verified.is_remote ?? null,
        job_type: verified.job_type ?? null,
        required_skills: verified.required_skills ?? [],
        verified: true,
        verified_at: timestamp,
        ...(isCreate ? {} : { changes: changedFields }),
      };
      await this.db.transaction(async () => {
        await this.db.run(
          `UPDATE approvals SET status = 'executed', execution_status = 'succeeded', result = ?, last_error = NULL, updated_at = ? WHERE id = ?`,
          JSON.stringify(result),
          timestamp,
          id,
        );
        await this.ledger(
          row.organization_id,
          row.mission_id,
          "integration",
          null,
          isCreate ? "role.created_and_verified" : "role.updated_and_verified",
          "role",
          verified.id,
          "succeeded",
          {
            approval_id: id,
            role_id: verified.id,
            role_title: title,
            payload_hash: payloadHash,
            verified: true,
            status: verified.status,
            ...(isCreate ? {} : { changes: changedFields }),
          },
        );
        const mission = await this.db.get<{ conversation_id: string | null }>(`SELECT conversation_id FROM missions WHERE id = ?`, row.mission_id);
        if (mission?.conversation_id) {
          await this.postMessage(
            mission.conversation_id,
            isCreate
              ? `Role posted - **${title}** is **${verified.status}** in Vaultio (role ${verified.id}). I verified the saved role matches what you approved.`
              : `Role updated - **${title}** is **${verified.status}** in Vaultio (role ${verified.id}). I verified the saved role matches the change you approved.`,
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
        await this.failPermanent(row, error.code, error.message, payload as any);
        return;
      }
      if (error instanceof VerificationError) {
        // Safe to retry: the same Idempotency-Key returns the same role write
        // and the verification read is repeated.
        await this.retryLater(row, error.code, error.message);
        throw error;
      }
      if (error instanceof VaultioApiError) {
        if (error.status === 401) {
          const integration = await this.integrations.row(row.organization_id);
          if (integration) {
            await this.integrations.markReauthorizationRequired(integration.id, "invalid_credentials", error.message);
          }
          await this.block(row, "reauthorization_required", "Vaultio rejected the connected key while saving the role.", "Reconnect Vaultio, then retry execution. The role change was not confirmed.");
          return;
        }
        if (error.status === 403) {
          await this.block(row, "missing_scope", error.message, "Reconnect with a key that grants roles:write, then retry execution.");
          return;
        }
        if (error.status === 409) {
          await this.failPermanent(row, error.code, error.message, payload as any);
          return;
        }
        if (error.status === 0 || error.status === 408 || error.status === 429 || error.status >= 500) {
          await this.retryLater(row, error.code, error.message);
          throw error;
        }
        await this.failPermanent(row, error.code, error.message, payload as any);
        return;
      }
      await this.failPermanent(row, "execution_error", error instanceof Error ? error.message : "The role action failed.", payload as any);
    }
  }

  /**
   * Sends approved follow-up reminders to invited candidates who have not
   * completed the assessment yet. Each candidate is emailed through Vaultio
   * with a per-candidate idempotency key, so retries never double-send.
   */
  private async executeFollowUps(row: ApprovalRow): Promise<void> {
    const payload = parseJson<{
      role_id: string;
      role_title: string;
      invitation_id: string;
      candidates: ApprovalFollowUpCandidate[];
      custom_message?: string | null;
    }>(row.action_payload, { role_id: "", role_title: "", invitation_id: "", candidates: [] });
    const consent = parseJson<{ confirmed: boolean; basis: string }>(row.consent, { confirmed: false, basis: "" });
    const candidates = Array.isArray(payload.candidates) ? payload.candidates : [];
    if (!payload.invitation_id || !payload.role_id || !candidates.length) {
      await this.failPermanent(row, "invalid_payload", "This follow-up approval has no candidates to remind.", payload as any);
      return;
    }

    await this.db.run(`UPDATE approvals SET execution_status = 'started', updated_at = ? WHERE id = ?`, nowIso(), row.id);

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

    const sent: ApprovalFollowUpOutcome["sent"] = [];
    const skipped: ApprovalFollowUpOutcome["skipped"] = [];
    const failed: ApprovalFollowUpOutcome["failed"] = [];

    try {
      for (const candidate of candidates) {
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
            candidateId: candidate.candidate_id,
            roleId: payload.role_id,
            kind: "assessment_follow_up",
          },
        });
        const invitationId = typeof candidate.invitation_id === "string" && candidate.invitation_id
          ? candidate.invitation_id
          : null;
        if (!invitationId) {
          throw new ApprovalError("invalid_payload", "A follow-up candidate is missing their own invitation id.");
        }
        try {
          const delivered = await executor.run<VaultioFollowUpEmailResult>(
            "vaultio.send_follow_up",
            {
              invitation_id: invitationId,
              role_id: candidate.role_id ?? payload.role_id,
              candidate_id: candidate.candidate_id,
              custom_message: payload.custom_message ?? null,
            },
            {
              idempotencyKey: `approval:${row.id}:followup:${candidate.candidate_id}`,
              input: {
                invitation_id: invitationId,
                role_id: candidate.role_id ?? payload.role_id,
                candidate_id: candidate.candidate_id,
                custom_message: payload.custom_message ?? null,
              },
            },
          );
          sent.push({
            candidate_id: candidate.candidate_id,
            candidate_name: candidate.candidate_name,
            recipient_masked: delivered.recipient_masked,
            sent_at: delivered.sent_at,
            message_id: delivered.message_id ?? null,
          });
          // An idempotent replay returns the original sent_at; only count it once.
          await this.db.run(
            `UPDATE invitation_deliveries SET follow_up_count = follow_up_count + 1, last_follow_up_at = ?, updated_at = ?
             WHERE organization_id = ? AND role_id = ? AND candidate_id = ? AND (last_follow_up_at IS NULL OR last_follow_up_at <> ?)`,
            delivered.sent_at,
            nowIso(),
            row.organization_id,
            payload.role_id,
            candidate.candidate_id,
            delivered.sent_at,
          );
        } catch (error) {
          if (error instanceof VaultioApiError) {
            if (error.status === 409 && error.code === "assessment_already_completed") {
              skipped.push({ candidate_id: candidate.candidate_id, candidate_name: candidate.candidate_name, reason: "already_completed" });
              continue;
            }
            if (error.status === 429 && error.code === "follow_up_too_soon") {
              skipped.push({ candidate_id: candidate.candidate_id, candidate_name: candidate.candidate_name, reason: "followed_up_recently" });
              continue;
            }
            if (error.isTransient) throw error;
            failed.push({ candidate_id: candidate.candidate_id, candidate_name: candidate.candidate_name, reason: error.message });
            continue;
          }
          if (error instanceof IntegrationError) throw error;
          if (error instanceof PolicyError) throw error;
          failed.push({ candidate_id: candidate.candidate_id, candidate_name: candidate.candidate_name, reason: error instanceof Error ? error.message : "Follow-up failed" });
        }
      }

      const timestamp = nowIso();
      const outcome: ApprovalFollowUpOutcome = { sent, skipped, failed };
      const allFailed = sent.length === 0 && failed.length > 0;
      const result = {
        role_id: payload.role_id,
        role_title: payload.role_title,
        invitation_id: payload.invitation_id,
        sent_count: sent.length,
        skipped_count: skipped.length,
        failed_count: failed.length,
        follow_ups: outcome,
        completed_at: timestamp,
      };
      const failureMessage = failed.map((item) => `${item.candidate_name}: ${item.reason}`).join("; ");
      await this.db.transaction(async () => {
        await this.db.run(
          `UPDATE approvals SET status = 'executed', execution_status = ?, result = ?, last_error = ?, updated_at = ? WHERE id = ?`,
          allFailed ? "failed" : "succeeded",
          JSON.stringify(result),
          allFailed ? JSON.stringify({ code: "follow_up_failed", message: failureMessage || "Follow-up delivery failed.", recovery: "Retry execution from the approvals queue." }) : null,
          timestamp,
          row.id,
        );
        await this.ledger(row.organization_id, row.mission_id, "integration", null, "invitation.follow_ups_sent", "approval", row.id, allFailed ? "failed" : "succeeded", {
          approval_id: row.id,
          role_id: payload.role_id,
          sent: sent.map((item) => ({ candidate_id: item.candidate_id, recipient_masked: item.recipient_masked })),
          skipped: skipped.map((item) => ({ candidate_id: item.candidate_id, reason: item.reason })),
          failed: failed.map((item) => ({ candidate_id: item.candidate_id, reason: item.reason })),
        });
        const mission = await this.db.get<{ conversation_id: string | null }>(`SELECT conversation_id FROM missions WHERE id = ?`, row.mission_id);
        if (mission?.conversation_id) {
          const lines: string[] = [];
          if (sent.length) {
            lines.push(`Follow-up${sent.length === 1 ? "" : "s"} sent to **${sent.length}** candidate${sent.length === 1 ? "" : "s"} for **${payload.role_title}**: ${sent.map((item) => `${item.candidate_name} (${item.recipient_masked})`).join(", ")}.`);
          } else if (!allFailed) {
            lines.push(`No follow-ups were sent for **${payload.role_title}** - everyone eligible had already completed the assessment or was reminded recently.`);
          } else {
            lines.push(`I couldn't send the follow-ups for **${payload.role_title}**: ${failureMessage}`);
          }
          if (sent.length && skipped.length) {
            const labels: Record<string, string> = { already_completed: "already completed", followed_up_recently: "followed up recently" };
            lines.push(`Skipped: ${skipped.map((item) => `${item.candidate_name} (${labels[item.reason] ?? item.reason})`).join(", ")}.`);
          }
          if (sent.length && failed.length) {
            lines.push(`Couldn't email: ${failed.map((item) => `${item.candidate_name} (${item.reason})`).join("; ")}.`);
          }
          await this.postMessage(
            mission.conversation_id,
            lines.join("\n\n"),
            {
              mission_id: row.mission_id,
              approval_id: row.id,
              actions: [{ label: "View approval", kind: "open_approvals" }],
            },
            `approval:${row.id}:executed`,
          );
        }
      });
    } catch (error) {
      if (error instanceof IntegrationError) {
        await this.block(row, error.code, error.message, "Reconnect Vaultio, then retry execution.");
        return;
      }
      if (error instanceof PolicyError) {
        await this.failPermanent(row, error.code, error.message, payload as any);
        return;
      }
      if (error instanceof VaultioApiError) {
        if (error.status === 401) {
          const integration = await this.integrations.row(row.organization_id);
          if (integration) {
            await this.integrations.markReauthorizationRequired(integration.id, "invalid_credentials", error.message);
          }
          await this.block(row, "reauthorization_required", "Vaultio rejected the connected key while sending follow-ups.", "Reconnect Vaultio, then retry execution.");
          return;
        }
        if (error.status === 403) {
          await this.block(row, "missing_scope", error.message, "Reconnect with a key that grants assessment:invite, then retry execution.");
          return;
        }
        if (error.status === 0 || error.status === 408 || error.status === 429 || error.status >= 500) {
          await this.retryLater(row, error.code, error.message);
          throw error;
        }
        await this.failPermanent(row, error.code, error.message, payload as any);
        return;
      }
      await this.failPermanent(row, "execution_error", error instanceof Error ? error.message : "The follow-up action failed.", payload as any);
    }
  }

  /**
   * Checks which invited candidates have not completed the assessment yet and
   * prepares a single human-approved batch of follow-up reminders.
   */
  async prepareFollowUps(
    organizationId: string,
    userId: string,
    missionId: string,
    input: { dry_run?: boolean; custom_message?: unknown } = {},
  ): Promise<{
    role_title: string;
    mission_id: string;
    statuses: Array<{
      delivery_id: string;
      candidate_id: string;
      candidate_name: string;
      state: "completed" | "in_progress" | "not_started" | "unknown";
      eligible: boolean;
      reason: string | null;
      follow_up_count: number;
      last_follow_up_at: string | null;
    }>;
    approval: ApprovalView | null;
    reason: "no_invitations" | "all_completed" | "none_eligible" | "approval_ready" | "already_pending" | null;
  }> {
    const mission = await this.db.get<{ id: string; role_title: string | null; external_role_id: string | null }>(
      `SELECT id, role_title, external_role_id FROM missions WHERE id = ? AND organization_id = ?`,
      missionId,
      organizationId,
    );
    if (!mission) throw new ApprovalError("not_found", "Mission not found.", 404);
    const roleTitle = mission.role_title ?? "the role";
    const deliveries = await this.db.all<any>(
      `SELECT * FROM invitation_deliveries WHERE organization_id = ? AND mission_id = ? ORDER BY sent_at, created_at`,
      organizationId,
      missionId,
    );
    if (!deliveries.length) {
      return { role_title: roleTitle, mission_id: missionId, statuses: [], approval: null, reason: "no_invitations" };
    }

    const { client, scopes } = await this.integrations.clientFor(organizationId);
    const executor = new ToolExecutor(this.db, { organizationId, missionId, userId, scopes, client });
    const cooldownMs = this.config.invitations.followUpCooldownHours * 60 * 60 * 1000;
    const maxFollowUps = this.config.invitations.followUpMaxPerCandidate;
    const statuses: Array<{
      delivery_id: string;
      candidate_id: string;
      candidate_name: string;
      state: "completed" | "in_progress" | "not_started" | "unknown";
      eligible: boolean;
      reason: string | null;
      follow_up_count: number;
      last_follow_up_at: string | null;
    }> = [];

    for (const delivery of deliveries) {
      let state: "completed" | "in_progress" | "not_started" | "unknown" = "unknown";
      try {
        const evidence = await executor.run<any>(
          "vaultio.get_evidence",
          { candidate_id: delivery.candidate_id, role_id: delivery.role_id },
          {
            idempotencyKey: `followup-check:${missionId}:${delivery.candidate_id}:${newId()}`,
            input: { candidate_id: delivery.candidate_id, role_id: delivery.role_id },
          },
        );
        const attempts = Array.isArray(evidence?.assessment_attempts)
          ? evidence.assessment_attempts.filter((attempt: any) => !attempt.role_id || attempt.role_id === delivery.role_id)
          : [];
        const taken = attempts.some((attempt: any) => Boolean(attempt.completed_at) || attempt.status === "completed");
        if (taken) state = "completed";
        else if (attempts.length) state = "in_progress";
        else state = "not_started";
      } catch {
        state = "unknown";
      }

      let reason: string | null = null;
      if (delivery.delivery_status !== "sent") reason = "invitation_not_sent";
      else if (state === "completed") reason = "completed";
      else if (state === "unknown") reason = "status_unavailable";
      else if (Number(delivery.follow_up_count ?? 0) >= maxFollowUps) reason = "follow_up_limit_reached";
      else if (delivery.last_follow_up_at && Date.now() - Date.parse(delivery.last_follow_up_at) < cooldownMs) reason = "followed_up_recently";

      statuses.push({
        delivery_id: delivery.id,
        candidate_id: delivery.candidate_id,
        candidate_name: delivery.candidate_name ?? "Candidate",
        state,
        eligible: reason === null,
        reason,
        follow_up_count: Number(delivery.follow_up_count ?? 0),
        last_follow_up_at: delivery.last_follow_up_at ?? null,
      });
    }

    const eligible = statuses.filter((item) => item.eligible);
    if (!eligible.length) {
      const allCompleted = statuses.length > 0 && statuses.every((item) => item.state === "completed");
      return { role_title: roleTitle, mission_id: missionId, statuses, approval: null, reason: allCompleted ? "all_completed" : "none_eligible" };
    }
    if (input.dry_run) {
      return { role_title: roleTitle, mission_id: missionId, statuses, approval: null, reason: "approval_ready" };
    }

    const existing = await this.db.get<ApprovalRow>(
      `SELECT * FROM approvals WHERE organization_id = ? AND mission_id = ? AND action_type = 'assessment_follow_up' AND status IN ('pending','approved') ORDER BY created_at DESC LIMIT 1`,
      organizationId,
      missionId,
    );
    if (existing) {
      return { role_title: roleTitle, mission_id: missionId, statuses, approval: this.approvalView(existing), reason: "already_pending" };
    }

    const customMessage = input.custom_message === undefined || input.custom_message === null ? null : String(input.custom_message).trim();
    if (customMessage !== null && customMessage.length > 2000) {
      throw new ApprovalError("validation_error", "custom_message must be at most 2000 characters.");
    }
    const firstDelivery = deliveries.find((delivery) => delivery.id === eligible[0].delivery_id) ?? deliveries[0];
    const deliveryById = new Map(deliveries.map((delivery) => [delivery.id, delivery]));
    const payload = {
      kind: "assessment_follow_up",
      role_id: firstDelivery.role_id,
      role_title: roleTitle,
      invitation_id: firstDelivery.invitation_id,
      candidates: eligible.map((item) => ({
        candidate_id: item.candidate_id,
        candidate_name: item.candidate_name,
        delivery_id: item.delivery_id,
        // Each candidate gets their own invitation link; never reuse the first one.
        invitation_id: deliveryById.get(item.delivery_id)?.invitation_id ?? null,
        role_id: deliveryById.get(item.delivery_id)?.role_id ?? firstDelivery.role_id,
      })),
      custom_message: customMessage,
      consent_note: "These candidates were invited after recorded candidate consent and have not completed the assessment yet.",
    };
    const id = newId();
    const timestamp = nowIso();
    await this.db.transaction(async () => {
      await this.db.run(
        `INSERT INTO approvals (id, organization_id, mission_id, requested_from, action_type, action_payload, status, execution_status, idempotency_key, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'assessment_follow_up', ?, 'pending', 'not_started', ?, ?, ?)`,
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
        kind: "assessment_follow_up",
        role_id: payload.role_id,
        candidate_ids: payload.candidates.map((item) => item.candidate_id),
      });
    });
    return { role_title: roleTitle, mission_id: missionId, statuses, approval: (await this.get(organizationId, id))!, reason: "approval_ready" };
  }

  async failRetryExhausted(approvalId: string, error: unknown): Promise<void> {
    const row = await this.db.get<ApprovalRow>(`SELECT * FROM approvals WHERE id = ?`, approvalId);
    if (!row || row.status !== "approved" || ["succeeded", "blocked", "failed"].includes(row.execution_status)) return;
    const message = error instanceof Error ? error.message : "Vaultio did not respond.";
    const timestamp = nowIso();
    const followUp = row.action_type === "assessment_follow_up";
    const role = isRoleActionType(row.action_type);
    const detail = role
      ? `Vaultio did not confirm the role change after several attempts. The outcome is unverified - check Vaultio before trying again. ${message}`
      : followUp
        ? `Vaultio did not confirm the follow-up emails after several attempts. Some candidates may not have been reminded - retry to finish. ${message}`
        : `Vaultio did not confirm the invitation after several attempts. The outcome is unverified - do not assume a link exists. ${message}`;
    await this.db.run(
      `UPDATE approvals SET execution_status = 'failed', last_error = ?, updated_at = ? WHERE id = ?`,
      JSON.stringify({ code: "retry_exhausted", message: detail }),
      timestamp,
      approvalId,
    );
    const payload = parseJson<Record<string, unknown>>(row.action_payload, {});
    await this.ledger(row.organization_id, row.mission_id, "system", null, role ? "role.execution_failed" : "invitation.execution_failed", "approval", approvalId, "failed", {
      code: "retry_exhausted",
      candidate_id: payload.candidate_id ?? null,
      ...(role ? { kind: payload.kind ?? row.action_type, role_id: payload.role_id ?? null, role_title: payload.role_title ?? null } : {}),
    });
  }

  private async retryLater(row: ApprovalRow, code: string, message: string): Promise<void> {
    const role = isRoleActionType(row.action_type);
    await this.db.run(
      `UPDATE approvals SET execution_status = 'retrying', last_error = ?, updated_at = ? WHERE id = ?`,
      JSON.stringify({ code, message }),
      nowIso(),
      row.id,
    );
    await this.ledger(row.organization_id, row.mission_id, "system", null, role ? "role.execution_retrying" : "invitation.execution_retrying", "approval", row.id, "retrying", {
      code,
    });
  }

  private async block(row: ApprovalRow, code: string, message: string, recovery: string): Promise<void> {
    const role = isRoleActionType(row.action_type);
    await this.db.run(
      `UPDATE approvals SET execution_status = 'blocked', last_error = ?, updated_at = ? WHERE id = ?`,
      JSON.stringify({ code, message, recovery }),
      nowIso(),
      row.id,
    );
    await this.ledger(row.organization_id, row.mission_id, "system", null, role ? "role.execution_blocked" : "invitation.execution_blocked", "approval", row.id, "blocked", {
      code,
    });
  }

  private async failPermanent(row: ApprovalRow, code: string, message: string, payload: Record<string, unknown>): Promise<void> {
    const role = isRoleActionType(row.action_type);
    await this.db.run(
      `UPDATE approvals SET execution_status = 'failed', last_error = ?, updated_at = ? WHERE id = ?`,
      JSON.stringify({ code, message, recovery: `Vaultio reported: ${message}` }),
      nowIso(),
      row.id,
    );
    await this.ledger(row.organization_id, row.mission_id, "system", null, role ? "role.execution_failed" : "invitation.execution_failed", "approval", row.id, "failed", {
      code,
      candidate_id: payload.candidate_id ?? null,
      ...(role ? { kind: payload.kind ?? row.action_type, role_id: payload.role_id ?? null, role_title: payload.role_title ?? null } : {}),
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
