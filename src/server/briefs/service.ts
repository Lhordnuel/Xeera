import type { AccountType, MessageAction, MorningBriefView } from "../../shared/domain";
import type { ActivityLog } from "../activity";
import type { ApprovalService } from "../approvals/service";
import type { XeeraConfig } from "../config";
import { newId, nowIso } from "../crypto";
import type { XeeraDb } from "../db";
import { sendEmail } from "../email";
import type { IntegrationStore } from "../integrations/store";
import type { MissionService } from "../missions/service";
import { FOCUS_PHILOSOPHY, localDateString, localWeekday } from "../talent/focus";
import type { TalentService } from "../talent/service";

interface BriefRow {
  id: string;
  organization_id: string;
  user_id: string;
  account_type: AccountType;
  brief_date: string;
  timezone_offset_minutes: number;
  content: string;
  data: string | Record<string, unknown>;
  conversation_id: string | null;
  message_id: string | null;
  email_to: string | null;
  email_status: MorningBriefView["email_status"];
  email_reason: string | null;
  created_at: string;
  updated_at: string;
}

export interface MorningBriefRunResult {
  conversation_id: string | null;
  summary: string;
  brief: MorningBriefView | null;
  skipped?: boolean;
}

interface BuiltBrief {
  content: string;
  subject: string;
  actions: MessageAction[];
  data: Record<string, unknown>;
}

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function friendlyDate(briefDate: string): string {
  const [y, m, d] = briefDate.split("-").map(Number);
  const weekday = new Date(Date.UTC(y, (m ?? 1) - 1, d ?? 1)).getUTCDay();
  return `${WEEKDAYS[weekday] ?? ""} ${d} ${MONTHS[(m ?? 1) - 1] ?? ""} ${y}`.trim();
}

function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** Very small markdown-ish renderer for the brief email (bold, bullets, links). */
export function renderBriefHtml(content: string): string {
  const inline = (line: string) =>
    escapeHtml(line)
      .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
      .replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1">$1</a>');
  const blocks: string[] = [];
  let listItems: string[] = [];
  const flushList = () => {
    if (listItems.length) {
      blocks.push(`<ul>${listItems.map((item) => `<li>${inline(item)}</li>`).join("")}</ul>`);
      listItems = [];
    }
  };
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) { flushList(); continue; }
    if (line.startsWith("• ") || line.startsWith("- ")) {
      listItems.push(line.slice(2));
      continue;
    }
    flushList();
    if (/^#{1,3}\s+/.test(line)) {
      blocks.push(`<h3>${inline(line.replace(/^#{1,3}\s+/, ""))}</h3>`);
    } else {
      blocks.push(`<p>${inline(line)}</p>`);
    }
  }
  flushList();
  return `<div style="font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;line-height:1.55;color:#111827;max-width:640px">${blocks.join("")}<p style="color:#6b7280;font-size:13px">— Xeera by Vaultio</p></div>`;
}

/**
 * Morning brief: a daily digest delivered in-app (a new chat conversation) and
 * by email. For talent it covers the week's 3 focus companies, newly shared
 * public opportunities and pitch status; for recruiters it covers screening
 * missions, pending approvals and follow-ups. One brief per user per local day.
 */
export class MorningBriefService {
  constructor(
    private readonly db: XeeraDb,
    private readonly config: XeeraConfig,
    private readonly talent: TalentService,
    private readonly missions: MissionService,
    private readonly approvals: ApprovalService,
    private readonly integrations: IntegrationStore,
    private readonly activity: ActivityLog,
  ) {}

  private view(row: BriefRow): MorningBriefView {
    return {
      id: row.id,
      brief_date: row.brief_date,
      account_type: row.account_type,
      content: row.content,
      email_status: row.email_status,
      email_reason: row.email_reason,
      conversation_id: row.conversation_id,
      created_at: row.created_at,
    };
  }

  async list(organizationId: string, userId: string, limit = 14): Promise<MorningBriefView[]> {
    const rows = await this.db.all<BriefRow>(
      `SELECT * FROM morning_briefs WHERE organization_id = ? AND user_id = ? ORDER BY brief_date DESC, created_at DESC LIMIT ?`,
      organizationId,
      userId,
      limit,
    );
    return rows.map((row) => this.view(row));
  }

  async runForUser(input: {
    organizationId: string;
    userId: string;
    now?: Date;
    scheduleId?: string | null;
  }): Promise<MorningBriefRunResult> {
    const now = input.now ?? new Date();
    const userRow = await this.db.get<{ email: string; display_name: string | null; timezone_offset_minutes: number | null }>(
      `SELECT email, display_name, timezone_offset_minutes FROM users WHERE id = ?`,
      input.userId,
    );
    if (!userRow) throw new Error("User not found for morning brief.");
    const orgRow = await this.db.get<{ account_type: string; name: string }>(
      `SELECT account_type, name FROM organizations WHERE id = ?`,
      input.organizationId,
    );
    if (!orgRow) throw new Error("Workspace not found for morning brief.");
    const accountType: AccountType = orgRow.account_type === "talent" ? "talent" : "company";

    let offset = Number(userRow.timezone_offset_minutes ?? 0) || 0;
    if (input.scheduleId) {
      const schedule = await this.db.get<{ timezone_offset_minutes: number }>(
        `SELECT timezone_offset_minutes FROM schedules WHERE id = ? AND organization_id = ? AND user_id = ?`,
        input.scheduleId,
        input.organizationId,
        input.userId,
      );
      if (schedule) offset = schedule.timezone_offset_minutes;
    }
    const briefDate = localDateString(now, offset);
    const existing = await this.db.get<BriefRow>(
      `SELECT * FROM morning_briefs WHERE organization_id = ? AND user_id = ? AND brief_date = ?`,
      input.organizationId,
      input.userId,
      briefDate,
    );
    if (existing) {
      return {
        conversation_id: existing.conversation_id,
        summary: `Morning brief for ${briefDate} already delivered.`,
        brief: this.view(existing),
        skipped: true,
      };
    }

    const name = (userRow.display_name ?? "").trim().split(/\s+/)[0] || null;
    const built = accountType === "talent"
      ? await this.buildTalentBrief({ organizationId: input.organizationId, userId: input.userId, name, now, offset, briefDate })
      : await this.buildCompanyBrief({ organizationId: input.organizationId, userId: input.userId, name, now, offset, briefDate });

    const briefId = newId();
    const timestamp = nowIso();
    const claimed = await this.db.run(
      `INSERT INTO morning_briefs (id, organization_id, user_id, account_type, brief_date, timezone_offset_minutes, content, data,
         email_to, email_status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'skipped', ?, ?)
       ON CONFLICT(organization_id, user_id, brief_date) DO NOTHING`,
      briefId,
      input.organizationId,
      input.userId,
      accountType,
      briefDate,
      offset,
      built.content,
      JSON.stringify(built.data),
      userRow.email,
      timestamp,
      timestamp,
    );
    if (!claimed.changes) {
      const raced = await this.db.get<BriefRow>(
        `SELECT * FROM morning_briefs WHERE organization_id = ? AND user_id = ? AND brief_date = ?`,
        input.organizationId,
        input.userId,
        briefDate,
      );
      return {
        conversation_id: raced?.conversation_id ?? null,
        summary: `Morning brief for ${briefDate} already delivered.`,
        brief: raced ? this.view(raced) : null,
        skipped: true,
      };
    }

    // In-app: a fresh conversation holding the brief message (and action chips).
    const conversationId = newId();
    const messageId = newId();
    await this.db.transaction(async () => {
      await this.db.run(
        `INSERT INTO conversations (id, organization_id, user_id, channel, title, created_at, updated_at)
         VALUES (?, ?, ?, 'web', ?, ?, ?)`,
        conversationId,
        input.organizationId,
        input.userId,
        `Morning brief · ${briefDate}`,
        timestamp,
        timestamp,
      );
      await this.db.run(
        `INSERT INTO messages (id, conversation_id, role, content, metadata, created_at) VALUES (?, ?, 'assistant', ?, ?, ?)`,
        messageId,
        conversationId,
        built.content,
        JSON.stringify({ actions: built.actions, cards: [], morning_brief: true, brief_date: briefDate }),
        timestamp,
      );
      await this.db.run(
        `UPDATE morning_briefs SET conversation_id = ?, message_id = ?, updated_at = ? WHERE id = ?`,
        conversationId,
        messageId,
        timestamp,
        briefId,
      );
    });

    // Email via Resend (best-effort; the brief is always delivered in-app).
    let emailStatus: MorningBriefView["email_status"] = "skipped";
    let emailReason: string | null = "no_email";
    if (userRow.email) {
      const result = await sendEmail(this.config, {
        to: userRow.email,
        subject: built.subject,
        text: `${built.content}\n\n— Xeera by Vaultio`,
        html: renderBriefHtml(built.content),
      });
      if (result.sent) {
        emailStatus = "sent";
        emailReason = null;
      } else if (result.reason === "email_not_configured") {
        emailStatus = "not_configured";
        emailReason = result.reason;
      } else {
        emailStatus = "failed";
        emailReason = result.reason;
      }
    }
    const finishedAt = nowIso();
    await this.db.run(
      `UPDATE morning_briefs SET email_status = ?, email_reason = ?, updated_at = ? WHERE id = ?`,
      emailStatus,
      emailReason,
      finishedAt,
      briefId,
    );

    await this.activity.record({
      organizationId: input.organizationId,
      userId: input.userId,
      kind: "morning_brief.delivered",
      title: `Morning brief — ${briefDate}`,
      detail: `${built.subject}${emailStatus === "sent" ? " · emailed" : emailStatus === "failed" ? ` · email failed (${emailReason})` : ""}`,
      status: emailStatus === "failed" ? "warning" : "ok",
      refs: { brief_id: briefId, conversation_id: conversationId, email_status: emailStatus },
    });

    const finalRow = await this.db.get<BriefRow>(`SELECT * FROM morning_briefs WHERE id = ?`, briefId);
    return {
      conversation_id: conversationId,
      summary: built.content.replace(/\s+/g, " ").slice(0, 600),
      brief: finalRow ? this.view(finalRow) : null,
    };
  }

  private async buildTalentBrief(input: {
    organizationId: string;
    userId: string;
    name: string | null;
    now: Date;
    offset: number;
    briefDate: string;
  }): Promise<BuiltBrief> {
    const { organizationId, userId, name, now, offset, briefDate } = input;
    const intake = await this.talent.getIntake(organizationId, userId).catch(() => null);
    const report = await this.talent.latestReport(organizationId);
    const opportunities = await this.talent.listOpportunities(organizationId, 8);
    const fresh = opportunities.filter((item) => item.status === "new").slice(0, 5);

    // Monday: propose this week's 3 focus companies (Xeera does the research).
    const weekday = localWeekday(now, offset);
    let focus = await this.talent.getWeeklyFocus(organizationId, userId, { generate: false, now, timezone_offset_minutes: offset });
    if (!focus && weekday === 1) {
      try {
        focus = await this.talent.ensureWeeklyFocus(organizationId, userId, { now, timezone_offset_minutes: offset });
      } catch (error) {
        console.warn("[xeera] morning brief could not propose weekly focus", error);
      }
    }

    const pitches = await this.talent.listPitches(organizationId);
    const pendingPitches = pitches.filter((pitch) => pitch.status !== "approved").slice(0, 4);
    const approvedPitches = pitches.filter((pitch) => pitch.status === "approved").slice(0, 2);

    const lines: string[] = [];
    const actions: MessageAction[] = [];
    lines.push(`Good morning${name ? `, ${name}` : ""} — here's your Xeera brief for **${friendlyDate(briefDate)}**.`);

    if (!intake?.desired_role) {
      lines.push("Your search brief isn't finished yet. Tell me what role you're looking for and I'll start matching and sharing opportunities that fit.");
    }

    lines.push("## Your focus this week");
    if (focus && focus.items.length) {
      if (focus.status === "confirmed") {
        lines.push(`Locked in — these ${focus.items.length} companies are your focus this week:`);
      } else {
        lines.push(`I proposed ${focus.items.length} compan${focus.items.length === 1 ? "y" : "ies"} for this week. Confirm them to lock in the focus:`);
        actions.push({ label: "Confirm this week's 3", kind: "confirm_focus", prompt: "Confirm this week's 3 companies" });
        actions.push({ label: "Show this week's focus", kind: "open_focus", prompt: "Show this week's focus" });
      }
      for (const item of focus.items) {
        const label = item.company ? `**${item.company}**` : `**${item.role_title}**`;
        const role = item.company ? ` — ${item.role_title}` : "";
        const planNote = item.solution_plan ? " · solution plan ready" : " · research pending";
        const pitchNote = item.pitch_id ? ` · pitch ${item.pitch_status ?? "draft"}` : "";
        lines.push(`• #${item.position} ${label}${role}${planNote}${pitchNote}`);
      }
      lines.push(focus.status === "confirmed"
        ? FOCUS_PHILOSOPHY
        : "Say “show solution for focus 1” to work through the plan together, then we'll draft that company's single tailored pitch.");
    } else if (weekday === 1) {
      lines.push("I couldn't put together this week's 3 yet — I need a few sourced jobs or researched companies first. Say “find jobs” and I'll pick the 3 that fit best.");
      actions.push({ label: "Find jobs", kind: "source_jobs", prompt: "Find jobs" });
    } else {
      lines.push("On Monday I'll propose your 3 focus companies for the week, with cited research and a solution plan for each.");
    }

    if (fresh.length) {
      lines.push("## New opportunities shared with you");
      lines.push("Matched to your brief and evidence from public job listings — no one else's profile or private data is attached.");
      fresh.slice(0, 4).forEach((item, index) => {
        const where = [item.company, item.location].filter(Boolean).join(" · ");
        lines.push(`• **${item.title}**${where ? ` — ${where}` : ""}${item.match_reasons[0] ? ` · ${item.match_reasons[0]}` : ""}`);
        // Keep at most two opportunity buttons so focus actions are never truncated.
        if (index < 2) {
          actions.push({
            label: `Research ${item.title.slice(0, 30)}${item.company ? ` — ${item.company.slice(0, 20)}` : ""}`,
            kind: "research_opportunity",
            prompt: `Research opportunity ${item.opportunity_id}`,
          });
        }
      });
    }

    lines.push("## Pitches");
    if (pendingPitches.length) {
      for (const pitch of pendingPitches) {
        lines.push(`• **${pitch.job.title}**${pitch.job.company ? ` at ${pitch.job.company}` : ""} — ${pitch.status.replace(/_/g, " ")}`);
      }
      lines.push("Approve a draft when it looks right, or reply “changes: …” with edits. Xeera never sends anything.");
    } else if (approvedPitches.length) {
      for (const pitch of approvedPitches) {
        lines.push(`• **${pitch.job.title}**${pitch.job.company ? ` at ${pitch.job.company}` : ""} — approved, draft ready. Copy or export it and send it yourself.`);
      }
    } else {
      lines.push("No pitch drafts yet. Once your focus is confirmed, we'll work through the solution for each company and draft one tailored pitch at a time.");
    }

    if (!report) {
      const integration = await this.integrations.get(organizationId);
      const connected = integration?.status === "active";
      lines.push("## Next step");
      lines.push(connected
        ? "Say “refresh my report” so your report reads your latest Vaultio evidence — every pitch stays limited to what's actually verified."
        : "Connect Vaultio and say “refresh my report” so every pitch can lead with your proven skills — and never claim what isn't verified.");
      if (!connected) actions.push({ label: "Connect Vaultio", kind: "connect" });
    }

    const summaryLine = focus && focus.items.length
      ? `${focus.items.length} focus companies ${focus.status === "confirmed" ? "locked in" : "proposed"}`
      : "weekly focus pending";
    return {
      content: lines.join("\n\n"),
      subject: `Your Xeera morning brief — ${friendlyDate(briefDate)}`,
      actions: actions.slice(0, 6),
      data: {
        brief_date: briefDate,
        focus_id: focus?.id ?? null,
        focus_status: focus?.status ?? null,
        shared_opportunities: fresh.map((item) => item.opportunity_id),
        pending_pitches: pendingPitches.length,
        summary: summaryLine,
      },
    };
  }

  private async buildCompanyBrief(input: {
    organizationId: string;
    userId: string;
    name: string | null;
    now: Date;
    offset: number;
    briefDate: string;
  }): Promise<BuiltBrief> {
    const { organizationId, userId, name, now, offset, briefDate } = input;
    const integration = await this.integrations.get(organizationId);
    const missions = await this.missions.list(organizationId);
    const approvals = await this.approvals.list(organizationId);
    const pendingApprovals = approvals.filter((approval) => approval.status === "pending");
    const recentActivity = await this.activity.list(organizationId, 12);
    const dayAgo = now.getTime() - 24 * 60 * 60 * 1000;
    const todayActivity = recentActivity.filter((event) => Date.parse(event.created_at) >= dayAgo);

    const lines: string[] = [];
    const actions: MessageAction[] = [];
    lines.push(`Good morning${name ? `, ${name}` : ""} — here's your Xeera brief for **${friendlyDate(briefDate)}**.`);

    const connected = Boolean(integration && integration.status === "active");
    if (!connected) {
      lines.push("## Vaultio connection");
      lines.push(integration?.status === "reauthorization_required"
        ? "Your Vaultio connection needs attention — reconnect it so I can read roles, applicants and evidence again."
        : "Vaultio isn't connected yet. Connect it (read-only) so I can screen roles and build evidence-labelled reports.");
      actions.push({ label: "Connect Vaultio", kind: "connect" });
    }

    lines.push("## Screening missions");
    const active = missions.filter((mission) => ["queued", "running", "awaiting_approval"].includes(mission.status));
    const failed = missions.filter((mission) => ["failed", "blocked"].includes(mission.status));
    const recentCompleted = missions.filter((mission) => mission.status === "completed" && Date.parse(mission.finished_at ?? mission.updated_at ?? mission.created_at) >= dayAgo);
    if (active.length || recentCompleted.length || failed.length) {
      if (active.length) {
        for (const mission of active.slice(0, 4)) {
          lines.push(`• **${mission.role_title ?? "Role screening"}** — ${mission.status.replace(/_/g, " ")} (${mission.progress.label})`);
        }
      }
      if (recentCompleted.length) {
        lines.push(`• ${recentCompleted.length} mission${recentCompleted.length === 1 ? "" : "s"} completed in the last 24h — reports are ready to review.`);
      }
      if (failed.length) {
        lines.push(`• ${failed.length} mission${failed.length === 1 ? "" : "s"} need attention (${failed.map((mission) => mission.role_title ?? "role").slice(0, 3).join(", ")}).`);
      }
    } else {
      lines.push(connected
        ? "No screening missions yet. Pick a role and I'll build an evidence-labelled report — proven, partial, not shown, not assessed."
        : "Once Vaultio is connected, pick a role and I'll build an evidence-labelled report.");
      if (connected) actions.push({ label: "Choose a role to screen", kind: "screen_role", prompt: "Screen the applicants" });
    }

    lines.push("## Waiting on you");
    if (pendingApprovals.length) {
      for (const approval of pendingApprovals.slice(0, 4)) {
        const payload = approval.action_payload ?? {};
        const role = typeof payload.role_title === "string" ? payload.role_title : "role";
        if (approval.action_type === "assessment_follow_up") {
          const count = Array.isArray(payload.candidates) ? payload.candidates.length : 0;
          lines.push(`• **Follow-up reminders** for ${count} candidate${count === 1 ? "" : "s"} who haven't completed the assessment (${role})`);
        } else {
          const candidate = typeof payload.candidate_name === "string" ? payload.candidate_name : "candidate";
          lines.push(`• **Assessment invitation** for ${candidate} (${role})`);
        }
      }
      lines.push("Nothing is sent without your approval — and candidate invitations also need confirmed consent.");
      actions.push({ label: "Open approvals", kind: "open_approvals" });
    } else {
      lines.push("No approvals are waiting on you right now.");
    }

    if (todayActivity.length) {
      lines.push("## Since yesterday");
      for (const event of todayActivity.slice(0, 4)) {
        lines.push(`• ${event.title}`);
      }
    }

    const summaryLine = `${active.length} active mission${active.length === 1 ? "" : "s"}, ${pendingApprovals.length} approval${pendingApprovals.length === 1 ? "" : "s"} waiting`;
    return {
      content: lines.join("\n\n"),
      subject: `Your Xeera morning brief — ${friendlyDate(briefDate)}`,
      actions: actions.slice(0, 5),
      data: {
        brief_date: briefDate,
        active_missions: active.length,
        pending_approvals: pendingApprovals.length,
        recent_completed: recentCompleted.length,
        summary: summaryLine,
      },
    };
  }
}
