import { newId, nowIso } from "../crypto";
import type { XeeraDb } from "../db";

export interface OutboxRow {
  id: string;
  organization_id: string;
  aggregate_type: string;
  aggregate_id: string;
  event_type: string;
  payload: string;
  status: "pending" | "processing" | "published" | "failed";
  attempts: number;
  max_attempts: number;
  available_at: string;
  locked_at: string | null;
  last_error: string | null;
  dedupe_key: string | null;
  created_at: string;
  published_at: string | null;
}

export interface EnqueueInput {
  organizationId: string;
  aggregateType: string;
  aggregateId: string;
  eventType: string;
  payload: Record<string, unknown>;
  dedupeKey?: string | null;
  availableAt?: string;
  maxAttempts?: number;
}

export function enqueueEvent(db: XeeraDb, input: EnqueueInput): string {
  const id = newId();
  db.run(
    `INSERT INTO outbox_events (id, organization_id, aggregate_type, aggregate_id, event_type, payload, status, attempts, max_attempts, available_at, dedupe_key, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?, ?)
     ON CONFLICT(dedupe_key) DO NOTHING`,
    id,
    input.organizationId,
    input.aggregateType,
    input.aggregateId,
    input.eventType,
    JSON.stringify(input.payload),
    input.maxAttempts ?? 5,
    input.availableAt ?? nowIso(),
    input.dedupeKey ?? null,
    nowIso(),
  );
  if (input.dedupeKey) {
    const existing = db.get<{ id: string }>(`SELECT id FROM outbox_events WHERE dedupe_key = ?`, input.dedupeKey);
    if (existing) return existing.id;
  }
  return id;
}

/**
 * Claim a small batch of due events. Incrementing attempts at claim time makes
 * crashes visible: a stuck `processing` row is returned to the queue with the
 * attempt already counted.
 */
export function claimEvents(db: XeeraDb, limit = 5): OutboxRow[] {
  return db.transaction(() => {
    const rows = db.all<OutboxRow>(
      `SELECT * FROM outbox_events WHERE status = 'pending' AND available_at <= ? ORDER BY created_at ASC LIMIT ?`,
      nowIso(),
      limit,
    );
    const claimed: OutboxRow[] = [];
    for (const row of rows) {
      const result = db.run(
        `UPDATE outbox_events SET status = 'processing', locked_at = ?, attempts = attempts + 1 WHERE id = ? AND status = 'pending'`,
        nowIso(),
        row.id,
      );
      if (result.changes === 1) claimed.push({ ...row, status: "processing", attempts: row.attempts + 1 });
    }
    return claimed;
  });
}

export function markPublished(db: XeeraDb, id: string): void {
  db.run(
    `UPDATE outbox_events SET status = 'published', published_at = ?, locked_at = NULL, last_error = NULL WHERE id = ?`,
    nowIso(),
    id,
  );
}

export function markFailed(db: XeeraDb, id: string, error: string): void {
  db.run(
    `UPDATE outbox_events SET status = 'failed', locked_at = NULL, last_error = ? WHERE id = ?`,
    error.slice(0, 2000),
    id,
  );
}

export function scheduleRetry(db: XeeraDb, id: string, delayMs: number, error: string): void {
  db.run(
    `UPDATE outbox_events SET status = 'pending', locked_at = NULL, available_at = ?, last_error = ? WHERE id = ?`,
    new Date(Date.now() + Math.max(0, delayMs)).toISOString(),
    error.slice(0, 2000),
    id,
  );
}

/** Return events orphaned by a crash to the queue without double-charging. */
export function recoverStuckEvents(db: XeeraDb, staleAfterMs = 60_000): number {
  const cutoff = new Date(Date.now() - staleAfterMs).toISOString();
  return db.run(
    `UPDATE outbox_events SET status = 'pending', locked_at = NULL, available_at = ?,
       attempts = MAX(attempts - 1, 0) WHERE status = 'processing' AND locked_at IS NOT NULL AND locked_at < ?`,
    nowIso(),
    cutoff,
  ).changes;
}
