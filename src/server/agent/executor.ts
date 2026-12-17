import type { AnyScope } from "../../shared/domain";
import { hashJson, newId, nowIso } from "../crypto";
import type { XeeraDb } from "../db";
import { parseJson } from "../db";
import { getTool, type ToolName } from "./registry";
import {
  PolicyError,
  validateToolCall,
  type ApprovalContext,
  type PolicyDecision,
} from "./policy";
import type { VaultioClient } from "../vaultio/client";

export interface ToolAuditContext {
  organizationId: string;
  missionId: string | null;
  userId: string | null;
  scopes: AnyScope[];
  approval?: ApprovalContext | null;
  client: VaultioClient;
}

export interface RunOptions {
  /** Stable per logical operation. Retries reuse it. */
  idempotencyKey: string;
  /** Human-readable input for the audit trail. Must not contain credentials. */
  input?: unknown;
}

interface ToolExecutionRow {
  id: string;
  input_hash: string;
  status: string;
  attempt_count: number;
}

function summarizeResult(result: unknown): Record<string, unknown> {
  if (Array.isArray(result)) {
    return {
      kind: "array",
      count: result.length,
      ids: result.slice(0, 10).map((item) => (item && typeof item === "object" && "id" in item ? String((item as any).id) : null)),
    };
  }
  if (result && typeof result === "object") {
    const record = result as Record<string, unknown>;
    const data = record.data;
    if (Array.isArray(data)) {
      return {
        kind: "page",
        count: data.length,
        has_more: (record.pagination as any)?.has_more ?? null,
        ids: data.slice(0, 10).map((item) => (item && typeof item === "object" && "id" in item ? String((item as any).id) : null)),
      };
    }
    if (Array.isArray(record.items)) {
      return {
        kind: "object",
        keys: Object.keys(record).slice(0, 12),
        item_count: record.items.length,
        ids: record.items.slice(0, 10).map((item) => (item && typeof item === "object" && "id" in item ? String((item as any).id) : null)),
      };
    }
    return { kind: "object", keys: Object.keys(record).slice(0, 12) };
  }
  return { kind: typeof result };
}

/**
 * Executes registry tools with deterministic policy validation, durable
 * tool_execution rows, and append-only ledger entries. A model can suggest a
 * tool, but only this class can run one.
 */
export class ToolExecutor {
  constructor(private readonly db: XeeraDb, private readonly context: ToolAuditContext) {}

  async run<T = unknown>(name: ToolName | string, input: unknown, options: RunOptions): Promise<T> {
    const tool = getTool(name);
    const decision: PolicyDecision = validateToolCall(tool, input, {
      organizationId: this.context.organizationId,
      scopes: this.context.scopes,
      approval: this.context.approval ?? null,
    });

    const existing = await this.db.get<ToolExecutionRow>(
      `SELECT id, input_hash, status, attempt_count FROM tool_executions WHERE idempotency_key = ?`,
      options.idempotencyKey,
    );
    const inputHash = hashJson(input ?? {});
    if (existing && existing.input_hash !== inputHash) {
      throw new PolicyError({
        decision: "deny",
        code: "idempotency_conflict",
        reason: "This operation was already attempted with different input.",
      });
    }

    if (decision.decision !== "allow") {
      const id = existing?.id ?? newId();
      const timestamp = nowIso();
      await this.db.transaction(async () => {
        if (existing) {
          await this.db.run(
            `UPDATE tool_executions SET status = 'blocked', error = ?, attempt_count = attempt_count + 1, finished_at = ?, updated_at = ? WHERE id = ?`,
            JSON.stringify({ code: decision.code, message: decision.reason }),
            timestamp,
            timestamp,
            id,
          );
        } else {
          await this.db.run(
            `INSERT INTO tool_executions (id, organization_id, mission_id, tool_name, idempotency_key, input_hash, input, status, error, attempt_count, actor_type, actor_id, started_at, finished_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'blocked', ?, 1, 'agent', ?, ?, ?, ?)`,
            id,
            this.context.organizationId,
            this.context.missionId,
            name,
            options.idempotencyKey,
            inputHash,
            JSON.stringify(options.input ?? input ?? {}),
            JSON.stringify({ code: decision.code, message: decision.reason }),
            this.context.userId,
            timestamp,
            timestamp,
            timestamp,
          );
        }
        await this.ledger("tool_call_blocked", name, "denied", decision.reason, { code: decision.code });
      });
      throw new PolicyError(decision);
    }

    const id = existing?.id ?? newId();
    const startedAt = nowIso();
    await this.db.transaction(async () => {
      if (existing) {
        await this.db.run(
          `UPDATE tool_executions SET status = 'started', attempt_count = attempt_count + 1, error = NULL, started_at = ?, finished_at = NULL, updated_at = ? WHERE id = ?`,
          startedAt,
          startedAt,
          id,
        );
      } else {
        await this.db.run(
          `INSERT INTO tool_executions (id, organization_id, mission_id, tool_name, idempotency_key, input_hash, input, status, attempt_count, actor_type, actor_id, started_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'started', 1, 'agent', ?, ?, ?)`,
          id,
          this.context.organizationId,
          this.context.missionId,
          name,
          options.idempotencyKey,
          inputHash,
          JSON.stringify(options.input ?? input ?? {}),
          this.context.userId,
          startedAt,
          startedAt,
        );
      }
      await this.ledger("tool_call", name, "started", decision.reason, { idempotency_key: options.idempotencyKey });
    });

    try {
      const result = await tool!.execute(input, {
        organizationId: this.context.organizationId,
        userId: this.context.userId,
        missionId: this.context.missionId,
        client: this.context.client,
        approvalIdempotencyKey: this.context.approval
          ? `xeera-approval-${this.context.approval.approvalId}`
          : undefined,
      });
      const finishedAt = nowIso();
      await this.db.transaction(async () => {
        await this.db.run(
          `UPDATE tool_executions SET status = 'succeeded', result = ?, error = NULL, finished_at = ?, updated_at = ? WHERE id = ?`,
          JSON.stringify(summarizeResult(result)),
          finishedAt,
          finishedAt,
          id,
        );
        await this.ledger("tool_result", name, "succeeded", null, summarizeResult(result));
      });
      return result as T;
    } catch (error) {
      const finishedAt = nowIso();
      const code = (error as any)?.code ?? "tool_error";
      const message = error instanceof Error ? error.message : "Tool call failed";
      await this.db.transaction(async () => {
        await this.db.run(
          `UPDATE tool_executions SET status = 'failed', error = ?, finished_at = ?, updated_at = ? WHERE id = ?`,
          JSON.stringify({ code, message }),
          finishedAt,
          finishedAt,
          id,
        );
        await this.ledger("tool_result", name, "failed", message, { code });
      });
      throw error;
    }
  }

  private async ledger(action: string, targetId: string, status: string, explanation: string | null, evidence: Record<string, unknown>): Promise<void> {
    await this.db.run(
      `INSERT INTO action_ledger (id, organization_id, mission_id, actor_type, actor_id, action, target_type, target_id, status, explanation, evidence, created_at)
       VALUES (?, ?, ?, 'agent', ?, ?, 'tool', ?, ?, ?, ?, ?)`,
      newId(),
      this.context.organizationId,
      this.context.missionId,
      this.context.userId,
      action,
      targetId,
      status,
      explanation,
      JSON.stringify(evidence),
      nowIso(),
    );
  }
}

/** Read a stored tool result summary for the ledger UI. */
export function toolExecutionView(row: Record<string, any>) {
  return {
    id: row.id,
    mission_id: row.mission_id,
    tool_name: row.tool_name,
    status: row.status,
    attempt_count: row.attempt_count,
    idempotency_key: row.idempotency_key,
    started_at: row.started_at,
    finished_at: row.finished_at,
    error: parseJson(row.error, null),
  };
}
