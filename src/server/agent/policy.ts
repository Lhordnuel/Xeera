import { z } from "zod";
import type { AnyScope } from "../../shared/domain";
import { hashJson } from "../crypto";
import type { VaultioClient } from "../vaultio/client";

/**
 * Deterministic policy layer. Every tool call in the server goes through
 * `validateToolCall`; the model (when enabled) never sees this authority and
 * cannot widen it. Rules are intentionally boring and testable.
 */

export type ToolRisk = "read" | "write";

export interface ApprovalContext {
  approvalId: string;
  consentConfirmed: boolean;
  consentBasis: string;
  candidateId: string;
  roleId: string;
  /** Follow-up reminders reuse the consent recorded with the original invitation. */
  kind?: "assessment_invitation" | "assessment_follow_up" | "role_post" | "role_update";
  /** Role writes are bound to the exact approved mutation by its hash. */
  payloadHash?: string;
}

export interface PolicyContext {
  organizationId: string;
  scopes: AnyScope[];
  approval?: ApprovalContext | null;
}

export type PolicyDecision =
  | { decision: "allow"; code: "allowed"; reason: string }
  | { decision: "deny"; code: string; reason: string }
  | { decision: "requires_approval"; code: "approval_required"; reason: string };

export class PolicyError extends Error {
  code: string;
  decision: PolicyDecision["decision"];
  constructor(decision: PolicyDecision) {
    super(decision.reason);
    this.name = "PolicyError";
    this.code = decision.code;
    this.decision = decision.decision;
  }
}

export interface ToolPolicyShape {
  name: string;
  scopes: AnyScope[];
  risk: ToolRisk;
  inputSchema: z.ZodTypeAny;
}

/**
 * Actions Xeera must never perform automatically, even if a future caller
 * registers them by accident. Automatic rejection is explicitly out of scope.
 */
const PROHIBITED_TOOL_NAMES = new Set([
  "vaultio.reject_candidate",
  "vaultio.reject_applicant",
  "vaultio.hire_candidate",
  "vaultio.offer_candidate",
  "vaultio.delete_candidate",
  "vaultio.message_candidate",
  "vaultio.send_email",
  "candidate.reject",
  "candidate.hire",
]);

export function isProhibitedTool(name: string): boolean {
  return PROHIBITED_TOOL_NAMES.has(name);
}

export function validateToolCall(
  tool: ToolPolicyShape | undefined,
  input: unknown,
  context: PolicyContext,
): PolicyDecision {
  if (!tool) {
    return { decision: "deny", code: "unknown_tool", reason: "That action is not available to Xeera." };
  }
  if (isProhibitedTool(tool.name)) {
    return {
      decision: "deny",
      code: "prohibited_action",
      reason: "Xeera does not reject, hire, or contact candidates. A human recruiter decides.",
    };
  }

  const parsed = tool.inputSchema.safeParse(input);
  if (!parsed.success) {
    return {
      decision: "deny",
      code: "invalid_input",
      reason: `The tool input was invalid: ${parsed.error.issues.map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`).join("; ")}`,
    };
  }

  const missing = tool.scopes.filter((scope) => !context.scopes.includes(scope));
  if (missing.length) {
    return {
      decision: "deny",
      code: "missing_scope",
      reason: `The connected Vaultio key does not grant: ${missing.join(", ")}.`,
    };
  }

  if (tool.risk === "write") {
    if (!context.approval) {
      return {
        decision: "requires_approval",
        code: "approval_required",
        reason: "This action changes data outside Xeera and needs explicit human approval first.",
      };
    }
    const approval = context.approval;
    const kind = approval.kind ?? "assessment_invitation";
    const roleKind = kind === "role_post" || kind === "role_update";
    const isRoleTool = tool.name === "vaultio.create_role" || tool.name === "vaultio.update_role";
    const payload = parsed.data as Record<string, unknown>;
    if (isRoleTool || roleKind) {
      // Role writes do not involve candidate consent. They are allowed only when
      // the approval is for the matching role action and the normalised payload
      // is byte-for-byte the mutation a human approved.
      const expectedKind = tool.name === "vaultio.create_role"
        ? "role_post"
        : tool.name === "vaultio.update_role"
          ? "role_update"
          : null;
      if (!expectedKind || expectedKind !== kind || !approval.payloadHash) {
        return {
          decision: "deny",
          code: "approval_mismatch",
          reason: "The approval does not match this role action.",
        };
      }
      if (hashJson(payload) !== approval.payloadHash) {
        return {
          decision: "deny",
          code: "approval_mismatch",
          reason: "The role change does not match the exact payload that was approved.",
        };
      }
    } else {
      const followUp = kind === "assessment_follow_up";
      if (!followUp && (!approval.consentConfirmed || !approval.consentBasis.trim())) {
        return {
          decision: "deny",
          code: "consent_required",
          reason: "Candidate consent must be confirmed before an assessment invitation is created or emailed.",
        };
      }
      if (payload.candidate_id !== approval.candidateId || payload.role_id !== approval.roleId) {
        return {
          decision: "deny",
          code: "approval_mismatch",
          reason: "The approval does not match the candidate and role in this action.",
        };
      }
    }
  }

  const allowedKind = context.approval?.kind;
  return {
    decision: "allow",
    code: "allowed",
    reason: tool.risk === "write"
      ? allowedKind === "role_post" || allowedKind === "role_update"
        ? "Approved by a human; the role change matches the approved payload."
        : allowedKind === "assessment_follow_up"
          ? "Approved by a human; the original invitation recorded candidate consent."
          : "Approved by a human with recorded candidate consent."
      : "Allowed by the connection's read scope.",
  };
}

/** Stable, non-secret key for idempotent side effects. */
export function approvalIdempotencyKey(approvalId: string): string {
  return `xeera-approval-${approvalId}`;
}

export interface ToolContext {
  organizationId: string;
  userId: string | null;
  missionId: string | null;
  client: VaultioClient;
  approvalIdempotencyKey?: string;
}
