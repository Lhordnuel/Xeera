import type { XeeraConfig } from "../config";
import type { XeeraDb } from "../db";
import { parseJson } from "../db";
import type { ApprovalService } from "../approvals/service";
import type { MissionService } from "../missions/service";
import type { ScheduleService } from "../schedules/service";
import {
  claimEvents,
  markFailed,
  markPublished,
  recoverStuckEvents,
  scheduleRetry,
  type OutboxRow,
} from "./outbox";

class UnknownEventError extends Error {
  code = "unknown_event";
}

/**
 * In-process durable worker. It claims outbox rows atomically, dispatches a
 * handler, marks success, or schedules exponential backoff. Transient failures
 * leave the mission/approval in a truthful retrying state; permanent failures
 * are recorded by the handler before the event is marked published.
 *
 * It also ticks user-defined schedules (talent/recruiter recurring prompts) on
 * their own cadence. A schedule run goes through the same chat orchestration
 * and guardrails as a typed message.
 */
export class OutboxWorker {
  private timer: ReturnType<typeof setInterval> | null = null;
  private scheduleTimer: ReturnType<typeof setInterval> | null = null;
  private ticking = false;
  private schedulesTicking = false;

  constructor(
    private readonly db: XeeraDb,
    private readonly config: XeeraConfig,
    private readonly missions: MissionService,
    private readonly approvals: ApprovalService,
    private readonly schedules?: ScheduleService,
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, this.config.worker.pollMs);
    this.timer.unref?.();
    void this.tick();
    if (this.schedules) {
      this.scheduleTimer = setInterval(() => {
        void this.tickSchedules();
      }, this.config.schedulePollMs);
      this.scheduleTimer.unref?.();
      void this.tickSchedules();
    }
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.scheduleTimer) clearInterval(this.scheduleTimer);
    this.scheduleTimer = null;
  }

  /** Process one batch. Returns how many events were claimed. */
  async tick(limit = 5): Promise<number> {
    if (this.ticking) return 0;
    this.ticking = true;
    try {
      await recoverStuckEvents(this.db, 60_000);
      const events = await claimEvents(this.db, limit);
      for (const event of events) {
        await this.process(event);
      }
      return events.length;
    } finally {
      this.ticking = false;
    }
  }

  /** Run due schedules. Returns how many schedules were processed. */
  async tickSchedules(now: Date = new Date(), limit = 10): Promise<number> {
    if (!this.schedules || this.schedulesTicking) return 0;
    this.schedulesTicking = true;
    try {
      const result = await this.schedules.runDue(now, limit);
      return result.processed;
    } finally {
      this.schedulesTicking = false;
    }
  }

  private async process(event: OutboxRow): Promise<void> {
    const payload = parseJson<Record<string, string>>(event.payload, {});
    try {
      switch (event.event_type) {
        case "mission.run":
          if (!payload.mission_id) throw new UnknownEventError("mission.run event has no mission_id");
          await this.missions.run(payload.mission_id);
          break;
        case "approval.execute":
          if (!payload.approval_id) throw new UnknownEventError("approval.execute event has no approval_id");
          await this.approvals.execute(payload.approval_id);
          break;
        default:
          throw new UnknownEventError(`Unknown outbox event type: ${event.event_type}`);
      }
      await markPublished(this.db, event.id);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Event handler failed";
      if (error instanceof UnknownEventError) {
        await markFailed(this.db, event.id, `${error.code}: ${message}`);
        return;
      }
      if (event.attempts >= event.max_attempts) {
        await markFailed(this.db, event.id, message);
        await this.recordExhausted(event, error);
        return;
      }
      const base = this.config.worker.baseBackoffMs * 2 ** Math.max(0, event.attempts - 1);
      const capped = Math.min(base, 30_000);
      const jitter = Math.floor(Math.random() * Math.max(10, capped * 0.2));
      await scheduleRetry(this.db, event.id, capped + jitter, message);
    }
  }

  private async recordExhausted(event: OutboxRow, error: unknown): Promise<void> {
    const payload = parseJson<Record<string, string>>(event.payload, {});
    if (event.event_type === "mission.run" && payload.mission_id) {
      await this.missions.failRetryExhausted(payload.mission_id, error);
    }
    if (event.event_type === "approval.execute" && payload.approval_id) {
      await this.approvals.failRetryExhausted(payload.approval_id, error);
    }
  }
}
