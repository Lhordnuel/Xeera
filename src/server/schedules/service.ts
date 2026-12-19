import type { ScheduleCadence, ScheduleKind, ScheduleView } from "../../shared/domain";
import type { ActivityLog } from "../activity";
import { newId, nowIso } from "../crypto";
import type { XeeraDb } from "../db";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UUID_LOOSE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TIME_RE = /^([01][0-9]|2[0-3]):([0-5][0-9])$/;
const KINDS: ScheduleKind[] = ["job_scan", "evidence_check", "reminder", "morning_brief"];
const CADENCES: ScheduleCadence[] = ["daily", "weekly", "monthly", "once"];
const MORNING_BRIEF_TITLE = "Morning brief";
const MORNING_BRIEF_PROMPT = "Send my morning brief: today's priorities, matches and next steps.";

export class ScheduleError extends Error {
  code: string;
  status: number;
  details?: unknown;
  constructor(code: string, message: string, status = 400, details?: unknown) {
    super(message);
    this.name = "ScheduleError";
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

interface ScheduleRow {
  id: string;
  organization_id: string;
  user_id: string;
  title: string;
  prompt: string;
  kind: ScheduleKind;
  cadence: ScheduleCadence;
  time_of_day: string;
  day_of_week: number | null;
  day_of_month: number | null;
  timezone_offset_minutes: number;
  next_run_at: string;
  last_run_at: string | null;
  last_status: string | null;
  last_result: string | null;
  status: "active" | "paused";
  created_at: string;
  updated_at: string;
}

export type ScheduleRunner = (input: {
  organizationId: string;
  userId: string;
  prompt: string;
  title: string;
  scheduleId: string;
  kind: ScheduleKind;
}) => Promise<{ conversation_id: string | null; summary: string }>;

function view(row: ScheduleRow): ScheduleView {
  return { ...row };
}

function daysInMonth(year: number, monthIndex: number): number {
  return new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();
}

/**
 * Next occurrence of the schedule's wall-clock time strictly after `now`.
 * timezone_offset_minutes is minutes east of UTC (e.g. +60 for CET, -300 for
 * New York). Computed in UTC arithmetic so it does not depend on server TZ.
 */
export function computeNextRunAt(
  now: Date,
  cadence: ScheduleCadence,
  timeOfDay: string,
  dayOfWeek: number | null,
  dayOfMonth: number | null,
  timezoneOffsetMinutes: number,
): string {
  const match = TIME_RE.exec(timeOfDay);
  const hours = match ? Number(match[1]) : 9;
  const minutes = match ? Number(match[2]) : 0;
  const offsetMs = timezoneOffsetMinutes * 60_000;
  const nowMs = now.getTime();
  const local = new Date(nowMs + offsetMs);
  const y = local.getUTCFullYear();
  const m = local.getUTCMonth();
  const d = local.getUTCDate();

  const toUtc = (year: number, month: number, day: number) =>
    Date.UTC(year, month, day, hours, minutes, 0, 0) - offsetMs;

  if (cadence === "weekly") {
    const targetDow = dayOfWeek ?? local.getUTCDay();
    const currentDow = new Date(Date.UTC(y, m, d)).getUTCDay();
    const diff = (targetDow - currentDow + 7) % 7;
    let candidate = toUtc(y, m, d + diff);
    if (candidate <= nowMs) candidate += 7 * 24 * 60 * 60 * 1000;
    return new Date(candidate).toISOString();
  }

  if (cadence === "monthly") {
    const targetDom = dayOfMonth ?? 1;
    let year = y;
    let month = m;
    let day = Math.min(targetDom, daysInMonth(year, month));
    let candidate = toUtc(year, month, day);
    if (candidate <= nowMs) {
      month += 1;
      if (month > 11) { month = 0; year += 1; }
      day = Math.min(targetDom, daysInMonth(year, month));
      candidate = toUtc(year, month, day);
    }
    return new Date(candidate).toISOString();
  }

  // daily and once: today at the chosen time, or tomorrow if already past.
  let candidate = toUtc(y, m, d);
  if (candidate <= nowMs) candidate += 24 * 60 * 60 * 1000;
  return new Date(candidate).toISOString();
}

function normalizeOffset(value: unknown, fallback = 0): number {
  if (value === undefined || value === null || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < -840 || parsed > 840) {
    throw new ScheduleError("validation_error", "timezone_offset_minutes must be an integer between -840 and 840.", 400);
  }
  return parsed;
}

/**
 * User-defined recurring prompts ("schedules"). A due schedule starts a fresh
 * conversation and runs its prompt through the normal chat orchestration, so
 * the same guardrails (no auto-rejection, approvals for side effects) apply.
 */
export class ScheduleService {
  private runner: ScheduleRunner | null = null;

  constructor(
    private readonly db: XeeraDb,
    private readonly activity: ActivityLog,
  ) {}

  setRunner(runner: ScheduleRunner): void {
    this.runner = runner;
  }

  private async requireRow(organizationId: string, userId: string, scheduleId: string): Promise<ScheduleRow> {
    if (!UUID_LOOSE_RE.test(scheduleId)) throw new ScheduleError("not_found", "Schedule not found.", 404);
    const row = await this.db.get<ScheduleRow>(
      `SELECT * FROM schedules WHERE id = ? AND organization_id = ? AND user_id = ?`,
      scheduleId,
      organizationId,
      userId,
    );
    if (!row) throw new ScheduleError("not_found", "Schedule not found.", 404);
    return row;
  }

  async list(organizationId: string, userId: string): Promise<ScheduleView[]> {
    // The morning brief is auto-on at 08:00 local time; make sure it is visible
    // in Schedules so it can be rescheduled or paused.
    try {
      await this.ensureMorningBrief(organizationId, userId);
    } catch (error) {
      console.warn("[xeera] could not ensure morning brief schedule", error);
    }
    const rows = await this.db.all<ScheduleRow>(`SELECT * FROM schedules WHERE organization_id = ? AND user_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 100`, organizationId, userId);
    return rows.map(view);
  }

  /**
   * Make sure this user has their auto-on morning brief schedule (daily 08:00
   * in their local timezone). When the browser reports a new timezone offset,
   * the existing schedule is moved to match.
   */
  async ensureMorningBrief(organizationId: string, userId: string, timezoneOffsetMinutes?: number): Promise<ScheduleRow> {
    const existing = await this.db.get<ScheduleRow>(
      `SELECT * FROM schedules WHERE organization_id = ? AND user_id = ? AND kind = 'morning_brief' ORDER BY created_at ASC, rowid ASC LIMIT 1`,
      organizationId,
      userId,
    );
    if (existing) {
      if (typeof timezoneOffsetMinutes === "number" && Number.isFinite(timezoneOffsetMinutes)
        && timezoneOffsetMinutes !== existing.timezone_offset_minutes) {
        const offset = normalizeOffset(timezoneOffsetMinutes, existing.timezone_offset_minutes);
        const now = new Date();
        const nextRunAt = existing.status === "active"
          ? computeNextRunAt(now, existing.cadence, existing.time_of_day, existing.day_of_week, existing.day_of_month, offset)
          : existing.next_run_at;
        await this.db.run(
          `UPDATE schedules SET timezone_offset_minutes = ?, next_run_at = ?, updated_at = ? WHERE id = ?`,
          offset,
          nextRunAt,
          now.toISOString(),
          existing.id,
        );
        return (await this.db.get<ScheduleRow>(`SELECT * FROM schedules WHERE id = ?`, existing.id))!;
      }
      return existing;
    }
    const offset = normalizeOffset(timezoneOffsetMinutes, 0);
    const now = new Date();
    const timestamp = now.toISOString();
    const nextRunAt = computeNextRunAt(now, "daily", "08:00", null, null, offset);
    const id = newId();
    await this.db.run(
      `INSERT INTO schedules (id, organization_id, user_id, title, prompt, kind, cadence, time_of_day, day_of_week, day_of_month,
         timezone_offset_minutes, next_run_at, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'morning_brief', 'daily', '08:00', NULL, NULL, ?, ?, 'active', ?, ?)`,
      id,
      organizationId,
      userId,
      MORNING_BRIEF_TITLE,
      MORNING_BRIEF_PROMPT,
      offset,
      nextRunAt,
      timestamp,
      timestamp,
    );
    await this.activity.record({
      organizationId,
      userId,
      kind: "schedule.created",
      title: "Morning brief enabled",
      detail: `Every day at 08:00 local time. Next run ${nextRunAt}. Pause or reschedule it in Schedules.`,
      status: "info",
      refs: { schedule_id: id },
    });
    return (await this.db.get<ScheduleRow>(`SELECT * FROM schedules WHERE id = ?`, id))!;
  }

  /** Create the auto-on morning brief schedule for every user who lacks one. */
  async ensureMorningBriefs(): Promise<void> {
    const rows = await this.db.all<{ organization_id: string; user_id: string; timezone_offset_minutes: number | null }>(
      `SELECT om.organization_id, om.user_id, u.timezone_offset_minutes
       FROM organization_members om JOIN users u ON u.id = om.user_id
       WHERE NOT EXISTS (
         SELECT 1 FROM schedules s
         WHERE s.organization_id = om.organization_id AND s.user_id = om.user_id AND s.kind = 'morning_brief'
       )
       ORDER BY om.organization_id, om.user_id
       LIMIT 200`,
    );
    for (const row of rows) {
      try {
        await this.ensureMorningBrief(row.organization_id, row.user_id, row.timezone_offset_minutes ?? 0);
      } catch (error) {
        console.warn("[xeera] could not create morning brief schedule", error);
      }
    }
  }

  async get(organizationId: string, userId: string, scheduleId: string): Promise<ScheduleView> {
    return view(await this.requireRow(organizationId, userId, scheduleId));
  }

  async create(organizationId: string, userId: string, input: Record<string, unknown>): Promise<ScheduleView> {
    const kind = String(input.kind ?? "job_scan") as ScheduleKind;
    if (!KINDS.includes(kind)) throw new ScheduleError("validation_error", `kind must be one of: ${KINDS.join(", ")}`, 400);
    if (kind === "morning_brief") {
      throw new ScheduleError("validation_error", "The morning brief is created automatically — reschedule or pause it in Schedules instead.", 400);
    }
    const cadence = String(input.cadence ?? "weekly") as ScheduleCadence;
    if (!CADENCES.includes(cadence)) throw new ScheduleError("validation_error", `cadence must be one of: ${CADENCES.join(", ")}`, 400);
    const title = typeof input.title === "string" && input.title.trim() ? input.title.trim().slice(0, 120) : defaultTitle(kind, cadence);
    const prompt = typeof input.prompt === "string" ? input.prompt.trim() : "";
    if (prompt.length < 2 || prompt.length > 1000) {
      throw new ScheduleError("validation_error", "prompt must be between 2 and 1000 characters — it is what Xeera will do when the schedule fires.", 400);
    }
    const timeOfDay = typeof input.time_of_day === "string" && input.time_of_day ? input.time_of_day.trim() : "09:00";
    if (!TIME_RE.test(timeOfDay)) throw new ScheduleError("validation_error", "time_of_day must be HH:MM (24-hour).", 400);
    let dayOfWeek: number | null = null;
    let dayOfMonth: number | null = null;
    if (cadence === "weekly") {
      const dow = Number(input.day_of_week ?? 1);
      if (!Number.isInteger(dow) || dow < 0 || dow > 6) throw new ScheduleError("validation_error", "day_of_week must be 0 (Sunday) to 6 (Saturday).", 400);
      dayOfWeek = dow;
    }
    if (cadence === "monthly") {
      const dom = Number(input.day_of_month ?? 1);
      if (!Number.isInteger(dom) || dom < 1 || dom > 28) throw new ScheduleError("validation_error", "day_of_month must be between 1 and 28.", 400);
      dayOfMonth = dom;
    }
    const offset = normalizeOffset(input.timezone_offset_minutes, 0);
    const now = new Date();
    const timestamp = now.toISOString();
    const nextRunAt = computeNextRunAt(now, cadence, timeOfDay, dayOfWeek, dayOfMonth, offset);
    const id = newId();
    await this.db.run(
      `INSERT INTO schedules (id, organization_id, user_id, title, prompt, kind, cadence, time_of_day, day_of_week, day_of_month,
         timezone_offset_minutes, next_run_at, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
      id,
      organizationId,
      userId,
      title,
      prompt,
      kind,
      cadence,
      timeOfDay,
      dayOfWeek,
      dayOfMonth,
      offset,
      nextRunAt,
      timestamp,
      timestamp,
    );
    await this.activity.record({
      organizationId,
      userId,
      kind: "schedule.created",
      title: `Schedule created — ${title}`,
      detail: `${describeCadence(cadence, timeOfDay, dayOfWeek, dayOfMonth)}. Next run ${nextRunAt}.`,
      status: "info",
      refs: { schedule_id: id },
    });
    return this.get(organizationId, userId, id);
  }

  async update(organizationId: string, userId: string, scheduleId: string, input: Record<string, unknown>): Promise<ScheduleView> {
    const row = await this.requireRow(organizationId, userId, scheduleId);
    const cadence = input.cadence !== undefined ? String(input.cadence) as ScheduleCadence : row.cadence;
    if (!CADENCES.includes(cadence)) throw new ScheduleError("validation_error", `cadence must be one of: ${CADENCES.join(", ")}`, 400);
    const title = input.title !== undefined ? String(input.title).trim().slice(0, 120) : row.title;
    if (!title) throw new ScheduleError("validation_error", "title is required.", 400);
    const prompt = input.prompt !== undefined ? String(input.prompt).trim() : row.prompt;
    if (prompt.length < 2 || prompt.length > 1000) throw new ScheduleError("validation_error", "prompt must be between 2 and 1000 characters.", 400);
    const timeOfDay = input.time_of_day !== undefined ? String(input.time_of_day).trim() : row.time_of_day;
    if (!TIME_RE.test(timeOfDay)) throw new ScheduleError("validation_error", "time_of_day must be HH:MM (24-hour).", 400);
    let dayOfWeek: number | null = cadence === "weekly" ? (input.day_of_week !== undefined ? Number(input.day_of_week) : row.day_of_week ?? 1) : null;
    if (cadence === "weekly" && (!Number.isInteger(dayOfWeek) || dayOfWeek! < 0 || dayOfWeek! > 6)) {
      throw new ScheduleError("validation_error", "day_of_week must be 0 (Sunday) to 6 (Saturday).", 400);
    }
    let dayOfMonth: number | null = cadence === "monthly" ? (input.day_of_month !== undefined ? Number(input.day_of_month) : row.day_of_month ?? 1) : null;
    if (cadence === "monthly" && (!Number.isInteger(dayOfMonth) || dayOfMonth! < 1 || dayOfMonth! > 28)) {
      throw new ScheduleError("validation_error", "day_of_month must be between 1 and 28.", 400);
    }
    const offset = normalizeOffset(input.timezone_offset_minutes, row.timezone_offset_minutes);
    let status = row.status;
    if (input.status !== undefined) {
      if (input.status !== "active" && input.status !== "paused") throw new ScheduleError("validation_error", "status must be active or paused.", 400);
      status = input.status;
    }
    const now = new Date();
    const timestamp = now.toISOString();
    const scheduleChanged = cadence !== row.cadence || timeOfDay !== row.time_of_day || dayOfWeek !== row.day_of_week
      || dayOfMonth !== row.day_of_month || offset !== row.timezone_offset_minutes;
    const nextRunAt = status === "active"
      ? (scheduleChanged || row.status !== "active" ? computeNextRunAt(now, cadence, timeOfDay, dayOfWeek, dayOfMonth, offset) : row.next_run_at)
      : row.next_run_at;
    await this.db.run(
      `UPDATE schedules SET title = ?, prompt = ?, cadence = ?, time_of_day = ?, day_of_week = ?, day_of_month = ?,
         timezone_offset_minutes = ?, next_run_at = ?, status = ?, updated_at = ? WHERE id = ? AND organization_id = ?`,
      title,
      prompt,
      cadence,
      timeOfDay,
      dayOfWeek,
      dayOfMonth,
      offset,
      nextRunAt,
      status,
      timestamp,
      row.id,
      organizationId,
    );
    await this.activity.record({
      organizationId,
      userId,
      kind: "schedule.updated",
      title: `Schedule updated — ${title}`,
      detail: `${status === "paused" ? "Paused" : `Next run ${nextRunAt}`}.`,
      status: "info",
      refs: { schedule_id: row.id },
    });
    return this.get(organizationId, userId, row.id);
  }

  async delete(organizationId: string, userId: string, scheduleId: string): Promise<{ deleted: true; id: string }> {
    const row = await this.requireRow(organizationId, userId, scheduleId);
    if (row.kind === "morning_brief") {
      throw new ScheduleError("morning_brief_protected", "The morning brief can be paused or rescheduled, not deleted.", 409);
    }
    await this.db.run(`DELETE FROM schedules WHERE id = ? AND organization_id = ?`, row.id, organizationId);
    await this.activity.record({
      organizationId,
      userId,
      kind: "schedule.deleted",
      title: `Schedule deleted — ${row.title}`,
      status: "info",
      refs: { schedule_id: row.id },
    });
    return { deleted: true, id: row.id };
  }

  /** Run every active schedule whose next_run_at is due. */
  async runDue(now: Date = new Date(), limit = 10): Promise<{ processed: number; results: Array<{ schedule_id: string; status: string }> }> {
    // Auto-on morning briefs: every user gets a daily 08:00 local schedule.
    await this.ensureMorningBriefs();
    const rows = await this.db.all<ScheduleRow>(
      `SELECT * FROM schedules WHERE status = 'active' AND next_run_at <= ? ORDER BY next_run_at ASC LIMIT ?`,
      now.toISOString(),
      limit,
    );
    const results: Array<{ schedule_id: string; status: string }> = [];
    for (const row of rows) {
      const status = await this.runRow(row, now);
      results.push({ schedule_id: row.id, status });
    }
    return { processed: rows.length, results };
  }

  /** Manual "Run now" for one schedule (also works while paused). */
  async runNow(organizationId: string, userId: string, scheduleId: string, now: Date = new Date()): Promise<ScheduleView> {
    const row = await this.requireRow(organizationId, userId, scheduleId);
    await this.runRow(row, now);
    return this.get(organizationId, userId, scheduleId);
  }

  private async runRow(row: ScheduleRow, now: Date): Promise<string> {
    if (!this.runner) throw new ScheduleError("runner_unavailable", "Schedules cannot run in this process.", 503);
    const startedAt = now.toISOString();
    let status: "ok" | "failed" = "ok";
    let resultText: string;
    let conversationId: string | null = null;
    try {
      const result = await this.runner({
        organizationId: row.organization_id,
        userId: row.user_id,
        prompt: row.prompt,
        title: row.title,
        scheduleId: row.id,
        kind: row.kind,
      });
      conversationId = result.conversation_id;
      resultText = result.summary || "Completed.";
    } catch (error) {
      status = "failed";
      resultText = error instanceof Error ? error.message : "Schedule run failed.";
    }
    const nextStatus = row.cadence === "once" ? "paused" : row.status;
    const nextRunAt = row.cadence === "once"
      ? row.next_run_at
      : computeNextRunAt(now, row.cadence, row.time_of_day, row.day_of_week, row.day_of_month, row.timezone_offset_minutes);
    await this.db.run(
      `UPDATE schedules SET last_run_at = ?, last_status = ?, last_result = ?, next_run_at = ?, status = ?, updated_at = ? WHERE id = ?`,
      startedAt,
      status,
      resultText.slice(0, 1000),
      nextRunAt,
      nextStatus,
      nowIso(),
      row.id,
    );
    await this.activity.record({
      organizationId: row.organization_id,
      userId: row.user_id,
      kind: status === "ok" ? "schedule.ran" : "schedule.failed",
      title: status === "ok" ? `Schedule ran — ${row.title}` : `Schedule failed — ${row.title}`,
      detail: resultText.slice(0, 400),
      status: status === "ok" ? "ok" : "error",
      refs: { schedule_id: row.id, conversation_id: conversationId },
    });
    return status;
  }
}

function defaultTitle(kind: ScheduleKind, cadence: ScheduleCadence): string {
  const base = kind === "job_scan" ? "Job scan" : kind === "evidence_check" ? "Evidence check" : kind === "morning_brief" ? "Morning brief" : "Reminder";
  return `${base} (${cadence})`;
}

export function describeCadence(cadence: ScheduleCadence, timeOfDay: string, dayOfWeek: number | null, dayOfMonth: number | null): string {
  if (cadence === "daily") return `Every day at ${timeOfDay}`;
  if (cadence === "weekly") {
    const days = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
    return `Every ${days[dayOfWeek ?? 1]} at ${timeOfDay}`;
  }
  if (cadence === "monthly") return `Monthly on day ${dayOfMonth ?? 1} at ${timeOfDay}`;
  return `Once at ${timeOfDay}`;
}

export type { ScheduleRow };
