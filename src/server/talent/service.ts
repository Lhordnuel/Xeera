import type {
  AccountType,
  CompanyResearchReport,
  ComputerSnapshot,
  FocusSolutionPlan,
  JobScope,
  JobSourcingRun,
  PitchDraft,
  PitchExport,
  SearchResult,
  SourcedJob,
  TalentIntake,
  TalentIntakeField,
  TalentIntakeView,
  TalentOpportunityView,
  TalentStep,
  TalentVerificationReport,
  VaultioTalentEvidence,
  VaultioTalentMatches,
  VaultioTalentProfile,
  WeeklyFocusItemView,
  WeeklyFocusView,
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
import { writePitchWithModel } from "../model/pitch";
import { pageFetchFallbacks } from "../research/enrichment";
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
import {
  boardForUrl,
  buildBoardQuery,
  buildFallbackBoardQueries,
  cleanBoardSnippet,
  cleanListingTitle,
  isBoardIndexFinalUrl,
  isClosedListing,
  isLikelyJobSearchPage,
  isMissingListing,
  levelFitsCandidate,
  listingKey,
  listingLevel,
  normalizeListingUrl,
  parseFetchedBoardListing,
  PRIMARY_JOB_BOARDS,
  titleMatchesRole,
  type JobBoard,
  type ParsedBoardJob,
} from "./jobBoards";
import { deriveSearchBrief, type SearchBrief, type SeniorityLevel } from "./searchBrief";
import {
  buildSolutionPlan,
  FOCUS_PHILOSOPHY,
  focusWarningForPitch,
  weekEndFor,
  weekRangeUtc,
  weekStartFor,
  WEEKLY_FOCUS_SIZE,
  WEEKLY_PITCH_CAP,
} from "./focus";
import {
  matchOpportunityForTalent,
  opportunityFingerprint,
  publicOpportunityFromJob,
  type PublicOpportunity,
} from "./opportunities";
import { applyPitchCopy, buildPitchDraft, PITCH_DELIVERY_NOTE, renderPitchExport, stripProfileFooter } from "./pitch";
import { buildTalentVerificationReport } from "./report";
import { budgetText, buildCompanyResearch, listingUnits, mentionsSkill } from "./research";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface BoardCandidate {
  board: JobBoard;
  boardPriority: number;
  result: SearchResult;
  order: number;
  score: number;
}

interface BoardHarvest {
  candidates: BoardCandidate[];
  filteredNotVacancies: number;
  filteredClosed: number;
  filteredLevel: number;
}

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
  scope?: JobScope | "all";
  provider: string;
  searched_web: boolean;
  web_status: JobSourcingRun["web_status"];
  web_message: string | null;
  vaultio_match_count: number;
  vaultio_external_count: number;
  web_count: number;
}

interface OpportunityPoolRow {
  id: string;
  fingerprint: string;
  title: string;
  company: string | null;
  location: string | null;
  url: string | null;
  snippet: string | null;
  description: string | null;
  salary: string | null;
  job_type: string | null;
  required_skills: string | string[];
  source_label: string;
  board: string | null;
  source_kind: string;
  confidence: string;
  posted_at: string | null;
  retrieved_at: string;
  created_at: string;
}

interface TalentOpportunityJoinRow extends OpportunityPoolRow {
  inbox_id: string;
  opportunity_id: string;
  match_score: number;
  match_reasons: string | string[];
  inbox_status: "new" | "saved" | "dismissed" | "researched";
  shared_at: string;
}

interface WeeklyFocusRow {
  id: string;
  organization_id: string;
  user_id: string;
  week_start: string;
  status: "proposed" | "confirmed";
  confirmed_at: string | null;
  created_at: string;
  updated_at: string;
}

interface FocusCompanyRow {
  id: string;
  focus_id: string;
  organization_id: string;
  position: number;
  status: "proposed" | "confirmed" | "replaced";
  sourced_job_id: string | null;
  research_report_id: string | null;
  opportunity_id: string | null;
  company: string | null;
  role_title: string;
  location: string | null;
  job_url: string | null;
  solution_plan: string | FocusSolutionPlan | null;
  pitch_id: string | null;
  created_at: string;
  updated_at: string;
}

interface FocusCandidate {
  key: string;
  sourced_job_id: string | null;
  opportunity_id: string | null;
  title: string;
  company: string | null;
  location: string | null;
  url: string | null;
  research: CompanyResearchReport | null;
  score: number;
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

  private async ensureProfile(organizationId: string, userId: string): Promise<TalentProfileRow> {
    const existing = await this.db.get<TalentProfileRow>(`SELECT * FROM talent_profiles WHERE organization_id = ?`, organizationId);
    if (existing) return existing;
    const timestamp = nowIso();
    await this.db.run(
      `INSERT INTO talent_profiles (organization_id, user_id, step, intake, created_at, updated_at)
       VALUES (?, ?, 'intake', '{}', ?, ?)
       ON CONFLICT(organization_id) DO NOTHING`,
      organizationId,
      userId,
      timestamp,
      timestamp,
    );
    return (await this.db.get<TalentProfileRow>(`SELECT * FROM talent_profiles WHERE organization_id = ?`, organizationId))!;
  }

  async getIntake(organizationId: string, userId: string): Promise<TalentIntake> {
    const row = await this.ensureProfile(organizationId, userId);
    return normalizeIntake(parseJson(row.intake, {}));
  }

  private async writeIntake(organizationId: string, intake: TalentIntake): Promise<void> {
    await this.db.run(
      `UPDATE talent_profiles SET intake = ?, updated_at = ? WHERE organization_id = ?`,
      JSON.stringify(intake),
      nowIso(),
      organizationId,
    );
  }

  async profileView(organizationId: string, userId: string): Promise<TalentIntakeView> {
    const row = await this.ensureProfile(organizationId, userId);
    const intake = normalizeIntake(parseJson(row.intake, {}));
    const step = await this.refreshStep(organizationId, userId);
    const nextField = nextIntakeField(intake);
    return {
      step,
      intake,
      next_field: nextField,
      next_question: nextField ? TALENT_INTAKE_QUESTIONS[nextField] : null,
      answered: answeredIntakeCount(intake),
      total: TALENT_INTAKE_FIELDS.length,
      updated_at: (await this.db.get<{ updated_at: string }>(`SELECT updated_at FROM talent_profiles WHERE organization_id = ?`, organizationId))?.updated_at ?? row.updated_at,
    };
  }

  async saveIntakeAnswer(organizationId: string, userId: string, field: unknown, value: unknown): Promise<TalentIntakeView> {
    if (typeof field !== "string" || !(TALENT_INTAKE_FIELDS as readonly string[]).includes(field)) {
      throw new TalentError("validation_error", `field must be one of: ${TALENT_INTAKE_FIELDS.join(", ")}`, 400);
    }
    if (typeof value !== "string" || !value.trim()) {
      throw new TalentError("validation_error", "Enter an answer for that question.", 400);
    }
    const intake = await this.getIntake(organizationId, userId);
    await this.writeIntake(organizationId, applyIntakeAnswer(intake, field as TalentIntakeField, value));
    return this.profileView(organizationId, userId);
  }

  private async countRows(table: "talent_reports" | "job_sourcing_runs" | "research_reports" | "pitch_drafts" | "sourced_jobs", organizationId: string): Promise<number> {
    return (await this.db.get<{ count: number }>(`SELECT COUNT(*) AS count FROM ${table} WHERE organization_id = ?`, organizationId))?.count ?? 0;
  }

  /** Recompute and persist the talent step from what actually exists. */
  async refreshStep(organizationId: string, userId: string): Promise<TalentStep> {
    await this.ensureProfile(organizationId, userId);
    const intake = normalizeIntake(parseJson((await this.db.get<{ intake: string }>(`SELECT intake FROM talent_profiles WHERE organization_id = ?`, organizationId))?.intake, {}));
    const integration = await this.integrations.get(organizationId);
    const connected = Boolean(integration && integration.status === "active" && integration.account_type === "talent");
    const latestPitch = await this.db.get<{ status: string }>(
      `SELECT status FROM pitch_drafts WHERE organization_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      organizationId,
    );
    const step = deriveTalentStep({
      intake,
      connected,
      reportCount: await this.countRows("talent_reports", organizationId),
      jobRunCount: await this.countRows("job_sourcing_runs", organizationId),
      researchCount: await this.countRows("research_reports", organizationId),
      pitchCount: await this.countRows("pitch_drafts", organizationId),
      latestPitchApproved: latestPitch?.status === "approved",
    });
    await this.db.run(`UPDATE talent_profiles SET step = ?, updated_at = ? WHERE organization_id = ? AND step <> ?`, step, nowIso(), organizationId, step);
    return step;
  }

  // -------------------------------------------------------------------------
  // Vaultio talent reads through the typed tool executor
  // -------------------------------------------------------------------------
  private async runTalentTool<T>(organizationId: string, userId: string, toolName: string, input: unknown, keySuffix: string): Promise<T> {
    let ctx;
    try {
      ctx = await this.integrations.clientFor(organizationId);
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
          await this.integrations.markReauthorizationRequired(ctx.row.id, "invalid_credentials", "Vaultio rejected the stored talent key.");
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
  async latestReport(organizationId: string): Promise<TalentVerificationReport | null> {
    const row = await this.db.get<TalentReportRow>(
      `SELECT * FROM talent_reports WHERE organization_id = ? ORDER BY generated_at DESC, rowid DESC LIMIT 1`,
      organizationId,
    );
    return row ? parseJson<TalentVerificationReport | null>(row.report, null) : null;
  }

  async listReports(organizationId: string): Promise<TalentVerificationReport[]> {
    const rows = await this.db.all<TalentReportRow>(`SELECT * FROM talent_reports WHERE organization_id = ? ORDER BY generated_at DESC, rowid DESC LIMIT 20`, organizationId);
    return rows.map((row) => parseJson<TalentVerificationReport>(row.report, {} as TalentVerificationReport));
  }

  async generateVerificationReport(organizationId: string, userId: string): Promise<TalentVerificationReport> {
    await this.ensureProfile(organizationId, userId);
    const profile = await this.runTalentTool<VaultioTalentProfile>(organizationId, userId, "vaultio.talent_profile", {}, "profile");
    const evidence = await this.runTalentTool<VaultioTalentEvidence>(organizationId, userId, "vaultio.talent_evidence", {}, "evidence");
    const intake = await this.getIntake(organizationId, userId);
    const report = buildTalentVerificationReport({
      organizationId,
      reportId: newId(),
      generatedAt: nowIso(),
      vaultioAppBaseUrl: this.config.vaultioAppBaseUrl,
      profile,
      evidence,
      intake,
    });
    await this.db.run(
      `INSERT INTO talent_reports (id, organization_id, user_id, provider, report, generated_at) VALUES (?, ?, ?, 'vaultio', ?, ?)`,
      report.id,
      organizationId,
      userId,
      JSON.stringify(report),
      report.generated_at,
    );
    const proven = report.verified_skills.filter((item) => item.status === "proven").length;
    await this.activity.record({
      organizationId,
      userId,
      kind: "talent.report_generated",
      title: "Verified report generated from Vaultio evidence",
      detail: `${proven} proven skill(s), ${report.gaps.length} gap(s) or unverified skill(s).`,
      status: "ok",
      refs: { report_id: report.id },
    });
    await this.refreshStep(organizationId, userId);
    return report;
  }

  // -------------------------------------------------------------------------
  // Job sourcing (Vaultio matches + cached external jobs + optional web search)
  // -------------------------------------------------------------------------
  private jobSearchTerms(intake: TalentIntake, matches: VaultioTalentMatches | null): SearchBrief {
    // Intake answers are conversational ("i am looking for a software
    // engineering role in san fransico"). Normalise them deterministically
    // into a clean role phrase, city, work mode and seniority for queries.
    const desiredRole = intake.desired_role?.trim()
      || matches?.target_roles_used_for_ranking[0]?.trim()
      || matches?.skills_used_for_ranking.slice(0, 2).join(" ").trim()
      || "";
    return deriveSearchBrief({
      desiredRole,
      locations: intake.locations,
      seniority: intake.seniority,
      skills: intake.skills,
      extraSkills: matches?.skills_used_for_ranking ?? [],
    });
  }

  /** A transparent fit score used only to decide what reaches the shortlist. */
  private jobFitScore(job: SourcedJob, terms: SearchBrief): number {
    let score = job.source === "vaultio_match" ? 60 : job.source === "vaultio_external_cache" ? 35 : 20;
    if (typeof job.match_score === "number" && Number.isFinite(job.match_score)) {
      score += Math.max(0, Math.min(1, job.match_score)) * 20;
    }
    const text = `${job.title} ${job.company ?? ""} ${job.location ?? ""} ${job.snippet ?? ""} ${job.description ?? ""} ${job.required_skills.join(" ")}`.toLowerCase();
    const roleWords = terms.role.toLowerCase().split(/[^a-z0-9+#]+/).filter((word) => word.length >= 3);
    score += roleWords.filter((word) => mentionsSkill(text, word)).length * 7;
    score += terms.skills.filter((skill) => skill.length >= 2 && mentionsSkill(text, skill)).length * 5;
    if (terms.location && text.includes(terms.location.toLowerCase())) score += 6;
    if ((terms.remote || terms.hybrid) && /\b(?:remote|hybrid)\b/i.test(text)) score += 4;
    if (job.company) score += 2;
    if (job.url) score += 1;
    return score;
  }

  private curateJobs(candidates: SourcedJob[], terms: SearchBrief, limit = 5): SourcedJob[] {
    const scored = candidates
      .map((job) => ({ job, score: this.jobFitScore(job, terms) }))
      .sort((a, b) => b.score - a.score || (b.job.posted_at ?? "").localeCompare(a.job.posted_at ?? ""));
    const picked: SourcedJob[] = [];
    const seenUrls = new Set<string>();
    const seenTitles = new Set<string>();
    const companyCounts = new Map<string, number>();
    for (const { job, score } of scored) {
      if (picked.length >= limit) break;
      const urlKey = normalizeListingUrl(job.url);
      const titleKey = `${(job.company ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()}|${job.title.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()}`;
      if (urlKey && seenUrls.has(urlKey)) continue;
      if (seenTitles.has(titleKey)) continue;
      const companyKey = (job.company ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
      if (companyKey && (companyCounts.get(companyKey) ?? 0) >= 2) continue;
      seenUrls.add(urlKey ?? titleKey);
      seenTitles.add(titleKey);
      if (companyKey) companyCounts.set(companyKey, (companyCounts.get(companyKey) ?? 0) + 1);
      job.fit_score = Math.round(score);
      const reasons = [...job.match_reasons];
      if (!reasons.length) reasons.push(`Fit score ${Math.round(score)} for this search brief`);
      job.match_reasons = reasons.slice(0, 4);
      picked.push(job);
    }

    // Keep at least one real job-board listing on the shortlist when one was
    // found, so Vaultio matches never hide the wider market completely.
    const hasBoard = picked.some((job) => job.source === "web_search" && Boolean(job.board));
    if (!hasBoard && picked.length) {
      const boardCandidate = scored.find(({ job }) => job.source === "web_search" && Boolean(job.board) && !picked.includes(job));
      if (boardCandidate) {
        const replacement = boardCandidate.job;
        const replacementScore = Math.round(boardCandidate.score);
        replacement.fit_score = replacementScore;
        replacement.match_reasons = (replacement.match_reasons.length
          ? [...replacement.match_reasons]
          : [`Fit score ${replacementScore} for this search brief`]).slice(0, 4);
        picked[picked.length - 1] = replacement;
      }
    }
    return picked;
  }

  private listingFetchOptions() {
    const fallbacks = pageFetchFallbacks(this.config.enrichment);
    const short = (fallback: { apiKey: string; baseUrl: string; timeoutMs: number } | null) =>
      fallback ? { ...fallback, timeoutMs: Math.min(fallback.timeoutMs, 8000) } : null;
    return {
      allowPrivateHosts: this.config.search.allowPrivateHosts,
      timeoutMs: Math.min(this.config.search.timeoutMs, 9000),
      maxChars: this.config.search.maxPageChars,
      fetchImpl: this.config.search.fetchImpl,
      firecrawl: short(fallbacks.firecrawl),
      monid: short(fallbacks.monid),
    };
  }

  private boardCandidateScore(board: JobBoard, result: SearchResult, brief: SearchBrief): number {
    const text = `${result.title ?? ""} ${result.snippet ?? ""}`;
    let score = 10 - PRIMARY_JOB_BOARDS.findIndex((entry) => entry.id === board.id);
    for (const token of brief.role.toLowerCase().split(/[^a-z0-9+#]+/).filter((word) => word.length >= 3)) {
      if (mentionsSkill(text, token)) score += 8;
    }
    for (const skill of brief.skills) {
      if (mentionsSkill(text, skill)) score += 5;
    }
    if (brief.location && text.toLowerCase().includes(brief.location.toLowerCase())) score += 8;
    if ((brief.remote || brief.hybrid) && /\b(?:remote|hybrid)\b/i.test(text)) score += 3;
    return score;
  }

  private harvestBoardResults(
    batches: Array<{ board: JobBoard; results: SearchResult[] }>,
    brief: SearchBrief,
    seenKeys: Set<string>,
  ): BoardHarvest {
    const harvest: BoardHarvest = { candidates: [], filteredNotVacancies: 0, filteredClosed: 0, filteredLevel: 0 };
    let order = 0;
    for (const { board, results } of batches) {
      for (const result of results) {
        if (!result.url) continue;
        const boardMatch = boardForUrl(result.url);
        if (!boardMatch) continue; // non-board / aggregator hosts are never listings
        const key = listingKey(result.url);
        if (!key || seenKeys.has(key)) continue;
        const boardPriority = PRIMARY_JOB_BOARDS.findIndex((entry) => entry.id === boardMatch.id);
        if (boardPriority < 0) continue;
        // Board indexes, aggregator search pages and closed snippets are not vacancies.
        if (isLikelyJobSearchPage({ title: result.title, snippet: result.snippet, url: result.url })) {
          harvest.filteredNotVacancies += 1;
          continue;
        }
        if (isClosedListing({ title: result.title, snippet: result.snippet })) {
          harvest.filteredClosed += 1;
          continue;
        }
        // Obvious intern/new-grad/over-level titles can be skipped before fetching.
        const level = listingLevel(result.title);
        if (!levelFitsCandidate(level, brief.seniority, brief.years)) {
          harvest.filteredLevel += 1;
          continue;
        }
        seenKeys.add(key);
        harvest.candidates.push({
          board: boardMatch,
          boardPriority,
          result,
          order: order++,
          score: this.boardCandidateScore(boardMatch, result, brief),
        });
      }
    }
    harvest.candidates.sort((a, b) => b.score - a.score || a.order - b.order);
    return harvest;
  }

  /** Fetch a candidate listing page and confirm it is a live, matching single vacancy. */
  private async validateBoardCandidate(
    candidate: BoardCandidate,
    brief: SearchBrief,
    organizationId: string,
    providerName: string,
    intakeLocation: string | null,
  ): Promise<{ job?: SourcedJob; rejection?: "unreachable" | "closed" | "index" | "missing" | "level" | "role" | "thin" }> {
    const url = candidate.result.url;
    if (!url) return { rejection: "unreachable" };
    let page: Awaited<ReturnType<typeof fetchPage>>;
    try {
      page = await fetchPage(url, this.listingFetchOptions());
    } catch (error) {
      const code = error instanceof SearchProviderError ? error.code : "";
      return { rejection: /http_404|http_410/.test(code) ? "missing" : "unreachable" };
    }
    if (page.http_status < 200 || page.http_status >= 300) return { rejection: "unreachable" };
    if (isBoardIndexFinalUrl(url, page.final_url)) return { rejection: "index" };
    const pageText = page.text ?? "";
    if (pageText.replace(/\s+/g, " ").trim().length < 40) return { rejection: "thin" };
    const parsed = parseFetchedBoardListing(candidate.result, candidate.board, page, brief.location || intakeLocation);
    // The fetched page itself must still be a single vacancy, not a category
    // index that happened to return HTTP 200 (e.g. Jobberman /jobs/<category>).
    if (
      isLikelyJobSearchPage({ title: page.title ?? parsed.title, url: page.final_url ?? url })
      || isLikelyJobSearchPage({ title: parsed.title, url })
    ) {
      return { rejection: "index" };
    }
    if (isMissingListing({ title: page.title ?? parsed.title, text: pageText })) return { rejection: "missing" };
    if (isClosedListing({ title: `${page.title ?? ""} ${parsed.title}`, snippet: pageText.slice(0, 2000) })) {
      return { rejection: "closed" };
    }
    // The fetched title is the source of truth for role and seniority fit; the
    // search-result title is only a fallback when the page title is missing.
    const roleTitle = titleMatchesRole(parsed.title, brief.role) ? parsed.title : null;
    const fallbackTitle = titleMatchesRole(page.title ?? "", brief.role) ? (page.title ?? "") : null;
    if (!roleTitle && !fallbackTitle) return { rejection: "role" };
    const fetchedTitle = roleTitle ?? fallbackTitle ?? parsed.title;
    const level = listingLevel(parsed.title) ?? listingLevel(fetchedTitle);
    if (!levelFitsCandidate(level, brief.seniority, brief.years)) return { rejection: "level" };

    const description = listingUnits(pageText).join("\n").slice(0, 6000);
    const combined = `${parsed.title} ${parsed.company ?? ""} ${parsed.location ?? ""} ${parsed.snippet} ${pageText}`;
    const matchedSkills = brief.skills.filter((skill) => mentionsSkill(combined, skill)).slice(0, 5);
    const reasons = [`Found on ${candidate.board.label}`, "Listing page fetched — open at sourcing time"];
    if (matchedSkills.length) reasons.push(`Matches ${matchedSkills.join(", ")}`);
    if (brief.location && combined.toLowerCase().includes(brief.location.toLowerCase())) reasons.push(`Location: ${brief.location}`);
    if (brief.remote && /\bremote\b/i.test(combined)) reasons.push("Remote-friendly");
    const job: SourcedJob = {
      id: newId(),
      organization_id: organizationId,
      source: "web_search",
      source_label: `${candidate.board.label} (${providerName})`,
      board: candidate.board.label,
      vaultio_job_id: null,
      title: parsed.title,
      company: parsed.company,
      location: parsed.location ?? (brief.location || null),
      url,
      description: description || pageText.slice(0, 6000),
      snippet: parsed.snippet || cleanBoardSnippet(pageText, 320) || null,
      salary: null,
      job_type: null,
      required_skills: matchedSkills,
      match_score: null,
      match_reasons: reasons,
      confidence: "web_result_unverified",
      listing_kind: "web_page",
      caveat: `Found on ${candidate.board.label} via ${providerName}; the listing page was fetched and checked open when sourced. Xeera has not verified the employer's claims — re-check the page before applying.`,
      posted_at: candidate.result.published_at ?? null,
      retrieved_at: page.fetched_at ?? nowIso(),
    };
    return { job };
  }

  async sourceJobs(organizationId: string, userId: string, scope: JobScope = "vaultio"): Promise<JobSourcingRun> {
    await this.ensureProfile(organizationId, userId);
    const intake = await this.getIntake(organizationId, userId);
    const now = nowIso();
    const jobs: SourcedJob[] = [];
    let vaultioMatchCount = 0;
    let vaultioExternalCount = 0;
    let matches: VaultioTalentMatches | null = null;

    // Only read Vaultio jobs when the candidate chose Vaultio; only scan the
    // wider web when they chose across the net. Never mix the two silently.
    if (scope === "vaultio") {
      matches = await this.runTalentTool<VaultioTalentMatches>(organizationId, userId, "vaultio.talent_job_matches", { limit: 20 }, "job_matches");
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

      vaultioMatchCount = matches.vaultio_matches.length;
      vaultioExternalCount = matches.external_jobs.length;
    }

    const terms = this.jobSearchTerms(intake, matches);

    let webStatus: JobSourcingRun["web_status"] = "skipped";
    let webMessage: string | null = null;
    let webCount = 0;
    const provider = scope === "web" ? this.searchProvider : null;
    if (scope === "web" && !provider) {
      webStatus = "not_configured";
      webMessage = "No web search provider is configured (XEERA_SEARCH_PROVIDER / API key), so I can't scan job boards yet.";
    } else if (provider) {
      // Scan real job boards in parallel with a clean, normalised query per
      // board, then fetch-validate the top candidates so "Across the net" only
      // shows live, single-vacancy listings that fit the candidate's brief.
      const boardCounts = new Map<string, number>();
      const seenKeys = new Set<string>();
      let boardErrors = 0;
      let boardErrorDetail: string | null = null;
      let hadSearchSuccess = false;
      let filteredNotVacancies = 0;
      let filteredClosed = 0;
      let filteredLevel = 0;
      let fetchedChecked = 0;
      const maxPerBoard = Math.min(10, Math.max(4, this.config.search.maxResults));
      const queryLocation = terms.location;
      const boardQueries = PRIMARY_JOB_BOARDS.map((board) => ({
        board,
        query: buildBoardQuery(board, terms.role, queryLocation, terms.remote && !queryLocation),
      }));
      const boardBatches = await Promise.allSettled(
        boardQueries.map(async ({ board, query }) => ({
          board,
          results: await provider.search(query, { maxResults: maxPerBoard }),
        })),
      );
      const successfulBatches: Array<{ board: JobBoard; results: SearchResult[] }> = [];
      for (let i = 0; i < boardBatches.length; i += 1) {
        const settled = boardBatches[i];
        if (settled.status === "fulfilled") {
          hadSearchSuccess = true;
          successfulBatches.push({ board: boardQueries[i].board, results: settled.value.results });
        } else {
          boardErrors += 1;
          const message = settled.reason instanceof Error ? settled.reason.message : "search failed";
          boardErrorDetail = `${boardQueries[i].board.label}: ${message}`;
        }
      }

      const validateCandidates = async (candidates: BoardCandidate[], stopAt: number): Promise<SourcedJob[]> => {
        const validated: SourcedJob[] = [];
        let nextIndex = 0;
        let fetched = 0;
        const workerCount = Math.min(4, Math.max(1, candidates.length));
        const workers = Array.from({ length: workerCount }, async () => {
          while (true) {
            if (validated.length >= stopAt) return;
            const index = nextIndex++;
            if (index >= candidates.length) return;
            fetched += 1;
            const outcome = await this.validateBoardCandidate(
              candidates[index],
              terms,
              organizationId,
              provider.name,
              intake.locations ?? null,
            );
            if (outcome.job) {
              validated.push(outcome.job);
            } else if (outcome.rejection === "closed" || outcome.rejection === "missing") {
              filteredClosed += 1;
            } else if (outcome.rejection === "level") {
              filteredLevel += 1;
            } else {
              filteredNotVacancies += 1;
            }
          }
        });
        await Promise.all(workers);
        fetchedChecked += fetched;
        return validated;
      };

      const primaryHarvest = this.harvestBoardResults(successfulBatches, terms, seenKeys);
      filteredNotVacancies += primaryHarvest.filteredNotVacancies;
      filteredClosed += primaryHarvest.filteredClosed;
      filteredLevel += primaryHarvest.filteredLevel;
      const validated: SourcedJob[] = await validateCandidates(primaryHarvest.candidates.slice(0, 24), 9);

      // Board-targeted fallback only when the primary scan found fewer than 3
      // live matches. Never fall back to a broad web query (aggregator noise).
      if (validated.length < 3) {
        const fallbackQueries = buildFallbackBoardQueries(terms.role, queryLocation, terms.remote || terms.hybrid);
        const fallbackResults = await Promise.allSettled(
          fallbackQueries.map(async (query) => provider.search(query, { maxResults: maxPerBoard })),
        );
        const fallbackBatches: Array<{ board: JobBoard; results: SearchResult[] }> = [];
        for (const settled of fallbackResults) {
          if (settled.status !== "fulfilled") {
            boardErrors += 1;
            const message = settled.reason instanceof Error ? settled.reason.message : "search failed";
            boardErrorDetail = boardErrorDetail ?? message;
            continue;
          }
          hadSearchSuccess = true;
          for (const result of settled.value) {
            const board = boardForUrl(result.url);
            if (board) fallbackBatches.push({ board, results: [result] });
          }
        }
        const fallbackHarvest = this.harvestBoardResults(fallbackBatches, terms, seenKeys);
        filteredNotVacancies += fallbackHarvest.filteredNotVacancies;
        filteredClosed += fallbackHarvest.filteredClosed;
        filteredLevel += fallbackHarvest.filteredLevel;
        const extra = await validateCandidates(fallbackHarvest.candidates.slice(0, 12), Math.max(0, 9 - validated.length));
        for (const job of extra) validated.push(job);
      }

      for (const job of validated) {
        jobs.push(job);
        webCount += 1;
        if (job.board) boardCounts.set(job.board, (boardCounts.get(job.board) ?? 0) + 1);
      }

      const failureSuffix = boardErrors
        ? ` ${boardErrors} board search(es) failed${boardErrorDetail ? ` (${boardErrorDetail})` : ""}.`
        : "";
      if (webCount > 0) {
        webStatus = hadSearchSuccess ? "ok" : "error";
        const boardSummary = [...boardCounts.entries()]
          .sort((a, b) => b[1] - a[1])
          .map(([label, count]) => `${label}: ${count}`)
          .join(", ");
        const filteredTotal = filteredNotVacancies + filteredClosed + filteredLevel;
        const filterNote = filteredTotal
          ? ` Checked ${fetchedChecked} candidate page(s); filtered ${filteredNotVacancies} unavailable/index page(s), ${filteredClosed} closed/missing listing(s), ${filteredLevel} wrong-level role(s).`
          : "";
        webMessage = `Checked ${PRIMARY_JOB_BOARDS.length} job boards via ${provider.name} — ${boardSummary}.${filterNote}${failureSuffix}`;
      } else if (!hadSearchSuccess) {
        webStatus = "error";
        webMessage = `Web search failed: ${boardErrorDetail ?? "all job board searches failed"}`;
      } else {
        webStatus = "ok";
        webMessage = `Checked ${PRIMARY_JOB_BOARDS.length} job boards via ${provider.name} and validated ${fetchedChecked} candidate page(s), but none were live open vacancies matching “${terms.role}”${terms.location ? ` in ${terms.location}` : ""} at your level.${failureSuffix}`;
      }
    }

    // Across the net always surfaces the top 3 fits from all boards; Vaultio
    // keeps up to 5 matches from the candidate's own account.
    const shortlist = this.curateJobs(jobs, terms, scope === "web" ? 3 : 5);
    const runId = newId();
    const meta: RunMeta = {
      scope,
      provider: scope === "web" ? (provider ? provider.name : "none") : "vaultio",
      searched_web: scope === "web" && Boolean(provider),
      web_status: webStatus,
      web_message: webMessage,
      vaultio_match_count: vaultioMatchCount,
      vaultio_external_count: vaultioExternalCount,
      web_count: webCount,
    };
    const notes = [
      ...(matches?.external_jobs_note ? [matches.external_jobs_note] : []),
      ...(webMessage ? [webMessage] : []),
      `Shortlisted the top ${shortlist.length} of ${jobs.length} candidate listing(s) so the list stays focused.`,
      scope === "vaultio"
        ? "Sourced from your Vaultio job matches and cached external listings only."
        : "Sourced from job boards and the wider web only — listings are unverified leads.",
    ];
    await this.db.transaction(async () => {
      await this.db.run(
        `INSERT INTO job_sourcing_runs (id, organization_id, user_id, provider, meta, notes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        runId,
        organizationId,
        userId,
        meta.provider,
        JSON.stringify(meta),
        JSON.stringify(notes),
        now,
      );
      for (const [index, job] of shortlist.entries()) {
        await this.db.run(
          `INSERT INTO sourced_jobs (id, run_id, organization_id, position, job, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
          job.id,
          runId,
          organizationId,
          index,
          JSON.stringify(job),
          now,
        );
      }
    });
    await this.activity.record({
      organizationId,
      userId,
      kind: "talent.jobs_sourced",
      title: `Shortlisted ${shortlist.length} job${shortlist.length === 1 ? "" : "s"}`,
      detail: scope === "vaultio"
        ? `${vaultioMatchCount} Vaultio match(es), ${vaultioExternalCount} Vaultio cached listing(s); ${jobs.length} candidate(s) reviewed.`
        : `${webCount} board/web result(s)${webStatus === "not_configured" ? " (web search not configured)" : ""}; ${jobs.length} candidate(s) reviewed.`,
      status: webStatus === "error" ? "warning" : "ok",
      refs: { run_id: runId },
    });
    await this.refreshStep(organizationId, userId);
    // Autonomous sharing: public listing data only (title, company, location,
    // url, listing text). Never the finder's identity, evidence, pitch or
    // conversation. Recipients are matched against their own brief/evidence.
    await this.sharePublicJobs(organizationId, shortlist);
    return {
      id: runId,
      organization_id: organizationId,
      scope,
      provider: meta.provider,
      searched_web: meta.searched_web,
      web_status: meta.web_status,
      web_message: meta.web_message,
      vaultio_match_count: vaultioMatchCount,
      vaultio_external_count: vaultioExternalCount,
      web_count: webCount,
      jobs: shortlist,
      notes,
      created_at: now,
    };
  }

  async latestRun(organizationId: string): Promise<JobSourcingRun | null> {
    const row = await this.db.get<JobRunRow>(
      `SELECT * FROM job_sourcing_runs WHERE organization_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      organizationId,
    );
    if (!row) return null;
    return await this.runView(row);
  }

  private async runView(row: JobRunRow): Promise<JobSourcingRun> {
    const meta = parseJson<Partial<RunMeta>>(row.meta, {});
    const jobRows = await this.db.all<SourcedJobRow>(`SELECT * FROM sourced_jobs WHERE run_id = ? AND organization_id = ? ORDER BY position ASC`, row.id, row.organization_id);
    const jobs = jobRows.map((item) => ({ ...parseJson<SourcedJob>(item.job, {} as SourcedJob), id: item.id }));
    return {
      id: row.id,
      organization_id: row.organization_id,
      scope: meta.scope ?? "all",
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

  async getJob(organizationId: string, jobId: string): Promise<SourcedJob> {
    if (!UUID_RE.test(jobId)) throw new TalentError("not_found", "Job not found.", 404);
    const row = await this.db.get<SourcedJobRow>(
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
  async getResearch(organizationId: string, reportId: string): Promise<CompanyResearchReport> {
    if (!UUID_RE.test(reportId)) throw new TalentError("not_found", "Research report not found.", 404);
    const row = await this.db.get<ResearchRow>(
      `SELECT * FROM research_reports WHERE id = ? AND organization_id = ?`,
      reportId,
      organizationId,
    );
    if (!row) throw new TalentError("not_found", "Research report not found.", 404);
    return parseJson<CompanyResearchReport>(row.report, {} as CompanyResearchReport);
  }

  async latestResearch(organizationId: string): Promise<CompanyResearchReport | null> {
    const row = await this.db.get<ResearchRow>(
      `SELECT * FROM research_reports WHERE organization_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      organizationId,
    );
    return row ? parseJson<CompanyResearchReport | null>(row.report, null) : null;
  }

  async listResearch(organizationId: string): Promise<CompanyResearchReport[]> {
    const rows = await this.db.all<ResearchRow>(`SELECT * FROM research_reports WHERE organization_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 30`, organizationId);
    return rows.map((row) => parseJson<CompanyResearchReport>(row.report, {} as CompanyResearchReport));
  }

  /**
   * Persist the candidate's answers to Xeera's research questions (or mark
   * them skipped). Answers are the candidate's own words and are only fed into
   * the pitch as their proposed approach — never as new verified evidence.
   */
  async saveResearchAnswers(
    organizationId: string,
    userId: string,
    reportId: string,
    input: { answers?: unknown; skipped?: unknown } = {},
  ): Promise<CompanyResearchReport> {
    const research = await this.getResearch(organizationId, reportId);
    const questions = research.candidate_questions ?? [];
    if (!questions.length) {
      throw new TalentError("no_questions", "This research report has no questions to answer.", 409);
    }
    const skipped = input.skipped === true;
    let nextQuestions = questions.map((question) => ({ ...question }));
    if (skipped) {
      nextQuestions = nextQuestions.map((question) => ({ ...question, answer: null }));
    } else {
      const raw = input.answers;
      const answers: Record<string, string> = {};
      if (Array.isArray(raw)) {
        for (const item of raw) {
          if (!item || typeof item !== "object") continue;
          const record = item as Record<string, unknown>;
          if (typeof record.question_id === "string") {
            answers[record.question_id] = typeof record.answer === "string" ? record.answer : "";
          }
        }
      } else if (raw && typeof raw === "object") {
        for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
          if (typeof value === "string") answers[key] = value;
        }
      }
      const knownIds = new Set(questions.map((question) => question.id));
      for (const questionId of Object.keys(answers)) {
        if (!knownIds.has(questionId)) {
          throw new TalentError("validation_error", `Unknown question: ${questionId}.`, 400);
        }
      }
      let saved = 0;
      nextQuestions = nextQuestions.map((question) => {
        if (!(question.id in answers)) return question;
        const clean = answers[question.id].replace(/\s+/g, " ").trim();
        if (clean.length > 1200) {
          throw new TalentError("validation_error", "Keep each answer under 1200 characters.", 400);
        }
        if (clean) saved += 1;
        return { ...question, answer: clean || null };
      });
      if (!saved) {
        throw new TalentError("validation_error", "Write at least one answer, or skip the questions and draft the pitch.", 400);
      }
    }

    const updated: CompanyResearchReport = {
      ...research,
      candidate_questions: nextQuestions,
      candidate_questions_skipped: skipped,
    };
    await this.db.run(
      `UPDATE research_reports SET report = ? WHERE id = ? AND organization_id = ?`,
      JSON.stringify(updated),
      research.id,
      organizationId,
    );
    const answeredCount = nextQuestions.filter((question) => question.answer?.trim()).length;
    await this.activity.record({
      organizationId,
      userId,
      kind: skipped ? "talent.research_questions_skipped" : "talent.research_answers_saved",
      title: skipped
        ? "Skipped research questions — drafting pitch from the cited research"
        : `Answered ${answeredCount} of ${nextQuestions.length} research question(s)`,
      detail: skipped
        ? "Questions were skipped; the pitch will use the listing and cited research only."
        : "Answers are the candidate's own proposed approach and will be fed into the pitch draft, not treated as verified evidence.",
      status: "info",
      refs: { research_report_id: research.id, answered: answeredCount, skipped },
    });
    return updated;
  }

  async researchJob(organizationId: string, userId: string, input: { sourced_job_id?: unknown; job_id?: unknown } = {}): Promise<CompanyResearchReport> {
    await this.ensureProfile(organizationId, userId);
    const intake = await this.getIntake(organizationId, userId);
    const requested = typeof input.sourced_job_id === "string" && input.sourced_job_id
      ? input.sourced_job_id
      : typeof input.job_id === "string" && input.job_id
        ? input.job_id
        : null;
    let jobId = requested ?? intake.selected_job_id;
    if (!jobId) {
      const latest = await this.latestRun(organizationId);
      jobId = latest?.jobs[0]?.id ?? null;
    }
    if (!jobId) throw new TalentError("job_required", "Pick a job first — I can source jobs from Vaultio and the web.", 409);
    const job = await this.getJob(organizationId, jobId);

    // Web leads arrive as search snippets only. Try to fetch the listing page
    // so the research can quote real listing text; degrade honestly if not.
    const extraNotices: string[] = [];
    if (job.source === "web_search" && job.url) {
      try {
        const page = await fetchPage(job.url, {
          allowPrivateHosts: this.config.search.allowPrivateHosts,
          timeoutMs: this.config.search.timeoutMs,
          maxChars: this.config.search.maxPageChars,
          fetchImpl: this.config.search.fetchImpl,
          ...pageFetchFallbacks(this.config.enrichment),
        });
        // Keep line breaks from the fetched listing: flattening headings and
        // sentences into one blob makes requirement quotes unreadable.
        const text = page.text
          .replace(/\r\n?/g, "\n")
          .split("\n")
          .map((line) => line.replace(/[ \t\u00a0]+/g, " ").trim())
          .filter(Boolean)
          .join("\n")
          .trim();
        const finalUrl = page.final_url ?? job.url;
        const redirectedToIndex = isBoardIndexFinalUrl(job.url, page.final_url)
          || isLikelyJobSearchPage({ title: page.title ?? job.title, url: finalUrl });
        if (redirectedToIndex) {
          job.listing_kind = "search_result";
          extraNotices.push("The listing link now points at a job-board index or search page rather than one vacancy, so the research only uses the saved search snippet. Confirm the listing is still live before applying.");
        } else if (isMissingListing({ title: page.title ?? job.title, text })) {
          job.listing_kind = "search_result";
          extraNotices.push("The listing page looks removed or unavailable, so the research only uses the saved search snippet. Confirm the vacancy is still live before applying.");
        } else if (isClosedListing({ title: page.title ?? job.title, snippet: text.slice(0, 2000) })) {
          // The board page says the role is closed/filled — don't quote it as a live listing.
          job.listing_kind = "search_result";
          extraNotices.push("The listing page says this role is closed or no longer open, so the research only uses the search snippet. Confirm the vacancy is still live before applying.");
        } else if (text.length >= 80) {
          job.description = text.slice(0, 6000);
          job.snippet = text.replace(/\s+/g, " ").slice(0, 240);
          job.retrieved_at = page.fetched_at;
          job.listing_kind = "web_page";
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
      await this.db.run(`UPDATE sourced_jobs SET job = ? WHERE id = ? AND organization_id = ?`, JSON.stringify(job), job.id, organizationId);
    }

    let talentReport = await this.latestReport(organizationId);
    if (!talentReport) {
      try {
        talentReport = await this.generateVerificationReport(organizationId, userId);
      } catch (error) {
        // A talent can research a job (or a shared opportunity) before Vaultio
        // is connected; the research degrades honestly with no evidence basis.
        console.warn("[xeera] research continuing without a verified report", error);
        talentReport = null;
      }
    }

    const research = await buildCompanyResearch({
      organizationId,
      job,
      talentReport,
      provider: this.searchProvider,
      search: this.config.search,
      fetchImpl: this.config.search.fetchImpl,
      model: { provider: this.config.model.provider, model: this.config.model.name ?? "deterministic" },
      extraNotices,
      enrichment: this.config.enrichment,
    });
    await this.db.run(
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
    await this.writeIntake(organizationId, {
      ...intake,
      selected_job_id: job.id,
      selected_research_id: research.id,
    });
    await this.activity.record({
      organizationId,
      userId,
      kind: "talent.research_completed",
      title: `Company research ready — ${job.title}${job.company ? ` at ${job.company}` : ""}`,
      detail: `Web research: ${research.web_research_status}. ${research.citations.length} citation(s) across ${research.sections.length} section(s).`,
      status: research.web_research_status === "completed" ? "ok" : "info",
      refs: { research_report_id: research.id, sourced_job_id: job.id },
    });
    await this.refreshStep(organizationId, userId);
    return research;
  }

  // -------------------------------------------------------------------------
  // Autonomous sharing of public job opportunities across talent workspaces
  // -------------------------------------------------------------------------
  private async sharePublicJobs(sourceOrganizationId: string, jobs: SourcedJob[]): Promise<void> {
    if (!jobs.length) return;
    try {
      const now = nowIso();
      const entries: Array<{ poolId: string; opportunity: PublicOpportunity }> = [];
      for (const job of jobs) {
        const opportunity = publicOpportunityFromJob(job);
        if (!opportunity.title) continue;
        const existing = await this.db.get<{ id: string }>(`SELECT id FROM opportunity_pool WHERE fingerprint = ?`, opportunity.fingerprint);
        let poolId: string;
        if (existing) {
          poolId = existing.id;
          await this.db.run(
            `UPDATE opportunity_pool SET title = ?, company = ?, location = ?, url = ?, snippet = ?, description = ?, salary = ?, job_type = ?,
               required_skills = ?, source_label = ?, board = ?, source_kind = ?, confidence = ?, posted_at = ?, retrieved_at = ? WHERE id = ?`,
            opportunity.title,
            opportunity.company,
            opportunity.location,
            opportunity.url,
            opportunity.snippet,
            opportunity.description,
            opportunity.salary,
            opportunity.job_type,
            JSON.stringify(opportunity.required_skills),
            opportunity.source_label,
            opportunity.board,
            opportunity.source_kind,
            opportunity.confidence,
            opportunity.posted_at,
            opportunity.retrieved_at,
            poolId,
          );
        } else {
          poolId = newId();
          await this.db.run(
            `INSERT INTO opportunity_pool (id, fingerprint, title, company, location, url, snippet, description, salary, job_type,
               required_skills, source_label, board, source_kind, confidence, posted_at, retrieved_at, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            poolId,
            opportunity.fingerprint,
            opportunity.title,
            opportunity.company,
            opportunity.location,
            opportunity.url,
            opportunity.snippet,
            opportunity.description,
            opportunity.salary,
            opportunity.job_type,
            JSON.stringify(opportunity.required_skills),
            opportunity.source_label,
            opportunity.board,
            opportunity.source_kind,
            opportunity.confidence,
            opportunity.posted_at,
            opportunity.retrieved_at,
            now,
          );
        }
        entries.push({ poolId, opportunity });
      }
      if (!entries.length) return;

      // Other talent workspaces only — never the workspace that sourced the job.
      const talents = await this.db.all<{ organization_id: string; user_id: string; intake: string }>(
        `SELECT tp.organization_id, tp.user_id, tp.intake
         FROM talent_profiles tp JOIN organizations o ON o.id = tp.organization_id
         WHERE o.account_type = 'talent' AND tp.organization_id <> ?`,
        sourceOrganizationId,
      );
      const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
      for (const talent of talents) {
        const intake = normalizeIntake(parseJson(talent.intake, {}));
        if (!intake.desired_role && !intake.skills) continue;
        const sharedRecently = (await this.db.get<{ count: number }>(
          `SELECT COUNT(*) AS count FROM talent_opportunities WHERE organization_id = ? AND shared_at >= ?`,
          talent.organization_id,
          since,
        ))?.count ?? 0;
        let allowance = 5 - sharedRecently;
        if (allowance <= 0) continue;
        const report = await this.latestReport(talent.organization_id);
        const skills = (report?.verified_skills ?? []).map((skill) => ({ skill: skill.skill, status: skill.status }));
        const ownJobRows = await this.db.all<{ job: string }>(
          `SELECT job FROM sourced_jobs WHERE organization_id = ? ORDER BY created_at DESC LIMIT 120`,
          talent.organization_id,
        );
        const ownFingerprints = new Set<string>();
        for (const row of ownJobRows) {
          const job = parseJson<SourcedJob | null>(row.job, null);
          if (job) ownFingerprints.add(opportunityFingerprint(job));
        }
        const matches: Array<{ poolId: string; score: number; reasons: string[] }> = [];
        for (const entry of entries) {
          if (ownFingerprints.has(entry.opportunity.fingerprint)) continue;
          const already = await this.db.get<{ id: string }>(
            `SELECT id FROM talent_opportunities WHERE organization_id = ? AND opportunity_id = ?`,
            talent.organization_id,
            entry.poolId,
          );
          if (already) continue;
          const match = matchOpportunityForTalent(entry.opportunity, { intake, skills });
          if (!match) continue;
          matches.push({ poolId: entry.poolId, score: match.score, reasons: match.reasons });
        }
        matches.sort((a, b) => b.score - a.score);
        for (const match of matches.slice(0, allowance)) {
          await this.db.run(
            `INSERT INTO talent_opportunities (id, organization_id, user_id, opportunity_id, match_score, match_reasons, status, shared_at, created_at)
             VALUES (?, ?, ?, ?, ?, ?, 'new', ?, ?)
             ON CONFLICT(organization_id, opportunity_id) DO NOTHING`,
            newId(),
            talent.organization_id,
            talent.user_id,
            match.poolId,
            match.score,
            JSON.stringify(match.reasons),
            now,
            now,
          );
        }
      }
    } catch (error) {
      console.warn("[xeera] could not share public opportunities", error);
    }
  }

  private opportunityView(row: TalentOpportunityJoinRow): TalentOpportunityView {
    return {
      id: row.inbox_id,
      opportunity_id: row.opportunity_id,
      title: row.title,
      company: row.company,
      location: row.location,
      url: row.url,
      snippet: row.snippet,
      salary: row.salary,
      job_type: row.job_type,
      required_skills: parseJson<string[]>(row.required_skills, []),
      source_label: row.source_label,
      board: row.board,
      match_score: Number(row.match_score ?? 0),
      match_reasons: parseJson<string[]>(row.match_reasons, []),
      status: row.inbox_status,
      shared_at: row.shared_at,
      shared: true,
    };
  }

  private static readonly OPPORTUNITY_SELECT = `SELECT o.id AS inbox_id, o.opportunity_id AS opportunity_id, o.match_score AS match_score,
       o.match_reasons AS match_reasons, o.status AS inbox_status, o.shared_at AS shared_at,
       p.id AS id, p.fingerprint AS fingerprint, p.title AS title, p.company AS company, p.location AS location,
       p.url AS url, p.snippet AS snippet, p.description AS description, p.salary AS salary, p.job_type AS job_type,
       p.required_skills AS required_skills, p.source_label AS source_label, p.board AS board, p.source_kind AS source_kind,
       p.confidence AS confidence, p.posted_at AS posted_at, p.retrieved_at AS retrieved_at, p.created_at AS created_at
     FROM talent_opportunities o JOIN opportunity_pool p ON p.id = o.opportunity_id`;

  async listOpportunities(organizationId: string, limit = 20): Promise<TalentOpportunityView[]> {
    const rows = await this.db.all<TalentOpportunityJoinRow>(
      `${TalentService.OPPORTUNITY_SELECT}
       WHERE o.organization_id = ? AND o.status <> 'dismissed'
       ORDER BY CASE o.status WHEN 'new' THEN 0 ELSE 1 END, o.match_score DESC, o.shared_at DESC
       LIMIT ?`,
      organizationId,
      limit,
    );
    return rows.map((row) => this.opportunityView(row));
  }

  private async getSharedOpportunityRow(organizationId: string, opportunityId: string): Promise<TalentOpportunityJoinRow | null> {
    if (!UUID_RE.test(opportunityId)) return null;
    const row = await this.db.get<TalentOpportunityJoinRow>(
      `${TalentService.OPPORTUNITY_SELECT} WHERE o.organization_id = ? AND o.opportunity_id = ?`,
      organizationId,
      opportunityId,
    );
    return row ?? null;
  }

  async researchOpportunity(organizationId: string, userId: string, opportunityId: string): Promise<CompanyResearchReport> {
    await this.ensureProfile(organizationId, userId);
    const row = await this.getSharedOpportunityRow(organizationId, opportunityId);
    if (!row) throw new TalentError("not_found", "Shared opportunity not found.", 404);
    if (row.inbox_status === "dismissed") throw new TalentError("not_found", "That shared opportunity was dismissed.", 404);

    const job: SourcedJob = {
      id: newId(),
      organization_id: organizationId,
      source: (["vaultio_match", "vaultio_external_cache", "web_search"].includes(row.source_kind)
        ? row.source_kind
        : "web_search") as SourcedJob["source"],
      source_label: row.source_label,
      board: row.board,
      vaultio_job_id: null,
      title: row.title,
      company: row.company,
      location: row.location,
      url: row.url,
      description: row.description,
      snippet: row.snippet,
      salary: row.salary,
      job_type: row.job_type,
      required_skills: parseJson<string[]>(row.required_skills, []),
      match_score: null,
      fit_score: Number(row.match_score ?? 0),
      match_reasons: parseJson<string[]>(row.match_reasons, []),
      confidence: (["vaultio_recommended", "vaultio_cache_keyword_ranked", "web_result_unverified"].includes(row.confidence)
        ? row.confidence
        : "web_result_unverified") as SourcedJob["confidence"],
      caveat: "Shared opportunity matched from public listing data. Verify the listing on the source site before applying.",
      posted_at: row.posted_at,
      retrieved_at: row.retrieved_at,
    };
    const scope: JobScope = job.source === "web_search" ? "web" : "vaultio";
    const meta: RunMeta = {
      scope,
      provider: "shared_opportunity",
      searched_web: scope === "web",
      web_status: scope === "web" ? "ok" : "skipped",
      web_message: null,
      vaultio_match_count: job.source === "vaultio_match" ? 1 : 0,
      vaultio_external_count: job.source === "vaultio_external_cache" ? 1 : 0,
      web_count: job.source === "web_search" ? 1 : 0,
    };
    const runId = newId();
    const now = nowIso();
    await this.db.transaction(async () => {
      await this.db.run(
        `INSERT INTO job_sourcing_runs (id, organization_id, user_id, provider, meta, notes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        runId,
        organizationId,
        userId,
        meta.provider,
        JSON.stringify(meta),
        JSON.stringify(["Shared opportunity matched to your brief from public listing data — no one else's profile or evidence is included."]),
        now,
      );
      await this.db.run(
        `INSERT INTO sourced_jobs (id, run_id, organization_id, position, job, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
        job.id,
        runId,
        organizationId,
        0,
        JSON.stringify(job),
        now,
      );
      await this.db.run(
        `UPDATE talent_opportunities SET status = 'researched' WHERE organization_id = ? AND opportunity_id = ?`,
        organizationId,
        opportunityId,
      );
    });
    await this.activity.record({
      organizationId,
      userId,
      kind: "talent.opportunity_researched",
      title: `Shared opportunity researched — ${job.title}${job.company ? ` at ${job.company}` : ""}`,
      detail: "Matched to your own brief and evidence. Public listing data only.",
      status: "ok",
      refs: { opportunity_id: opportunityId, sourced_job_id: job.id },
    });
    return await this.researchJob(organizationId, userId, { sourced_job_id: job.id });
  }

  // -------------------------------------------------------------------------
  // Weekly focus: 3 companies proposed each week, confirmed by the talent
  // -------------------------------------------------------------------------
  private async talentOffset(userId: string, explicit?: unknown): Promise<number> {
    if (typeof explicit === "number" && Number.isFinite(explicit)) {
      return Math.max(-840, Math.min(840, Math.trunc(explicit)));
    }
    const row = await this.db.get<{ timezone_offset_minutes: number | null }>(
      `SELECT timezone_offset_minutes FROM users WHERE id = ?`,
      userId,
    );
    const value = Number(row?.timezone_offset_minutes ?? 0);
    return Number.isFinite(value) ? Math.max(-840, Math.min(840, Math.trunc(value))) : 0;
  }

  private async pitchesInRange(organizationId: string, startIso: string, endIso: string): Promise<PitchRow[]> {
    return await this.db.all<PitchRow>(
      `SELECT * FROM pitch_drafts WHERE organization_id = ? AND created_at >= ? AND created_at < ? ORDER BY created_at ASC, rowid ASC`,
      organizationId,
      startIso,
      endIso,
    );
  }

  private async pitchesThisWeek(organizationId: string, weekStart: string, offset: number): Promise<PitchRow[]> {
    const { startIso, endIso } = weekRangeUtc(weekStart, offset);
    return await this.pitchesInRange(organizationId, startIso, endIso);
  }

  private async focusRowFor(organizationId: string, weekStart: string): Promise<WeeklyFocusRow | null> {
    return (await this.db.get<WeeklyFocusRow>(
      `SELECT * FROM talent_weekly_focus WHERE organization_id = ? AND week_start = ?`,
      organizationId,
      weekStart,
    )) ?? null;
  }

  private async focusItems(focusId: string): Promise<FocusCompanyRow[]> {
    return await this.db.all<FocusCompanyRow>(
      `SELECT * FROM talent_focus_companies WHERE focus_id = ? ORDER BY position ASC`,
      focusId,
    );
  }

  private async focusView(row: WeeklyFocusRow, offset: number): Promise<WeeklyFocusView> {
    const items = await this.focusItems(row.id);
    const pitchRows = await this.pitchesThisWeek(row.organization_id, row.week_start, offset);
    const views: WeeklyFocusItemView[] = [];
    for (const item of items.filter((entry) => entry.status !== "replaced")) {
      let pitchStatus: PitchDraft["status"] | null = null;
      if (item.pitch_id) {
        const pitchRow = await this.db.get<{ status: PitchDraft["status"] }>(
          `SELECT status FROM pitch_drafts WHERE id = ? AND organization_id = ?`,
          item.pitch_id,
          row.organization_id,
        );
        pitchStatus = pitchRow?.status ?? null;
      }
      views.push({
        id: item.id,
        position: item.position,
        status: item.status,
        company: item.company,
        role_title: item.role_title,
        location: item.location,
        job_url: item.job_url,
        sourced_job_id: item.sourced_job_id,
        research_report_id: item.research_report_id,
        opportunity_id: item.opportunity_id,
        solution_plan: item.solution_plan ? parseJson<FocusSolutionPlan | null>(item.solution_plan, null) : null,
        pitch_id: item.pitch_id,
        pitch_status: pitchStatus,
      });
    }
    const count = pitchRows.length;
    return {
      id: row.id,
      week_start: row.week_start,
      week_end: weekEndFor(row.week_start),
      status: row.status,
      confirmed_at: row.confirmed_at,
      items: views,
      focus_size: WEEKLY_FOCUS_SIZE,
      pitches_this_week: count,
      pitch_cap: WEEKLY_PITCH_CAP,
      pitches_remaining: Math.max(0, WEEKLY_PITCH_CAP - count),
      message: row.status === "confirmed"
        ? `Locked in: these ${views.length} compan${views.length === 1 ? "y" : "ies"} are your focus this week. ${FOCUS_PHILOSOPHY}`
        : `Xeera proposed ${views.length} compan${views.length === 1 ? "y" : "ies"} for this week. Confirm them to lock in the focus. ${FOCUS_PHILOSOPHY}`,
    };
  }

  private async gatherFocusCandidates(organizationId: string, userId: string, offset: number, now: Date): Promise<FocusCandidate[]> {
    const candidates: FocusCandidate[] = [];
    const seenFingerprints = new Set<string>();
    const seenCompanies = new Set<string>();
    // Companies that already have a pitch draft are skipped so focus goes to
    // fresh companies rather than re-proposing the same ones every week.
    const pitchedCompanies = new Set<string>();
    const allPitchRows = await this.db.all<PitchRow>(
      `SELECT * FROM pitch_drafts WHERE organization_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 100`,
      organizationId,
    );
    for (const pitchRow of allPitchRows) {
      const draft = parseJson<PitchDraft | null>(pitchRow.draft, null);
      const company = draft?.job.company?.trim().toLowerCase();
      if (company) pitchedCompanies.add(company);
    }
    const addCandidate = (candidate: FocusCandidate) => {
      const companyKey = (candidate.company ?? "").trim().toLowerCase();
      if (companyKey && (seenCompanies.has(companyKey) || pitchedCompanies.has(companyKey))) return;
      if (seenFingerprints.has(candidate.key)) return;
      seenFingerprints.add(candidate.key);
      if (companyKey) seenCompanies.add(companyKey);
      candidates.push(candidate);
    };

    // Existing research reports (richest candidates — already cited).
    const researchRows = await this.db.all<ResearchRow>(
      `SELECT * FROM research_reports WHERE organization_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 20`,
      organizationId,
    );
    for (const row of researchRows) {
      const report = parseJson<CompanyResearchReport | null>(row.report, null);
      if (!report) continue;
      addCandidate({
        key: opportunityFingerprint({ url: report.job.url, company: report.job.company, title: report.job.title, location: report.job.location }),
        sourced_job_id: report.job.sourced_job_id ?? row.sourced_job_id,
        opportunity_id: null,
        title: report.job.title,
        company: report.job.company,
        location: report.job.location,
        url: report.job.url,
        research: report,
        score: 100,
      });
    }

    // Sourced jobs from recent runs.
    const jobRows = await this.db.all<{ job: string }>(
      `SELECT job FROM sourced_jobs WHERE organization_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 40`,
      organizationId,
    );
    for (const row of jobRows) {
      const job = parseJson<SourcedJob | null>(row.job, null);
      if (!job) continue;
      addCandidate({
        key: opportunityFingerprint(job),
        sourced_job_id: job.id,
        opportunity_id: null,
        title: job.title,
        company: job.company,
        location: job.location,
        url: job.url,
        research: null,
        score: typeof job.fit_score === "number" ? job.fit_score : 20,
      });
    }

    // Shared public opportunities matched to this talent.
    const sharedRows = await this.db.all<TalentOpportunityJoinRow>(
      `${TalentService.OPPORTUNITY_SELECT}
       WHERE o.organization_id = ? AND o.status IN ('new', 'saved')
       ORDER BY o.match_score DESC, o.shared_at DESC LIMIT 20`,
      organizationId,
    );
    for (const row of sharedRows) {
      addCandidate({
        key: row.fingerprint,
        sourced_job_id: null,
        opportunity_id: row.opportunity_id,
        title: row.title,
        company: row.company,
        location: row.location,
        url: row.url,
        research: null,
        score: Number(row.match_score ?? 0),
      });
    }
    candidates.sort((a, b) => b.score - a.score);
    return candidates;
  }

  private async researchFocusCandidate(organizationId: string, userId: string, candidate: FocusCandidate): Promise<CompanyResearchReport | null> {
    if (candidate.research) return candidate.research;
    try {
      if (candidate.opportunity_id) return await this.researchOpportunity(organizationId, userId, candidate.opportunity_id);
      if (candidate.sourced_job_id) return await this.researchJob(organizationId, userId, { sourced_job_id: candidate.sourced_job_id });
    } catch (error) {
      console.warn("[xeera] could not research weekly focus candidate", error);
    }
    return null;
  }

  /**
   * Propose this week's 3 focus companies: pick up to 3 from existing research,
   * sourced jobs and shared opportunities (scanning more when the shortlist is
   * thin), research each with cited sources and build a grounded solution plan.
   * The proposal waits for the talent to confirm it.
   */
  async ensureWeeklyFocus(
    organizationId: string,
    userId: string,
    options: { now?: Date; timezone_offset_minutes?: unknown } = {},
  ): Promise<WeeklyFocusView | null> {
    await this.ensureProfile(organizationId, userId);
    const offset = await this.talentOffset(userId, options.timezone_offset_minutes);
    const now = options.now ?? new Date();
    const weekStart = weekStartFor(now, offset);
    const existing = await this.focusRowFor(organizationId, weekStart);
    if (existing) return await this.focusView(existing, offset);

    let candidates = await this.gatherFocusCandidates(organizationId, userId, offset, now);
    if (candidates.length < WEEKLY_FOCUS_SIZE) {
      const integration = await this.integrations.get(organizationId);
      const talentConnected = Boolean(integration && integration.status === "active" && integration.account_type === "talent");
      try {
        if (talentConnected) {
          await this.sourceJobs(organizationId, userId, "vaultio");
          candidates = await this.gatherFocusCandidates(organizationId, userId, offset, now);
        }
      } catch (error) {
        console.warn("[xeera] weekly focus Vaultio scan skipped", error);
      }
      if (candidates.length < WEEKLY_FOCUS_SIZE && this.searchProvider) {
        try {
          await this.sourceJobs(organizationId, userId, "web");
          candidates = await this.gatherFocusCandidates(organizationId, userId, offset, now);
        } catch (error) {
          console.warn("[xeera] weekly focus web scan skipped", error);
        }
      }
    }
    if (!candidates.length) return null;

    const picked = candidates.slice(0, WEEKLY_FOCUS_SIZE);
    const prepared: Array<{ candidate: FocusCandidate; research: CompanyResearchReport | null }> = [];
    for (const candidate of picked) {
      const research = await this.researchFocusCandidate(organizationId, userId, candidate);
      prepared.push({ candidate, research });
    }
    const talentReport = await this.latestReport(organizationId);
    const focusId = newId();
    const timestamp = nowIso();
    const inserted = await this.db.run(
      `INSERT INTO talent_weekly_focus (id, organization_id, user_id, week_start, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'proposed', ?, ?)
       ON CONFLICT(organization_id, week_start) DO NOTHING`,
      focusId,
      organizationId,
      userId,
      weekStart,
      timestamp,
      timestamp,
    );
    if (!inserted.changes) {
      const raced = await this.focusRowFor(organizationId, weekStart);
      if (raced) return await this.focusView(raced, offset);
    }
    for (const [index, entry] of prepared.entries()) {
      const research = entry.research;
      const plan = research ? buildSolutionPlan(research, talentReport) : null;
      await this.db.run(
        `INSERT INTO talent_focus_companies (id, focus_id, organization_id, position, status, sourced_job_id, research_report_id, opportunity_id,
           company, role_title, location, job_url, solution_plan, pitch_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'proposed', ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
         ON CONFLICT(focus_id, position) DO NOTHING`,
        newId(),
        focusId,
        organizationId,
        index + 1,
        research?.job.sourced_job_id ?? entry.candidate.sourced_job_id,
        research?.id ?? null,
        entry.candidate.opportunity_id,
        research?.job.company ?? entry.candidate.company,
        research?.job.title ?? entry.candidate.title,
        research?.job.location ?? entry.candidate.location,
        research?.job.url ?? entry.candidate.url,
        plan ? JSON.stringify(plan) : null,
        timestamp,
        timestamp,
      );
    }
    await this.activity.record({
      organizationId,
      userId,
      kind: "talent.weekly_focus_proposed",
      title: `This week's ${prepared.length} focus compan${prepared.length === 1 ? "y" : "ies"} proposed`,
      detail: prepared
        .map((entry, index) => `#${index + 1} ${entry.research?.job.company ?? entry.candidate.company ?? entry.candidate.title} — ${entry.research?.job.title ?? entry.candidate.title}`)
        .join("; ")
        .slice(0, 400),
      status: "info",
      refs: { focus_id: focusId, week_start: weekStart },
    });
    const row = await this.focusRowFor(organizationId, weekStart);
    return row ? await this.focusView(row, offset) : null;
  }

  async getWeeklyFocus(
    organizationId: string,
    userId: string,
    options: { generate?: boolean; now?: Date; timezone_offset_minutes?: unknown } = {},
  ): Promise<WeeklyFocusView | null> {
    await this.ensureProfile(organizationId, userId);
    const offset = await this.talentOffset(userId, options.timezone_offset_minutes);
    const now = options.now ?? new Date();
    const weekStart = weekStartFor(now, offset);
    const row = await this.focusRowFor(organizationId, weekStart);
    if (row) return await this.focusView(row, offset);
    if (!options.generate) return null;
    return await this.ensureWeeklyFocus(organizationId, userId, { now, timezone_offset_minutes: offset });
  }

  async confirmWeeklyFocus(
    organizationId: string,
    userId: string,
    options: { now?: Date; timezone_offset_minutes?: unknown } = {},
  ): Promise<WeeklyFocusView> {
    await this.ensureProfile(organizationId, userId);
    const offset = await this.talentOffset(userId, options.timezone_offset_minutes);
    const now = options.now ?? new Date();
    const weekStart = weekStartFor(now, offset);
    let row = await this.focusRowFor(organizationId, weekStart);
    if (!row) {
      const generated = await this.ensureWeeklyFocus(organizationId, userId, { now, timezone_offset_minutes: offset });
      if (!generated) {
        throw new TalentError("focus_candidates_required", "I need a few sourced jobs before I can pick your weekly 3. Say “find jobs” first, then I'll propose the 3 that fit best.", 409);
      }
      row = await this.focusRowFor(organizationId, weekStart);
      if (!row) throw new TalentError("focus_candidates_required", "I couldn't put together this week's focus yet — try again after finding jobs.", 409);
    }
    if (row.status !== "confirmed") {
      const timestamp = nowIso();
      const focusId = row.id;
      await this.db.transaction(async () => {
        await this.db.run(`UPDATE talent_weekly_focus SET status = 'confirmed', confirmed_at = ?, updated_at = ? WHERE id = ?`, timestamp, timestamp, focusId);
        await this.db.run(`UPDATE talent_focus_companies SET status = 'confirmed', updated_at = ? WHERE focus_id = ? AND status = 'proposed'`, timestamp, focusId);
      });
      await this.activity.record({
        organizationId,
        userId,
        kind: "talent.weekly_focus_confirmed",
        title: "Weekly focus confirmed",
        detail: `Week of ${weekStart}: going deep on ${WEEKLY_FOCUS_SIZE} companies with a tailored solution each.`,
        status: "ok",
        refs: { focus_id: focusId, week_start: weekStart },
      });
      row = (await this.focusRowFor(organizationId, weekStart))!;
    }
    return await this.focusView(row, offset);
  }

  async replaceFocusCompany(
    organizationId: string,
    userId: string,
    position: unknown,
    input: { sourced_job_id?: unknown; job_id?: unknown; opportunity_id?: unknown } = {},
    options: { now?: Date; timezone_offset_minutes?: unknown } = {},
  ): Promise<WeeklyFocusView> {
    const pos = Number(position);
    if (!Number.isInteger(pos) || pos < 1 || pos > WEEKLY_FOCUS_SIZE) {
      throw new TalentError("validation_error", `position must be between 1 and ${WEEKLY_FOCUS_SIZE}.`, 400);
    }
    await this.ensureProfile(organizationId, userId);
    const offset = await this.talentOffset(userId, options.timezone_offset_minutes);
    const now = options.now ?? new Date();
    const weekStart = weekStartFor(now, offset);
    const row = await this.focusRowFor(organizationId, weekStart);
    if (!row) throw new TalentError("not_found", "No weekly focus yet for this week. Ask Xeera to propose this week's companies first.", 404);
    const items = await this.focusItems(row.id);
    const current = items.find((item) => item.position === pos);
    if (!current) throw new TalentError("not_found", "That focus slot is empty.", 404);
    const otherItems = items.filter((item) => item.position !== pos && item.status !== "replaced");
    const otherCompanies = new Set(otherItems.map((item) => (item.company ?? "").trim().toLowerCase()).filter(Boolean));
    const otherKeys = new Set(otherItems.map((item) => `${(item.company ?? "").trim().toLowerCase()}|${item.role_title.trim().toLowerCase()}`));

    let candidate: FocusCandidate | null = null;
    const requestedJobId = typeof input.sourced_job_id === "string" && input.sourced_job_id
      ? input.sourced_job_id
      : typeof input.job_id === "string" && input.job_id
        ? input.job_id
        : null;
    if (requestedJobId) {
      const job = await this.getJob(organizationId, requestedJobId);
      candidate = {
        key: opportunityFingerprint(job),
        sourced_job_id: job.id,
        opportunity_id: null,
        title: job.title,
        company: job.company,
        location: job.location,
        url: job.url,
        research: null,
        score: 0,
      };
    } else if (typeof input.opportunity_id === "string" && input.opportunity_id) {
      const opp = await this.getSharedOpportunityRow(organizationId, input.opportunity_id);
      if (opp) {
        candidate = {
          key: opp.fingerprint,
          sourced_job_id: null,
          opportunity_id: opp.opportunity_id,
          title: opp.title,
          company: opp.company,
          location: opp.location,
          url: opp.url,
          research: null,
          score: 0,
        };
      }
    } else {
      const pool = await this.gatherFocusCandidates(organizationId, userId, offset, now);
      const currentCompany = (current.company ?? "").trim().toLowerCase();
      const currentKey = `${currentCompany}|${current.role_title.trim().toLowerCase()}`;
      candidate = pool.find((item) => {
        const companyKey = (item.company ?? "").trim().toLowerCase();
        const key = `${companyKey}|${item.title.trim().toLowerCase()}`;
        if (key === currentKey || (companyKey && companyKey === currentCompany)) return false;
        return !otherKeys.has(key) && !(companyKey && otherCompanies.has(companyKey));
      }) ?? null;
    }
    if (!candidate) {
      throw new TalentError("focus_candidate_required", "I don't have another good-fit company waiting in your shortlist yet. Find more jobs or research another one first, then swap again.", 409);
    }
    if (candidate.company && otherCompanies.has(candidate.company.trim().toLowerCase())) {
      throw new TalentError("validation_error", "That company is already in this week's focus.", 400);
    }
    const research = await this.researchFocusCandidate(organizationId, userId, candidate);
    const talentReport = await this.latestReport(organizationId);
    const plan = research ? buildSolutionPlan(research, talentReport) : null;
    const timestamp = nowIso();
    const nextStatus = row.status === "confirmed" ? "confirmed" : "proposed";
    await this.db.run(
      `UPDATE talent_focus_companies SET status = ?, sourced_job_id = ?, research_report_id = ?, opportunity_id = ?, company = ?, role_title = ?,
         location = ?, job_url = ?, solution_plan = ?, pitch_id = NULL, updated_at = ? WHERE id = ? AND organization_id = ?`,
      nextStatus,
      research?.job.sourced_job_id ?? candidate.sourced_job_id,
      research?.id ?? null,
      candidate.opportunity_id,
      research?.job.company ?? candidate.company,
      research?.job.title ?? candidate.title,
      research?.job.location ?? candidate.location,
      research?.job.url ?? candidate.url,
      plan ? JSON.stringify(plan) : null,
      timestamp,
      current.id,
      organizationId,
    );
    await this.db.run(`UPDATE talent_weekly_focus SET updated_at = ? WHERE id = ?`, timestamp, row.id);
    await this.activity.record({
      organizationId,
      userId,
      kind: "talent.weekly_focus_swapped",
      title: `Focus company #${pos} swapped`,
      detail: `Now focusing on ${research?.job.company ?? candidate.company ?? candidate.title} — ${research?.job.title ?? candidate.title}.`,
      status: "info",
      refs: { focus_id: row.id, week_start: weekStart },
    });
    return await this.focusView((await this.focusRowFor(organizationId, weekStart))!, offset);
  }

  /** Apply the talent's chat direction to a focus company's solution plan. */
  async refineFocusSolution(
    organizationId: string,
    userId: string,
    position: unknown,
    feedback: unknown,
    options: { now?: Date; timezone_offset_minutes?: unknown } = {},
  ): Promise<{ focus: WeeklyFocusView; item: WeeklyFocusItemView }> {
    const pos = Number(position);
    if (!Number.isInteger(pos) || pos < 1 || pos > WEEKLY_FOCUS_SIZE) {
      throw new TalentError("validation_error", `position must be between 1 and ${WEEKLY_FOCUS_SIZE}.`, 400);
    }
    const clean = typeof feedback === "string" ? feedback.trim().slice(0, 1200) : "";
    if (clean.length < 3) throw new TalentError("validation_error", "Tell Xeera what to change about the solution.", 400);
    await this.ensureProfile(organizationId, userId);
    const offset = await this.talentOffset(userId, options.timezone_offset_minutes);
    const now = options.now ?? new Date();
    const weekStart = weekStartFor(now, offset);
    const row = await this.focusRowFor(organizationId, weekStart);
    if (!row) throw new TalentError("not_found", "No weekly focus yet for this week. Ask Xeera to propose this week's companies first.", 404);
    const item = (await this.focusItems(row.id)).find((entry) => entry.position === pos);
    if (!item) throw new TalentError("not_found", "That focus slot is empty.", 404);
    let plan = item.solution_plan ? parseJson<FocusSolutionPlan | null>(item.solution_plan, null) : null;
    if (!plan && item.research_report_id) {
      try {
        const research = await this.getResearch(organizationId, item.research_report_id);
        plan = buildSolutionPlan(research, await this.latestReport(organizationId));
      } catch {
        plan = null;
      }
    }
    if (!plan) {
      throw new TalentError(
        "solution_not_ready",
        "That focus company doesn't have a solution plan yet, so there's nothing to refine. Ask Xeera to show this week's focus or research the company first.",
        409,
      );
    }
    const updatedPlan: FocusSolutionPlan = { ...plan, refinements: [...(plan.refinements ?? []), clean].slice(-6) };
    const timestamp = nowIso();
    await this.db.run(
      `UPDATE talent_focus_companies SET solution_plan = ?, updated_at = ? WHERE id = ? AND organization_id = ?`,
      JSON.stringify(updatedPlan),
      timestamp,
      item.id,
      organizationId,
    );
    await this.activity.record({
      organizationId,
      userId,
      kind: "talent.focus_solution_refined",
      title: `Solution refined for focus #${pos}`,
      detail: clean.slice(0, 300),
      status: "info",
      refs: { focus_id: row.id },
    });
    const focus = await this.focusView((await this.focusRowFor(organizationId, weekStart))!, offset);
    const updatedItem = focus.items.find((entry) => entry.position === pos) ?? focus.items[0];
    return { focus, item: updatedItem };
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

  private async requirePitchRow(organizationId: string, pitchId: string): Promise<PitchRow> {
    if (!UUID_RE.test(pitchId)) throw new TalentError("not_found", "Pitch draft not found.", 404);
    const row = await this.db.get<PitchRow>(
      `SELECT * FROM pitch_drafts WHERE id = ? AND organization_id = ?`,
      pitchId,
      organizationId,
    );
    if (!row) throw new TalentError("not_found", "Pitch draft not found.", 404);
    return row;
  }

  async getPitch(organizationId: string, pitchId: string): Promise<PitchDraft> {
    return this.pitchView(await this.requirePitchRow(organizationId, pitchId));
  }

  async latestPitch(organizationId: string): Promise<PitchDraft | null> {
    const row = await this.db.get<PitchRow>(
      `SELECT * FROM pitch_drafts WHERE organization_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      organizationId,
    );
    return row ? this.pitchView(row) : null;
  }

  async listPitches(organizationId: string): Promise<PitchDraft[]> {
    const rows = await this.db.all<PitchRow>(`SELECT * FROM pitch_drafts WHERE organization_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 30`, organizationId);
    return rows.map((row) => this.pitchView(row));
  }

  async draftPitch(organizationId: string, userId: string, input: { research_report_id?: unknown; sourced_job_id?: unknown; timezone_offset_minutes?: unknown } = {}): Promise<PitchDraft> {
    await this.ensureProfile(organizationId, userId);
    let intake = await this.getIntake(organizationId, userId);
    let research: CompanyResearchReport | null = null;
    const requestedResearch = typeof input.research_report_id === "string" && input.research_report_id ? input.research_report_id : null;
    if (requestedResearch) {
      research = await this.getResearch(organizationId, requestedResearch);
    } else if (intake.selected_research_id) {
      try {
        research = await this.getResearch(organizationId, intake.selected_research_id);
      } catch {
        research = null;
      }
    }
    if (!research) research = await this.latestResearch(organizationId);
    if (!research) {
      const jobId = typeof input.sourced_job_id === "string" && input.sourced_job_id ? input.sourced_job_id : intake.selected_job_id;
      const latest = await this.latestRun(organizationId);
      if (jobId || latest?.jobs.length) {
        research = await this.researchJob(organizationId, userId, { sourced_job_id: jobId ?? latest!.jobs[0].id });
      } else {
        throw new TalentError("research_required", "Research a job first — pick one from your sourced jobs and I'll build the company report.", 409);
      }
    }
    intake = await this.getIntake(organizationId, userId);
    let talentReport = await this.latestReport(organizationId);
    if (!talentReport) {
      try {
        talentReport = await this.generateVerificationReport(organizationId, userId);
      } catch (error) {
        // Draft with no evidence basis rather than blocking on Vaultio; the pitch
        // labels gaps honestly and never claims unverified skills.
        console.warn("[xeera] pitch continuing without a verified report", error);
        talentReport = null;
      }
    }

    // Strict weekly rules: one pitch per company per week, hard cap of 10
    // pitch drafts per week, and a plain-language warning when going beyond
    // the week's 3 focus companies.
    const offset = await this.talentOffset(userId, input.timezone_offset_minutes);
    const now = new Date();
    const weekStart = weekStartFor(now, offset);
    const weeklyRows = await this.pitchesThisWeek(organizationId, weekStart, offset);
    const targetCompany = research.job.company?.trim().toLowerCase() ?? null;
    const targetTitle = research.job.title.trim().toLowerCase();
    const existingPitch = weeklyRows.find((row) => {
      const draft = parseJson<PitchDraft | null>(row.draft, null);
      if (!draft) return false;
      if (research.job.sourced_job_id && row.sourced_job_id === research.job.sourced_job_id) return true;
      if (targetCompany && draft.job.company && draft.job.company.trim().toLowerCase() === targetCompany) return true;
      return !targetCompany && draft.job.title.trim().toLowerCase() === targetTitle;
    });
    if (existingPitch) {
      // One pitch per company per week: hand back the existing draft instead
      // of creating a duplicate.
      return await this.getPitch(organizationId, existingPitch.id);
    }
    const pitchCount = weeklyRows.length;
    if (pitchCount >= WEEKLY_PITCH_CAP) {
      throw new TalentError(
        "weekly_pitch_limit",
        `You've hit this week's hard cap of ${WEEKLY_PITCH_CAP} pitch drafts. Xeera caps it at ${WEEKLY_PITCH_CAP} so every pitch stays researched and tailored — the cap resets Monday. ${FOCUS_PHILOSOPHY}`,
        429,
      );
    }
    const focusRow = await this.focusRowFor(organizationId, weekStart);
    const focusItems = focusRow ? (await this.focusItems(focusRow.id)).filter((item) => item.status !== "replaced") : [];
    const focusCompanies = focusItems.map((item) => ({ company: item.company, roleTitle: item.role_title }));
    const focusMatch = focusItems.find((item) => {
      if (research.job.sourced_job_id && item.sourced_job_id === research.job.sourced_job_id) return true;
      if (targetCompany && item.company && item.company.trim().toLowerCase() === targetCompany) return true;
      return !targetCompany && item.role_title.trim().toLowerCase() === targetTitle;
    }) ?? null;
    const nextCount = pitchCount + 1;
    const focusWarning = focusRow || nextCount > WEEKLY_FOCUS_SIZE
      ? focusWarningForPitch({
          company: research.job.company,
          roleTitle: research.job.title,
          focusCompanies,
          pitchCountThisWeek: nextCount,
          focusStatus: focusRow ? focusRow.status : "none",
        })
      : null;

    const focusPlan = focusMatch?.solution_plan ? parseJson<FocusSolutionPlan | null>(focusMatch.solution_plan, null) : null;
    const talentDirection = focusPlan?.refinements?.length ? focusPlan.refinements.join("; ") : null;
    const userRow = await this.db.get<{ display_name: string | null }>(`SELECT display_name FROM users WHERE id = ?`, userId);
    const talentName = talentReport?.talent.full_name?.trim() || userRow?.display_name?.trim() || "The candidate";
    const basePitch = buildPitchDraft({
      organizationId,
      userId,
      research,
      talentReport,
      intake,
      talentName,
      talentDirection,
    });
    // With a model configured, rewrite the email copy as a tailored pitch
    // grounded in the same evidence and citations; keep the deterministic
    // draft when no model is configured or the copy fails the grounding checks.
    const modelCopy = await writePitchWithModel({
      config: this.config,
      pitch: basePitch,
      research,
      talentReport,
      intake,
      talentName,
      talentDirection,
    });
    const pitch: PitchDraft = {
      ...(modelCopy ? applyPitchCopy(basePitch, modelCopy) : basePitch),
      focus_company: Boolean(focusMatch),
      weekly_pitch_count: nextCount,
      weekly_pitch_cap: WEEKLY_PITCH_CAP,
      focus_warning: focusWarning,
    };
    const timestamp = nowIso();
    await this.db.run(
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
    if (focusMatch) {
      await this.db.run(
        `UPDATE talent_focus_companies SET pitch_id = ?, updated_at = ? WHERE id = ? AND organization_id = ?`,
        pitch.id,
        timestamp,
        focusMatch.id,
        organizationId,
      );
    }
    await this.writeIntake(organizationId, {
      ...intake,
      selected_research_id: research.id,
      selected_job_id: research.job.sourced_job_id ?? intake.selected_job_id,
      selected_pitch_id: pitch.id,
    });
    await this.activity.record({
      organizationId,
      userId,
      kind: "talent.pitch_drafted",
      title: `Pitch draft ready — ${pitch.job.title}${pitch.job.company ? ` at ${pitch.job.company}` : ""}`,
      detail: "Draft ready — not sent by Xeera. Waiting for your approval before export.",
      status: "ok",
      refs: { pitch_id: pitch.id, research_report_id: research.id },
    });
    await this.refreshStep(organizationId, userId);
    return pitch;
  }

  /** Let the talent edit their own draft (subject/body) before approving. */
  async updatePitch(organizationId: string, userId: string, pitchId: string, input: { subject?: unknown; body?: unknown }): Promise<PitchDraft> {
    const row = await this.requirePitchRow(organizationId, pitchId);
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
    await this.db.transaction(async () => {
      await this.db.run(
        `UPDATE pitch_drafts SET status = 'draft', draft = ?, updated_at = ? WHERE id = ? AND organization_id = ?`,
        JSON.stringify(updated),
        timestamp,
        row.id,
        organizationId,
      );
      await this.ledger(organizationId, userId, "pitch.edited", row.id, "succeeded", {
        subject_changed: subject !== draft.subject,
        body_changed: body !== draft.body,
        delivery: "draft_ready_not_sent",
      });
    });
    await this.activity.record({
      organizationId,
      userId,
      kind: "talent.pitch_edited",
      title: "Pitch draft edited by the talent",
      detail: "Draft ready — not sent by Xeera. Waiting for approval before export.",
      status: "info",
      refs: { pitch_id: row.id },
    });
    await this.refreshStep(organizationId, userId);
    return await this.getPitch(organizationId, row.id);
  }

  async approvePitch(organizationId: string, userId: string, pitchId: string): Promise<PitchDraft> {
    const row = await this.requirePitchRow(organizationId, pitchId);
    if (row.status === "approved") return this.pitchView(row);
    const timestamp = nowIso();
    const draft = parseJson<PitchDraft>(row.draft, {} as PitchDraft);
    const updated: PitchDraft = { ...draft, status: "approved", approved_at: timestamp, approved_by: userId, feedback: null, updated_at: timestamp };
    await this.db.transaction(async () => {
      await this.db.run(
        `UPDATE pitch_drafts SET status = 'approved', draft = ?, updated_at = ? WHERE id = ? AND organization_id = ?`,
        JSON.stringify(updated),
        timestamp,
        row.id,
        organizationId,
      );
      await this.ledger(organizationId, userId, "pitch.approved", row.id, "succeeded", {
        research_report_id: row.research_report_id,
        delivery: "draft_ready_not_sent",
      });
    });
    await this.activity.record({
      organizationId,
      userId,
      kind: "talent.pitch_approved",
      title: "Pitch approved — draft ready, not sent by Xeera",
      detail: "The draft can now be copied, downloaded or opened in your own mail app. Xeera did not send anything.",
      status: "ok",
      refs: { pitch_id: row.id },
    });
    await this.refreshStep(organizationId, userId);
    return await this.getPitch(organizationId, row.id);
  }

  async requestPitchChanges(organizationId: string, userId: string, pitchId: string, feedback: unknown): Promise<PitchDraft> {
    const clean = typeof feedback === "string" ? feedback.trim().slice(0, 2000) : "";
    if (clean.length < 3) throw new TalentError("validation_error", "Tell Xeera what to change in the draft.", 400);
    const row = await this.requirePitchRow(organizationId, pitchId);
    const timestamp = nowIso();
    const draft = parseJson<PitchDraft>(row.draft, {} as PitchDraft);

    // Rework the email with the model from the same grounded inputs when one
    // is configured. If no model is available (or its copy fails the grounding
    // checks) the existing draft stays intact and the request is recorded so
    // the talent can edit it by hand.
    let reworked: PitchDraft | null = null;
    if (this.config.model.provider !== "deterministic" && row.research_report_id) {
      try {
        const research = await this.getResearch(organizationId, row.research_report_id);
        const intake = await this.getIntake(organizationId, userId);
        const talentReport = await this.latestReport(organizationId);
        const lastLine = [...draft.body.split(/\r?\n/)].reverse().map((line) => line.trim()).find(Boolean) ?? "";
        const talentName = talentReport?.talent.full_name?.trim() || lastLine || "there";
        const base = buildPitchDraft({
          id: draft.id,
          organizationId,
          userId,
          research,
          talentReport,
          intake,
          talentName,
          talentDirection: draft.talent_direction ?? null,
        });
        const copy = await writePitchWithModel({
          config: this.config,
          pitch: base,
          research,
          talentReport,
          intake,
          talentName,
          talentDirection: draft.talent_direction ?? null,
          previousDraft: { subject: draft.subject, body: stripProfileFooter(draft.body) },
          requestedChanges: clean,
        });
        if (copy) {
          const applied = applyPitchCopy(draft, copy);
          reworked = {
            ...applied,
            status: "draft",
            feedback: null,
            approved_at: null,
            approved_by: null,
            updated_at: timestamp,
          };
        }
      } catch (error) {
        console.warn("[xeera] pitch revision failed; keeping the existing draft:", error instanceof Error ? error.message : error);
      }
    }

    const updated: PitchDraft = reworked ?? {
      ...draft,
      status: "changes_requested",
      feedback: clean,
      approved_at: null,
      approved_by: null,
      updated_at: timestamp,
    };
    await this.db.transaction(async () => {
      await this.db.run(
        `UPDATE pitch_drafts SET status = ?, draft = ?, updated_at = ? WHERE id = ? AND organization_id = ?`,
        updated.status,
        JSON.stringify(updated),
        timestamp,
        row.id,
        organizationId,
      );
      await this.ledger(organizationId, userId, "pitch.changes_requested", row.id, "succeeded", {
        feedback_length: clean.length,
        revised: Boolean(reworked),
      });
    });
    await this.activity.record({
      organizationId,
      userId,
      kind: "talent.pitch_changes_requested",
      title: reworked ? "Pitch draft reworked with requested changes" : "Changes requested on pitch draft",
      detail: clean.slice(0, 300),
      status: "info",
      refs: { pitch_id: row.id },
    });
    return await this.getPitch(organizationId, row.id);
  }

  async exportPitch(organizationId: string, userId: string, pitchId: string, format: unknown): Promise<PitchExport> {
    const allowed: PitchExport["format"][] = ["text", "markdown", "json", "mailto"];
    if (typeof format !== "string" || !(allowed as string[]).includes(format)) {
      throw new TalentError("validation_error", `format must be one of: ${allowed.join(", ")}`, 400);
    }
    const pitch = await this.getPitch(organizationId, pitchId);
    if (pitch.status !== "approved") {
      throw new TalentError("pitch_not_approved", "Approve the pitch draft before exporting it. The approval gate is deliberate.", 409);
    }
    const exported = renderPitchExport(pitch, format as PitchExport["format"]);
    await this.ledger(organizationId, userId, "pitch.exported", pitch.id, "succeeded", {
      format,
      delivery: "draft_ready_not_sent",
      sent_by_xeera: false,
    });
    await this.activity.record({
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
  async getComputerSnapshot(organizationId: string, accountType: AccountType): Promise<ComputerSnapshot> {
    const count = async (sql: string) => (await this.db.get<{ count: number }>(sql, organizationId))?.count ?? 0;
    return {
      account_type: accountType,
      integration: await this.integrations.get(organizationId),
      counts: {
        conversations: await count(`SELECT COUNT(*) AS count FROM conversations WHERE organization_id = ?`),
        missions: await count(`SELECT COUNT(*) AS count FROM missions WHERE organization_id = ?`),
        pending_approvals: await count(`SELECT COUNT(*) AS count FROM approvals WHERE organization_id = ? AND status = 'pending'`),
        activity: await this.activity.count(organizationId),
        research_reports: await count(`SELECT COUNT(*) AS count FROM research_reports WHERE organization_id = ?`),
        pitches: await count(`SELECT COUNT(*) AS count FROM pitch_drafts WHERE organization_id = ?`),
        schedules: await count(`SELECT COUNT(*) AS count FROM schedules WHERE organization_id = ?`),
        sourced_jobs: await count(`SELECT COUNT(*) AS count FROM sourced_jobs WHERE organization_id = ?`),
      },
      activity: await this.activity.list(organizationId, 40),
      generated_at: nowIso(),
    };
  }

  private async ledger(organizationId: string, userId: string | null, action: string, targetId: string, status: string, evidence: Record<string, unknown>): Promise<void> {
    await this.db.run(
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
