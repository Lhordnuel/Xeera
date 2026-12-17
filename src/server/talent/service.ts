import type {
  AccountType,
  CompanyResearchReport,
  ComputerSnapshot,
  JobSourcingRun,
  PitchDraft,
  PitchExport,
  SourcedJob,
  TalentIntake,
  TalentIntakeField,
  TalentIntakeView,
  TalentStep,
  TalentVerificationReport,
  VaultioTalentEvidence,
  VaultioTalentMatches,
  VaultioTalentProfile,
} from "../../shared/domain";
import { TALENT_INTAKE_FIELDS, TALENT_INTAKE_QUESTIONS } from "../../shared/domain";
import type { ActivityLog } from "../activity";
import { ToolExecutor } from "../agent/executor";
import { PolicyError } from "../agent/policy";
import type { XeeraConfig } from "../config";
import { newId, nowIso } from "../crypto";
import type { XeeraDb } from "../db";
import { parseJson } from "../db";
import { IntegrationError, IntegrationStore } from "../integrations/store";
import { createSearchProvider, type SearchProvider } from "../research/provider";
import { fetchPage, SearchProviderError } from "../research/provider";
import { VaultioApiError } from "../vaultio/client";
import {
  answeredIntakeCount,
  applyIntakeAnswer,
  deriveTalentStep,
  nextIntakeField,
  normalizeIntake,
} from "./intake";
import { buildPitchDraft, PITCH_DELIVERY_NOTE, renderPitchExport } from "./pitch";
import { buildTalentVerificationReport } from "./report";
import { budgetText, buildCompanyResearch } from "./research";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class TalentError extends Error {
  code: string;
  status: number;
  details?: unknown;
  constructor(code: string, message: string, status = 400, details?: unknown) {
    super(message);
    this.name = "TalentError";
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

interface TalentProfileRow {
  organization_id: string;
  user_id: string;
  step: TalentStep;
  intake: string;
  created_at: string;
  updated_at: string;
}

interface TalentReportRow {
  id: string;
  organization_id: string;
  user_id: string;
  provider: string;
  report: string;
  generated_at: string;
}

interface JobRunRow {
  id: string;
  organization_id: string;
  user_id: string;
  provider: string;
  meta: string;
  notes: string;
  created_at: string;
}

interface SourcedJobRow {
  id: string;
  run_id: string;
  organization_id: string;
  position: number;
  job: string;
  created_at: string;
}

interface ResearchRow {
  id: string;
  organization_id: string;
  user_id: string;
  sourced_job_id: string | null;
  company: string | null;
  role_title: string;
  report: string;
  created_at: string;
}

interface PitchRow {
  id: string;
  organization_id: string;
  user_id: string;
  research_report_id: string | null;
  sourced_job_id: string | null;
  status: "draft" | "approved" | "changes_requested";
  draft: string;
  created_at: string;
  updated_at: string;
}

interface RunMeta {
  provider: string;
  searched_web: boolean;
  web_status: JobSourcingRun["web_status"];
  web_message: string | null;
  vaultio_match_count: number;
  vaultio_external_count: number;
  web_count: number;
}

export class TalentService {
  private readonly searchProvider: SearchProvider | null;

  constructor(
    private readonly db: XeeraDb,
    private readonly config: XeeraConfig,
    private readonly integrations: IntegrationStore,
    private readonly activity: ActivityLog,
    searchProvider?: SearchProvider | null,
  ) {
    this.searchProvider = searchProvider === undefined ? createSearchProvider(config.search) : searchProvider;
  }

  // -------------------------------------------------------------------------
  // Workspace profile + conversational intake
  // -------------------------------------------------------------------------
  searchProviderName(): string | null {
    return this.searchProvider?.name ?? null;
  }

  private ensureProfile(organizationId: string, userId: string): TalentProfileRow {
    const existing = this.db.get<TalentProfileRow>(`SELECT * FROM talent_profiles WHERE organization_id = ?`, organizationId);
    if (existing) return existing;
    const timestamp = nowIso();
    this.db.run(
      `INSERT INTO talent_profiles (organization_id, user_id, step, intake, created_at, updated_at)
       VALUES (?, ?, 'intake', '{}', ?, ?)
       ON CONFLICT(organization_id) DO NOTHING`,
      organizationId,
      userId,
      timestamp,
      timestamp,
    );
    return this.db.get<TalentProfileRow>(`SELECT * FROM talent_profiles WHERE organization_id = ?`, organizationId)!;
  }

  getIntake(organizationId: string, userId: string): TalentIntake {
    const row = this.ensureProfile(organizationId, userId);
    return normalizeIntake(parseJson(row.intake, {}));
  }

  private writeIntake(organizationId: string, intake: TalentIntake): void {
    this.db.run(
      `UPDATE talent_profiles SET intake = ?, updated_at = ? WHERE organization_id = ?`,
      JSON.stringify(intake),
      nowIso(),
      organizationId,
    );
  }

  profileView(organizationId: string, userId: string): TalentIntakeView {
    const row = this.ensureProfile(organizationId, userId);
    const intake = normalizeIntake(parseJson(row.intake, {}));
    const step = this.refreshStep(organizationId, userId);
    const nextField = nextIntakeField(intake);
    return {
      step,
      intake,
      next_field: nextField,
      next_question: nextField ? TALENT_INTAKE_QUESTIONS[nextField] : null,
      answered: answeredIntakeCount(intake),
      total: TALENT_INTAKE_FIELDS.length,
      updated_at: this.db.get<{ updated_at: string }>(`SELECT updated_at FROM talent_profiles WHERE organization_id = ?`, organizationId)?.updated_at ?? row.updated_at,
    };
  }

  saveIntakeAnswer(organizationId: string, userId: string, field: unknown, value: unknown): TalentIntakeView {
    if (typeof field !== "string" || !(TALENT_INTAKE_FIELDS as readonly string[]).includes(field)) {
      throw new TalentError("validation_error", `field must be one of: ${TALENT_INTAKE_FIELDS.join(", ")}`, 400);
    }
    if (typeof value !== "string" || !value.trim()) {
      throw new TalentError("validation_error", "Enter an answer for that question.", 400);
    }
    const intake = this.getIntake(organizationId, userId);
    this.writeIntake(organizationId, applyIntakeAnswer(intake, field as TalentIntakeField, value));
    return this.profileView(organizationId, userId);
  }

  private countRows(table: "talent_reports" | "job_sourcing_runs" | "research_reports" | "pitch_drafts" | "sourced_jobs", organizationId: string): number {
    return this.db.get<{ count: number }>(`SELECT COUNT(*) AS count FROM ${table} WHERE organization_id = ?`, organizationId)?.count ?? 0;
  }

  /** Recompute and persist the talent step from what actually exists. */
  refreshStep(organizationId: string, userId: string): TalentStep {
    this.ensureProfile(organizationId, userId);
    const intake = normalizeIntake(parseJson(this.db.get<{ intake: string }>(`SELECT intake FROM talent_profiles WHERE organization_id = ?`, organizationId)?.intake, {}));
    const integration = this.integrations.get(organizationId);
    const connected = Boolean(integration && integration.status === "active" && integration.account_type === "talent");
    const latestPitch = this.db.get<{ status: string }>(
      `SELECT status FROM pitch_drafts WHERE organization_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      organizationId,
    );
    const step = deriveTalentStep({
      intake,
      connected,
      reportCount: this.countRows("talent_reports", organizationId),
      jobRunCount: this.countRows("job_sourcing_runs", organizationId),
      researchCount: this.countRows("research_reports", organizationId),
      pitchCount: this.countRows("pitch_drafts", organizationId),
      latestPitchApproved: latestPitch?.status === "approved",
    });
    this.db.run(`UPDATE talent_profiles SET step = ?, updated_at = ? WHERE organization_id = ? AND step <> ?`, step, nowIso(), organizationId, step);
    return step;
  }

  // -------------------------------------------------------------------------
  // Vaultio talent reads through the typed tool executor
  // -------------------------------------------------------------------------
  private async runTalentTool<T>(organizationId: string, userId: string, toolName: string, input: unknown, keySuffix: string): Promise<T> {
    let ctx;
    try {
      ctx = this.integrations.clientFor(organizationId);
    } catch (error) {
      if (error instanceof IntegrationError) throw new TalentError(error.code, error.message, error.status, error.details);
      throw error;
    }
    if (ctx.row.account_type !== "talent") {
      throw new TalentError("talent_account_required", "Connect a Vaultio talent account to use the talent flow.", 409);
    }
    const executor = new ToolExecutor(this.db, {
      organizationId,
      missionId: null,
      userId,
      scopes: ctx.scopes,
      client: ctx.client,
    });
    try {
      return await executor.run<T>(toolName, input, {
        idempotencyKey: `talent:${organizationId}:${keySuffix}`,
        input,
      });
    } catch (error) {
      if (error instanceof PolicyError) throw new TalentError(error.code === "approval_required" ? "missing_scope" : error.code, error.message, 409);
      if (error instanceof VaultioApiError) {
        if (error.status === 401) {
          this.integrations.markReauthorizationRequired(ctx.row.id, "invalid_credentials", "Vaultio rejected the stored talent key.");
          throw new TalentError("reauthorization_required", "Vaultio rejected the connected key. Reconnect Vaultio to continue.", 409);
        }
        if (error.status === 403) {
          throw new TalentError("missing_scope", "The connected Vaultio talent key is missing a required scope. Reconnect with profile, evidence and jobs read access.", 409);
        }
        throw new TalentError(error.isTransient ? "vaultio_unavailable" : "vaultio_error", error.message, error.isTransient ? 503 : 502);
      }
      throw error;
    }
  }

  // -------------------------------------------------------------------------
  // Verification report
  // -------------------------------------------------------------------------
  latestReport(organizationId: string): TalentVerificationReport | null {
    const row = this.db.get<TalentReportRow>(
      `SELECT * FROM talent_reports WHERE organization_id = ? ORDER BY generated_at DESC, rowid DESC LIMIT 1`,
      organizationId,
    );
    return row ? parseJson<TalentVerificationReport | null>(row.report, null) : null;
  }

  listReports(organizationId: string): TalentVerificationReport[] {
    return this.db
      .all<TalentReportRow>(`SELECT * FROM talent_reports WHERE organization_id = ? ORDER BY generated_at DESC, rowid DESC LIMIT 20`, organizationId)
      .map((row) => parseJson<TalentVerificationReport>(row.report, {} as TalentVerificationReport));
  }

  async generateVerificationReport(organizationId: string, userId: string): Promise<TalentVerificationReport> {
    this.ensureProfile(organizationId, userId);
    const profile = await this.runTalentTool<VaultioTalentProfile>(organizationId, userId, "vaultio.talent_profile", {}, "profile");
    const evidence = await this.runTalentTool<VaultioTalentEvidence>(organizationId, userId, "vaultio.talent_evidence", {}, "evidence");
    const intake = this.getIntake(organizationId, userId);
    const report = buildTalentVerificationReport({
      organizationId,
      reportId: newId(),
      generatedAt: nowIso(),
      vaultioAppBaseUrl: this.config.vaultioAppBaseUrl,
      profile,
      evidence,
      intake,
    });
    this.db.run(
      `INSERT INTO talent_reports (id, organization_id, user_id, provider, report, generated_at) VALUES (?, ?, ?, 'vaultio', ?, ?)`,
      report.id,
      organizationId,
      userId,
      JSON.stringify(report),
      report.generated_at,
    );
    const proven = report.verified_skills.filter((item) => item.status === "proven").length;
    this.activity.record({
      organizationId,
      userId,
      kind: "talent.report_generated",
      title: "Verified report generated from Vaultio evidence",
      detail: `${proven} proven skill(s), ${report.gaps.length} gap(s) or unverified skill(s).`,
      status: "ok",
      refs: { report_id: report.id },
    });
    this.refreshStep(organizationId, userId);
    return report;
  }

  // -------------------------------------------------------------------------
  // Job sourcing (Vaultio matches + cached external jobs + optional web search)
  // -------------------------------------------------------------------------
  private buildWebJobQuery(intake: TalentIntake, matches: VaultioTalentMatches): string {
    const role = intake.desired_role
      || matches.target_roles_used_for_ranking[0]
      || matches.skills_used_for_ranking.slice(0, 2).join(" ")
      || "jobs";
    const location = intake.locations ? intake.locations.split(/[,;/]/)[0].trim() : "";
    const remote = /\bremote\b/i.test(intake.locations ?? "") ? "remote" : "";
    return `${role} ${location} ${remote} job hiring`.replace(/\s+/g, " ").trim().slice(0, 300);
  }

  async sourceJobs(organizationId: string, userId: string): Promise<JobSourcingRun> {
    this.ensureProfile(organizationId, userId);
    const intake = this.getIntake(organizationId, userId);
    const matches = await this.runTalentTool<VaultioTalentMatches>(organizationId, userId, "vaultio.talent_job_matches", { limit: 20 }, "job_matches");
    const now = nowIso();
    const jobs: SourcedJob[] = [];

    for (const match of matches.vaultio_matches) {
      const job = match.job;
      const description = (job.description ?? "").trim();
      jobs.push({
        id: newId(),
        organization_id: organizationId,
        source: "vaultio_match",
        source_label: "Vaultio job recommendation",
        vaultio_job_id: job.id,
        title: job.title,
        company: job.company,
        location: job.location ?? (job.is_remote ? "Remote" : null),
        url: job.url,
        description: description || null,
        snippet: description ? description.replace(/\s+/g, " ").slice(0, 240) : null,
        salary: budgetText(job.budget),
        job_type: job.job_type,
        required_skills: job.required_skills,
        match_score: match.match_score,
        match_reasons: match.match_reasons,
        confidence: "vaultio_recommended",
        caveat: "Recommended by Vaultio for your profile. Verify the listing on Vaultio before applying.",
        posted_at: job.created_at,
        retrieved_at: match.recommended_at ?? now,
      });
    }

    for (const ranked of matches.external_jobs) {
      const job = ranked.external_job;
      jobs.push({
        id: newId(),
        organization_id: organizationId,
        source: "vaultio_external_cache",
        source_label: "Vaultio external-jobs cache",
        vaultio_job_id: null,
        title: job.title,
        company: job.company,
        location: job.location,
        url: job.url,
        description: job.description || null,
        snippet: job.description ? job.description.replace(/\s+/g, " ").slice(0, 240) : null,
        salary: job.salary,
        job_type: job.type,
        required_skills: ranked.matched_skills,
        match_score: ranked.match_score,
        match_reasons: ranked.matched_target_roles.length ? ranked.matched_target_roles.map((role) => `Target role keyword: ${role}`) : ["Keyword overlap with your skills"],
        confidence: "vaultio_cache_keyword_ranked",
        caveat: ranked.note,
        posted_at: job.posted_date,
        retrieved_at: job.cached_at ?? now,
      });
    }

    const vaultioMatchCount = matches.vaultio_matches.length;
    const vaultioExternalCount = matches.external_jobs.length;

    let webStatus: JobSourcingRun["web_status"] = "skipped";
    let webMessage: string | null = null;
    let webCount = 0;
    const provider = this.searchProvider;
    if (!provider) {
      webStatus = "not_configured";
      webMessage = "No web search provider is configured (XEERA_SEARCH_PROVIDER / API key), so only Vaultio jobs are shown.";
    } else {
      const query = this.buildWebJobQuery(intake, matches);
      try {
        const results = await provider.search(query, { maxResults: this.config.search.maxResults });
        const knownUrls = new Set(jobs.map((job) => job.url).filter((url): url is string => Boolean(url)));
        for (const result of results) {
          if (!result.url || knownUrls.has(result.url)) continue;
          knownUrls.add(result.url);
          jobs.push({
            id: newId(),
            organization_id: organizationId,
            source: "web_search",
            source_label: `${provider.name} web search`,
            vaultio_job_id: null,
            title: result.title || "Untitled listing",
            company: null,
            location: null,
            url: result.url,
            description: null,
            snippet: result.snippet || null,
            salary: null,
            job_type: null,
            required_skills: [],
            match_score: null,
            match_reasons: [`Web search result for “${query}”`],
            confidence: "web_result_unverified",
            caveat: "From a web search result. Xeera has not fetched or verified this listing — open the source URL before applying.",
            posted_at: result.published_at ?? null,
            retrieved_at: nowIso(),
          });
          webCount += 1;
        }
        webStatus = "ok";
        webMessage = webCount ? `Web search added ${webCount} unverified listing(s) for “${query}”.` : `Web search returned no additional listings for “${query}”.`;
      } catch (error) {
        webStatus = "error";
        webMessage = `Web search failed: ${error instanceof Error ? error.message : "unknown error"}`;
      }
    }

    const runId = newId();
    const meta: RunMeta = {
      provider: provider ? `vaultio+${provider.name}` : "vaultio",
      searched_web: Boolean(provider),
      web_status: webStatus,
      web_message: webMessage,
      vaultio_match_count: vaultioMatchCount,
      vaultio_external_count: vaultioExternalCount,
      web_count: webCount,
    };
    const notes = [
      matches.external_jobs_note,
      ...(webMessage ? [webMessage] : []),
      "Vaultio recommendations and cached listings are the primary sources; web results are unverified leads.",
    ];
    this.db.transaction(() => {
      this.db.run(
        `INSERT INTO job_sourcing_runs (id, organization_id, user_id, provider, meta, notes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        runId,
        organizationId,
        userId,
        meta.provider,
        JSON.stringify(meta),
        JSON.stringify(notes),
        now,
      );
      jobs.forEach((job, index) => {
        this.db.run(
          `INSERT INTO sourced_jobs (id, run_id, organization_id, position, job, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
          job.id,
          runId,
          organizationId,
          index,
          JSON.stringify(job),
          now,
        );
      });
    });
    this.activity.record({
      organizationId,
      userId,
      kind: "talent.jobs_sourced",
      title: `Sourced ${jobs.length} job${jobs.length === 1 ? "" : "s"}`,
      detail: `${vaultioMatchCount} Vaultio match(es), ${vaultioExternalCount} Vaultio cached listing(s), ${webCount} web result(s)${webStatus === "not_configured" ? " (web search not configured)" : ""}.`,
      status: webStatus === "error" ? "warning" : "ok",
      refs: { run_id: runId },
    });
    this.refreshStep(organizationId, userId);
    return {
      id: runId,
      organization_id: organizationId,
      provider: meta.provider,
      searched_web: meta.searched_web,
      web_status: meta.web_status,
      web_message: meta.web_message,
      vaultio_match_count: vaultioMatchCount,
      vaultio_external_count: vaultioExternalCount,
      web_count: webCount,
      jobs,
      notes,
      created_at: now,
    };
  }

  latestRun(organizationId: string): JobSourcingRun | null {
    const row = this.db.get<JobRunRow>(
      `SELECT * FROM job_sourcing_runs WHERE organization_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      organizationId,
    );
    if (!row) return null;
    return this.runView(row);
  }

  private runView(row: JobRunRow): JobSourcingRun {
    const meta = parseJson<Partial<RunMeta>>(row.meta, {});
    const jobs = this.db
      .all<SourcedJobRow>(`SELECT * FROM sourced_jobs WHERE run_id = ? AND organization_id = ? ORDER BY position ASC`, row.id, row.organization_id)
      .map((item) => ({ ...parseJson<SourcedJob>(item.job, {} as SourcedJob), id: item.id }));
    return {
      id: row.id,
      organization_id: row.organization_id,
      provider: meta.provider ?? row.provider,
      searched_web: Boolean(meta.searched_web),
      web_status: meta.web_status ?? "skipped",
      web_message: meta.web_message ?? null,
      vaultio_match_count: meta.vaultio_match_count ?? 0,
      vaultio_external_count: meta.vaultio_external_count ?? 0,
      web_count: meta.web_count ?? 0,
      jobs,
      notes: parseJson<string[]>(row.notes, []),
      created_at: row.created_at,
    };
  }

  getJob(organizationId: string, jobId: string): SourcedJob {
    if (!UUID_RE.test(jobId)) throw new TalentError("not_found", "Job not found.", 404);
    const row = this.db.get<SourcedJobRow>(
      `SELECT * FROM sourced_jobs WHERE id = ? AND organization_id = ?`,
      jobId,
      organizationId,
    );
    if (!row) throw new TalentError("not_found", "That sourced job was not found in this workspace.", 404);
    return { ...parseJson<SourcedJob>(row.job, {} as SourcedJob), id: row.id };
  }

  // -------------------------------------------------------------------------
  // Company research
  // -------------------------------------------------------------------------
  getResearch(organizationId: string, reportId: string): CompanyResearchReport {
    if (!UUID_RE.test(reportId)) throw new TalentError("not_found", "Research report not found.", 404);
    const row = this.db.get<ResearchRow>(
      `SELECT * FROM research_reports WHERE id = ? AND organization_id = ?`,
      reportId,
      organizationId,
    );
    if (!row) throw new TalentError("not_found", "Research report not found.", 404);
    return parseJson<CompanyResearchReport>(row.report, {} as CompanyResearchReport);
  }

  latestResearch(organizationId: string): CompanyResearchReport | null {
    const row = this.db.get<ResearchRow>(
      `SELECT * FROM research_reports WHERE organization_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      organizationId,
    );
    return row ? parseJson<CompanyResearchReport | null>(row.report, null) : null;
  }

  listResearch(organizationId: string): CompanyResearchReport[] {
    return this.db
      .all<ResearchRow>(`SELECT * FROM research_reports WHERE organization_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 30`, organizationId)
      .map((row) => parseJson<CompanyResearchReport>(row.report, {} as CompanyResearchReport));
  }

  async researchJob(organizationId: string, userId: string, input: { sourced_job_id?: unknown; job_id?: unknown } = {}): Promise<CompanyResearchReport> {
    this.ensureProfile(organizationId, userId);
    const intake = this.getIntake(organizationId, userId);
    const requested = typeof input.sourced_job_id === "string" && input.sourced_job_id
      ? input.sourced_job_id
      : typeof input.job_id === "string" && input.job_id
        ? input.job_id
        : null;
    let jobId = requested ?? intake.selected_job_id;
    if (!jobId) {
      const latest = this.latestRun(organizationId);
      jobId = latest?.jobs[0]?.id ?? null;
    }
    if (!jobId) throw new TalentError("job_required", "Pick a job first — I can source jobs from Vaultio and the web.", 409);
    const job = this.getJob(organizationId, jobId);

    // Web leads arrive as search snippets only. Try to fetch the listing page
    // so the research can quote real listing text; degrade honestly if not.
    const extraNotices: string[] = [];
    if (job.source === "web_search" && job.url) {
      try {
        const page = await fetchPage(job.url, {
          allowPrivateHosts: this.config.search.allowPrivateHosts,
          timeoutMs: this.config.search.timeoutMs,
          maxChars: this.config.search.maxPageChars,
        });
        const text = page.text.replace(/\s+/g, " ").trim();
        if (text.length >= 80) {
          job.description = text.slice(0, 6000);
          job.snippet = text.slice(0, 240);
          job.retrieved_at = page.fetched_at;
          job.listing_kind = "web_page";
          this.db.run(`UPDATE sourced_jobs SET job = ? WHERE id = ? AND organization_id = ?`, JSON.stringify(job), job.id, organizationId);
        } else {
          job.listing_kind = "search_result";
          extraNotices.push("The listing page was fetched but had too little readable text, so the listing citation uses the search-result snippet.");
        }
      } catch (error) {
        job.listing_kind = "search_result";
        const reason = error instanceof SearchProviderError || error instanceof Error ? error.message : "fetch failed";
        if (job.snippet) {
          extraNotices.push(`Could not fetch the listing page (${reason}); the listing citation uses the search-result snippet from the search provider.`);
        } else {
          extraNotices.push(`Could not fetch the listing page (${reason}) and no search snippet was available, so role requirements could not be quoted.`);
        }
      }
    }

    let talentReport = this.latestReport(organizationId);
    if (!talentReport) talentReport = await this.generateVerificationReport(organizationId, userId);

    const research = await buildCompanyResearch({
      organizationId,
      job,
      talentReport,
      provider: this.searchProvider,
      search: this.config.search,
      model: { provider: this.config.model.provider, model: this.config.model.name ?? "deterministic" },
      extraNotices,
    });
    this.db.run(
      `INSERT INTO research_reports (id, organization_id, user_id, sourced_job_id, company, role_title, report, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      research.id,
      organizationId,
      userId,
      job.id,
      job.company,
      job.title,
      JSON.stringify(research),
      research.generated_at,
    );
    this.writeIntake(organizationId, {
      ...intake,
      selected_job_id: job.id,
      selected_research_id: research.id,
    });
    this.activity.record({
      organizationId,
      userId,
      kind: "talent.research_completed",
      title: `Company research ready — ${job.title}${job.company ? ` at ${job.company}` : ""}`,
      detail: `Web research: ${research.web_research_status}. ${research.citations.length} citation(s) across ${research.sections.length} section(s).`,
      status: research.web_research_status === "completed" ? "ok" : "info",
      refs: { research_report_id: research.id, sourced_job_id: job.id },
    });
    this.refreshStep(organizationId, userId);
    return research;
  }

  // -------------------------------------------------------------------------
  // Pitch draft, human approval gate, and draft-ready export
  // -------------------------------------------------------------------------
  private pitchView(row: PitchRow): PitchDraft {
    const draft = parseJson<PitchDraft>(row.draft, {} as PitchDraft);
    return {
      ...draft,
      id: row.id,
      organization_id: row.organization_id,
      user_id: row.user_id,
      research_report_id: row.research_report_id,
      sourced_job_id: row.sourced_job_id,
      status: row.status,
      delivery: "draft_ready_not_sent",
      delivery_note: PITCH_DELIVERY_NOTE,
      approved_at: row.status === "approved" ? draft.approved_at ?? row.updated_at : null,
      approved_by: row.status === "approved" ? draft.approved_by ?? null : null,
      feedback: row.status === "changes_requested" ? draft.feedback ?? null : null,
      sent_by_xeera: false,
      export_formats: ["text", "markdown", "json", "mailto"],
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  private requirePitchRow(organizationId: string, pitchId: string): PitchRow {
    if (!UUID_RE.test(pitchId)) throw new TalentError("not_found", "Pitch draft not found.", 404);
    const row = this.db.get<PitchRow>(
      `SELECT * FROM pitch_drafts WHERE id = ? AND organization_id = ?`,
      pitchId,
      organizationId,
    );
    if (!row) throw new TalentError("not_found", "Pitch draft not found.", 404);
    return row;
  }

  getPitch(organizationId: string, pitchId: string): PitchDraft {
    return this.pitchView(this.requirePitchRow(organizationId, pitchId));
  }

  latestPitch(organizationId: string): PitchDraft | null {
    const row = this.db.get<PitchRow>(
      `SELECT * FROM pitch_drafts WHERE organization_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      organizationId,
    );
    return row ? this.pitchView(row) : null;
  }

  listPitches(organizationId: string): PitchDraft[] {
    return this.db
      .all<PitchRow>(`SELECT * FROM pitch_drafts WHERE organization_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 30`, organizationId)
      .map((row) => this.pitchView(row));
  }

  async draftPitch(organizationId: string, userId: string, input: { research_report_id?: unknown; sourced_job_id?: unknown } = {}): Promise<PitchDraft> {
    this.ensureProfile(organizationId, userId);
    let intake = this.getIntake(organizationId, userId);
    let research: CompanyResearchReport | null = null;
    const requestedResearch = typeof input.research_report_id === "string" && input.research_report_id ? input.research_report_id : null;
    if (requestedResearch) {
      research = this.getResearch(organizationId, requestedResearch);
    } else if (intake.selected_research_id) {
      try {
        research = this.getResearch(organizationId, intake.selected_research_id);
      } catch {
        research = null;
      }
    }
    if (!research) research = this.latestResearch(organizationId);
    if (!research) {
      const jobId = typeof input.sourced_job_id === "string" && input.sourced_job_id ? input.sourced_job_id : intake.selected_job_id;
      const latest = this.latestRun(organizationId);
      if (jobId || latest?.jobs.length) {
        research = await this.researchJob(organizationId, userId, { sourced_job_id: jobId ?? latest!.jobs[0].id });
      } else {
        throw new TalentError("research_required", "Research a job first — pick one from your sourced jobs and I'll build the company report.", 409);
      }
    }
    intake = this.getIntake(organizationId, userId);
    let talentReport = this.latestReport(organizationId);
    if (!talentReport) talentReport = await this.generateVerificationReport(organizationId, userId);

    const pitch = buildPitchDraft({
      organizationId,
      userId,
      research,
      talentReport,
      intake,
      talentName: talentReport.talent.full_name ?? "there",
    });
    const timestamp = nowIso();
    this.db.run(
      `INSERT INTO pitch_drafts (id, organization_id, user_id, research_report_id, sourced_job_id, status, draft, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'draft', ?, ?, ?)`,
      pitch.id,
      organizationId,
      userId,
      research.id,
      research.job.sourced_job_id,
      JSON.stringify(pitch),
      timestamp,
      timestamp,
    );
    this.writeIntake(organizationId, {
      ...intake,
      selected_research_id: research.id,
      selected_job_id: research.job.sourced_job_id ?? intake.selected_job_id,
      selected_pitch_id: pitch.id,
    });
    this.activity.record({
      organizationId,
      userId,
      kind: "talent.pitch_drafted",
      title: `Pitch draft ready — ${pitch.job.title}${pitch.job.company ? ` at ${pitch.job.company}` : ""}`,
      detail: "Draft ready — not sent by Xeera. Waiting for your approval before export.",
      status: "ok",
      refs: { pitch_id: pitch.id, research_report_id: research.id },
    });
    this.refreshStep(organizationId, userId);
    return pitch;
  }

  /** Let the talent edit their own draft (subject/body) before approving. */
  updatePitch(organizationId: string, userId: string, pitchId: string, input: { subject?: unknown; body?: unknown }): PitchDraft {
    const row = this.requirePitchRow(organizationId, pitchId);
    if (row.status === "approved") {
      throw new TalentError("pitch_already_approved", "This pitch is already approved. Request changes first if you want to edit it.", 409);
    }
    const draft = parseJson<PitchDraft>(row.draft, {} as PitchDraft);
    const subject = input.subject !== undefined ? String(input.subject).trim() : draft.subject;
    const body = input.body !== undefined ? String(input.body).replace(/\r\n/g, "\n").trim() : draft.body;
    if (subject.length < 3 || subject.length > 200) {
      throw new TalentError("validation_error", "Subject must be between 3 and 200 characters.", 400);
    }
    if (body.length < 20 || body.length > 12000) {
      throw new TalentError("validation_error", "Body must be between 20 and 12000 characters.", 400);
    }
    const timestamp = nowIso();
    const updated: PitchDraft = {
      ...draft,
      subject,
      body,
      status: "draft",
      feedback: null,
      approved_at: null,
      approved_by: null,
      updated_at: timestamp,
    };
    this.db.transaction(() => {
      this.db.run(
        `UPDATE pitch_drafts SET status = 'draft', draft = ?, updated_at = ? WHERE id = ? AND organization_id = ?`,
        JSON.stringify(updated),
        timestamp,
        row.id,
        organizationId,
      );
      this.ledger(organizationId, userId, "pitch.edited", row.id, "succeeded", {
        subject_changed: subject !== draft.subject,
        body_changed: body !== draft.body,
        delivery: "draft_ready_not_sent",
      });
    });
    this.activity.record({
      organizationId,
      userId,
      kind: "talent.pitch_edited",
      title: "Pitch draft edited by the talent",
      detail: "Draft ready — not sent by Xeera. Waiting for approval before export.",
      status: "info",
      refs: { pitch_id: row.id },
    });
    this.refreshStep(organizationId, userId);
    return this.getPitch(organizationId, row.id);
  }

  approvePitch(organizationId: string, userId: string, pitchId: string): PitchDraft {
    const row = this.requirePitchRow(organizationId, pitchId);
    if (row.status === "approved") return this.pitchView(row);
    const timestamp = nowIso();
    const draft = parseJson<PitchDraft>(row.draft, {} as PitchDraft);
    const updated: PitchDraft = { ...draft, status: "approved", approved_at: timestamp, approved_by: userId, feedback: null, updated_at: timestamp };
    this.db.transaction(() => {
      this.db.run(
        `UPDATE pitch_drafts SET status = 'approved', draft = ?, updated_at = ? WHERE id = ? AND organization_id = ?`,
        JSON.stringify(updated),
        timestamp,
        row.id,
        organizationId,
      );
      this.ledger(organizationId, userId, "pitch.approved", row.id, "succeeded", {
        research_report_id: row.research_report_id,
        delivery: "draft_ready_not_sent",
      });
    });
    this.activity.record({
      organizationId,
      userId,
      kind: "talent.pitch_approved",
      title: "Pitch approved — draft ready, not sent by Xeera",
      detail: "The draft can now be copied, downloaded or opened in your own mail app. Xeera did not send anything.",
      status: "ok",
      refs: { pitch_id: row.id },
    });
    this.refreshStep(organizationId, userId);
    return this.getPitch(organizationId, row.id);
  }

  requestPitchChanges(organizationId: string, userId: string, pitchId: string, feedback: unknown): PitchDraft {
    const clean = typeof feedback === "string" ? feedback.trim().slice(0, 2000) : "";
    if (clean.length < 3) throw new TalentError("validation_error", "Tell Xeera what to change in the draft.", 400);
    const row = this.requirePitchRow(organizationId, pitchId);
    const timestamp = nowIso();
    const draft = parseJson<PitchDraft>(row.draft, {} as PitchDraft);
    const updated: PitchDraft = { ...draft, status: "changes_requested", feedback: clean, approved_at: null, approved_by: null, updated_at: timestamp };
    this.db.transaction(() => {
      this.db.run(
        `UPDATE pitch_drafts SET status = 'changes_requested', draft = ?, updated_at = ? WHERE id = ? AND organization_id = ?`,
        JSON.stringify(updated),
        timestamp,
        row.id,
        organizationId,
      );
      this.ledger(organizationId, userId, "pitch.changes_requested", row.id, "succeeded", { feedback_length: clean.length });
    });
    this.activity.record({
      organizationId,
      userId,
      kind: "talent.pitch_changes_requested",
      title: "Changes requested on pitch draft",
      detail: clean.slice(0, 300),
      status: "info",
      refs: { pitch_id: row.id },
    });
    return this.getPitch(organizationId, row.id);
  }

  exportPitch(organizationId: string, userId: string, pitchId: string, format: unknown): PitchExport {
    const allowed: PitchExport["format"][] = ["text", "markdown", "json", "mailto"];
    if (typeof format !== "string" || !(allowed as string[]).includes(format)) {
      throw new TalentError("validation_error", `format must be one of: ${allowed.join(", ")}`, 400);
    }
    const pitch = this.getPitch(organizationId, pitchId);
    if (pitch.status !== "approved") {
      throw new TalentError("pitch_not_approved", "Approve the pitch draft before exporting it. The approval gate is deliberate.", 409);
    }
    const exported = renderPitchExport(pitch, format as PitchExport["format"]);
    this.ledger(organizationId, userId, "pitch.exported", pitch.id, "succeeded", {
      format,
      delivery: "draft_ready_not_sent",
      sent_by_xeera: false,
    });
    this.activity.record({
      organizationId,
      userId,
      kind: "talent.pitch_exported",
      title: `Approved pitch exported as ${format}`,
      detail: "Draft ready — not sent by Xeera.",
      status: "ok",
      refs: { pitch_id: pitch.id, format },
    });
    return exported;
  }

  // -------------------------------------------------------------------------
  // "Xeera's computer" snapshot
  // -------------------------------------------------------------------------
  getComputerSnapshot(organizationId: string, accountType: AccountType): ComputerSnapshot {
    const count = (sql: string) => this.db.get<{ count: number }>(sql, organizationId)?.count ?? 0;
    return {
      account_type: accountType,
      integration: this.integrations.get(organizationId),
      counts: {
        conversations: count(`SELECT COUNT(*) AS count FROM conversations WHERE organization_id = ?`),
        missions: count(`SELECT COUNT(*) AS count FROM missions WHERE organization_id = ?`),
        pending_approvals: count(`SELECT COUNT(*) AS count FROM approvals WHERE organization_id = ? AND status = 'pending'`),
        activity: this.activity.count(organizationId),
        research_reports: count(`SELECT COUNT(*) AS count FROM research_reports WHERE organization_id = ?`),
        pitches: count(`SELECT COUNT(*) AS count FROM pitch_drafts WHERE organization_id = ?`),
        schedules: count(`SELECT COUNT(*) AS count FROM schedules WHERE organization_id = ?`),
        sourced_jobs: count(`SELECT COUNT(*) AS count FROM sourced_jobs WHERE organization_id = ?`),
      },
      activity: this.activity.list(organizationId, 40),
      generated_at: nowIso(),
    };
  }

  private ledger(organizationId: string, userId: string | null, action: string, targetId: string, status: string, evidence: Record<string, unknown>) {
    this.db.run(
      `INSERT INTO action_ledger (id, organization_id, mission_id, actor_type, actor_id, action, target_type, target_id, status, explanation, evidence, created_at)
       VALUES (?, ?, NULL, 'user', ?, ?, 'pitch', ?, ?, NULL, ?, ?)`,
      newId(),
      organizationId,
      userId,
      action,
      targetId,
      status,
      JSON.stringify(evidence),
      nowIso(),
    );
  }
}
