import type { ActivityEvent } from "../shared/domain";
import { newId, nowIso } from "./crypto";
import type { XeeraDb } from "./db";
import { parseJson } from "./db";

interface ActivityRow {
  id: string;
  organization_id: string;
  user_id: string | null;
  kind: string;
  title: string;
  detail: string | null;
  status: "ok" | "info" | "warning" | "error";
  refs: string;
  created_at: string;
}

export interface ActivityInput {
  organizationId: string;
  userId?: string | null;
  kind: string;
  title: string;
  detail?: string | null;
  status?: "ok" | "info" | "warning" | "error";
  refs?: Record<string, unknown>;
}

function toEvent(row: ActivityRow): ActivityEvent {
  return {
    id: row.id,
    organization_id: row.organization_id,
    user_id: row.user_id,
    kind: row.kind,
    title: row.title,
    detail: row.detail,
    status: row.status,
    refs: parseJson<Record<string, unknown>>(row.refs, {}),
    created_at: row.created_at,
  };
}

/**
 * Append-only "Xeera's computer" activity feed. It records what Xeera actually
 * did (or tried) in human terms. Never write credentials or full provider
 * payloads here.
 */
export class ActivityLog {
  constructor(private readonly db: XeeraDb) {}

  async record(input: ActivityInput): Promise<ActivityEvent> {
    const id = newId();
    const createdAt = nowIso();
    const status = input.status ?? "info";
    await this.db.run(
      `INSERT INTO activity_events (id, organization_id, user_id, kind, title, detail, status, refs, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.organizationId,
      input.userId ?? null,
      input.kind,
      input.title.slice(0, 200),
      input.detail ? input.detail.slice(0, 2000) : null,
      status,
      JSON.stringify(input.refs ?? {}),
      createdAt,
    );
    return {
      id,
      organization_id: input.organizationId,
      user_id: input.userId ?? null,
      kind: input.kind,
      title: input.title.slice(0, 200),
      detail: input.detail ? input.detail.slice(0, 2000) : null,
      status,
      refs: input.refs ?? {},
      created_at: createdAt,
    };
  }

  async list(organizationId: string, limit = 50): Promise<ActivityEvent[]> {
    const bounded = Math.min(200, Math.max(1, Math.floor(limit)));
    const rows = await this.db.all<ActivityRow>(
      `SELECT * FROM activity_events WHERE organization_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?`,
      organizationId,
      bounded,
    );
    return rows.map(toEvent);
  }

  async count(organizationId: string): Promise<number> {
    const row = await this.db.get<{ count: number }>(`SELECT COUNT(*) AS count FROM activity_events WHERE organization_id = ?`, organizationId);
    return row?.count ?? 0;
  }
}
