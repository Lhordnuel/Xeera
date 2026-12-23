import { useEffect, useRef, useState, type ReactNode } from "react";
import type {
  ApprovalView,
  CompanyResearchReport,
  ConnectVaultioCard,
  ErrorCard,
  FindingView,
  IntakeProgressCard,
  JobScope,
  JobSourcingRun,
  JobsCard,
  MessageAction,
  ResearchQuestionsCard,
  SourcedJob,
  MissionProgressCard,
  MissionView,
  PitchDraft,
  PitchExport,
  ReportView,
  ScheduleCard,
  ScheduleView,
  TalentIntakeField,
  TalentVerificationReport,
  VerificationReportCard,
} from "../../shared/domain";
import { api, errorMessage } from "../api";
import { formatTime, formatWhen } from "../oauth";

export interface CardActions {
  busy: boolean;
  send: (payload: { content: string; action?: string; role_id?: string; job_id?: string; job_scope?: JobScope; research_report_id?: string }) => Promise<unknown>;
  connect: () => Promise<void>;
  openSettings: () => void;
  toast: (tone: "good" | "bad" | "info", message: string) => void;
  openReport: (missionId: string) => Promise<void>;
  openApprovals: () => Promise<void>;
  refreshMission: (missionId: string) => Promise<void>;
}

// ---------------------------------------------------------------------------
// Small shared bits
// ---------------------------------------------------------------------------
export function RichText({ text }: { text: string }) {
  const lines = text.split(/\r?\n/);
  return (
    <div className="rich">
      {lines.map((line, index) => {
        if (!line.trim()) return <div key={index} className="rich-gap" />;
        const parts = line.split(/(\*\*[^*]+\*\*)/g);
        return (
          <p key={index}>
            {parts.map((part, partIndex) =>
              part.startsWith("**") && part.endsWith("**") ? <strong key={partIndex}>{part.slice(2, -2)}</strong> : <span key={partIndex}>{part}</span>,
            )}
          </p>
        );
      })}
    </div>
  );
}

const STATUS_LABEL: Record<string, string> = {
  proven: "Proven",
  partial: "Partial",
  not_shown: "Not shown",
  not_assessed: "Not assessed",
  draft: "Draft",
  approved: "Approved",
  changes_requested: "Changes requested",
  pending: "Pending",
  not_started: "Starting",
  started: "Started",
  retrying: "Retrying",
  succeeded: "Done",
  executed: "Executed",
  rejected: "Rejected",
  expired: "Expired",
  queued: "Queued",
  running: "Running",
  completed: "Completed",
  blocked: "Blocked",
  failed: "Failed",
  cancelled: "Cancelled",
  active: "Active",
  paused: "Paused",
  reauthorization_required: "Reconnect needed",
  revoked: "Disconnected",
  error: "Error",
  awaiting_approval: "Awaiting approval",
};

const LIVE_STATUSES = new Set(["queued", "running", "started", "retrying", "not_started"]);

export function StatusPill({ status, label }: { status: string; label?: string }) {
  return (
    <span className={`pill pill-${status}${LIVE_STATUSES.has(status) ? " pill-live" : ""}`}>
      {label ?? STATUS_LABEL[status] ?? status.replace(/_/g, " ")}
    </span>
  );
}

function Stat({ value, label, tone }: { value: number; label: string; tone?: "good" | "warn" }) {
  return (
    <div className={`stat ${tone ? `stat-${tone}` : ""}`}>
      <b>{value}</b>
      <span>{label}</span>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Talent cards
// ---------------------------------------------------------------------------
const FIELD_LABEL: Record<TalentIntakeField, string> = {
  desired_role: "Desired role",
  locations: "Location & setup",
  seniority: "Seniority",
  skills: "Skills to lead with",
  preferences: "What matters most",
  compensation: "Compensation & timing",
};

export function IntakeProgressCardView({ card }: { card: IntakeProgressCard }) {
  return (
    <section className="card card-compact">
      <header className="card-head">
        <span className="card-kicker">Your search brief</span>
        <span className="card-meta">{card.answered} of {card.total} answered</span>
      </header>
      <div className="progress-track"><div className="progress-fill" style={{ width: `${Math.round((card.answered / Math.max(1, card.total)) * 100)}%` }} /></div>
      {card.answered > 0 ? (
        <dl className="intake-list">
          {(Object.keys(card.filled) as TalentIntakeField[]).map((field) => (
            <div key={field} className="intake-row">
              <dt>{FIELD_LABEL[field]}</dt>
              <dd>{card.filled[field]}</dd>
            </div>
          ))}
        </dl>
      ) : (
        <p className="muted small">Answer in your own words — I'll save each answer here.</p>
      )}
    </section>
  );
}

export function ConnectCardView({ card, actions }: { card: ConnectVaultioCard; actions: CardActions }) {
  const needsReconnect = card.status === "reauthorization_required" || card.status === "error";
  return (
    <section className="card card-connect">
      <div className="connect-row">
        <div>
          <div className="card-kicker">Vaultio connection</div>
          <p className="connect-title">{card.connected ? "Vaultio is connected" : needsReconnect ? "Reconnect your Vaultio account" : `Connect your Vaultio ${card.account_type === "talent" ? "talent account" : "organisation"}`}</p>
          <p className="muted small">
            {card.account_type === "talent"
              ? "Read-only access to your own profile, verified evidence and job matches. You approve it in Vaultio and come straight back here."
              : "Read access to roles, applicants, candidate profiles and verified evidence. You approve it in Vaultio and come straight back here."}
          </p>
        </div>
        <div className="connect-actions">
          {!card.connected && card.oauth_ready ? (
            <button type="button" className="btn btn-primary" disabled={actions.busy} onClick={() => void actions.connect()}>
              {needsReconnect ? "Reconnect Vaultio" : "Connect Vaultio"}
            </button>
          ) : null}
          {!card.connected ? (
            <button type="button" className="btn btn-ghost" onClick={actions.openSettings}>Paste a key instead</button>
          ) : (
            <button type="button" className="btn btn-ghost" onClick={actions.openSettings}>Connection settings</button>
          )}
        </div>
      </div>
    </section>
  );
}

export function VerificationReportCardView({ card, actions }: { card: VerificationReportCard; actions: CardActions }) {
  const report = card.report;
  const proven = report.verified_skills.filter((item) => item.status === "proven");
  const partial = report.verified_skills.filter((item) => item.status === "partial");
  return (
    <section className="card">
      <header className="card-head">
        <span className="card-kicker">Verified report · from Vaultio evidence</span>
        <span className="card-meta">{formatWhen(report.generated_at)}</span>
      </header>
      <div className="card-stats">
        <Stat value={proven.length} label="Proven" tone="good" />
        <Stat value={partial.length} label="Partial" tone="warn" />
        <Stat value={report.gaps.length} label="Gaps to verify" />
      </div>
      {report.verified_skills.length > 0 ? (
        <div className="card-block">
          <h4>Skills</h4>
          <ul className="skill-list">
            {report.verified_skills.map((item) => (
              <li key={item.skill}>
                <StatusPill status={item.status} />
                <div>
                  <div className="skill-name">{item.skill}</div>
                  <div className="skill-note">{item.summary}</div>
                </div>
              </li>
            ))}
          </ul>
        </div>
      ) : (
        <p className="muted small">Nothing is labelled proven yet — Vaultio has no verified evidence for your skills so far.</p>
      )}
      {report.gaps.length > 0 ? (
        <details className="card-block details">
          <summary><h4>Gaps to verify ({report.gaps.length})</h4></summary>
          <ul className="skill-list">
            {report.gaps.slice(0, 14).map((gap) => (
              <li key={gap.skill}>
                <StatusPill status={gap.status} />
                <div>
                  <div className="skill-name">{gap.skill}</div>
                  <div className="skill-note">{gap.note}</div>
                </div>
              </li>
            ))}
          </ul>
        </details>
      ) : null}
      {report.assessment_checks.length > 0 ? (
        <details className="card-block details">
          <summary><h4>Vaultio Verified assessments ({report.assessment_checks.length})</h4></summary>
          <ul className="plain-list">
            {report.assessment_checks.map((check) => (
              <li key={check.id}><b>{check.skill_names.join(", ") || "Assessment"}</b> — {check.summary}</li>
            ))}
          </ul>
        </details>
      ) : null}
      {report.online_presence ? (
        <div className="card-block">
          <h4>Online presence</h4>
          <p className="muted small">
            GitHub: {report.online_presence.github_connected
              ? `connected${report.online_presence.github_username ? ` (@${report.online_presence.github_username})` : ""}${report.online_presence.github_score != null ? ` · score ${report.online_presence.github_score}` : ""}`
              : "not connected"}
            {" · "}LinkedIn: {report.online_presence.linkedin_connected ? "connected" : "not connected"}
          </p>
        </div>
      ) : null}
      {report.verification_steps.length > 0 ? (
        <div className="card-block">
          <h4>Next verification steps</h4>
          <ul className="step-list">
            {report.verification_steps.map((step, index) => (
              <li key={index}>
                <div>
                  <div className="skill-name">{step.title}</div>
                  <div className="skill-note">{step.why}</div>
                </div>
                <a className="btn btn-ghost btn-sm" href={step.url} target="_blank" rel="noreferrer">{step.action_label} ↗</a>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {report.notices.length > 0 ? (
        <div className="card-block notices">
          {report.notices.map((notice, index) => <p key={index} className="muted small">{notice}</p>)}
        </div>
      ) : null}
      <div className="card-foot">
        <button type="button" className="btn btn-primary btn-sm" disabled={actions.busy} onClick={() => void actions.send({ content: "Find jobs", action: "source_jobs" })}>Find jobs</button>
        <button type="button" className="btn btn-ghost btn-sm" disabled={actions.busy} onClick={() => void actions.send({ content: "Refresh my report", action: "refresh_evidence" })}>Refresh report</button>
      </div>
    </section>
  );
}

function jobSourceLabel(source: string): string {
  if (source === "vaultio_match") return "Vaultio match";
  if (source === "vaultio_external_cache") return "Vaultio cache";
  return "Web · unverified";
}

function jobBoardLabel(job: SourcedJob): string {
  if (job.source === "web_search") return job.board ? `${job.board} · unverified` : job.source_label;
  return jobSourceLabel(job.source);
}

function jobSourceClass(source: string): string {
  if (source === "vaultio_match") return "pill-proven";
  if (source === "vaultio_external_cache") return "pill-partial";
  return "pill-neutral";
}

export function JobsCardView({ card, actions }: { card: JobsCard; actions: CardActions }) {
  const run: JobSourcingRun = card.run;
  const metaParts = [
    run.scope === "web" ? `Top ${run.jobs.length} fit` : `${run.jobs.length} hand-picked`,
    run.scope === "vaultio" ? "Vaultio only" : null,
    run.scope === "web" ? "Across the net" : null,
    run.scope === "vaultio" || run.scope === "all" ? `${run.vaultio_match_count} Vaultio · ${run.vaultio_external_count} cached` : null,
    run.scope === "web" || run.scope === "all" ? `${run.web_count} board/web` : null,
  ].filter(Boolean);
  return (
    <section className="card">
      <header className="card-head">
        <span className="card-kicker">Shortlisted jobs</span>
        <span className="card-meta">{metaParts.join(" · ")}</span>
      </header>
      {run.web_message ? <p className="muted small card-note">{run.web_message}</p> : null}
      {run.jobs.length === 0 ? (
        <p className="muted small">
          No jobs came back from {run.scope === "vaultio" ? "your Vaultio jobs" : run.scope === "web" ? "job boards and the web" : "Vaultio or the job boards"}. Try the other source or update your search brief.
        </p>
      ) : null}
      <ul className="job-list">
        {run.jobs.map((job) => (
          <li key={job.id} className="job-item">
            <div className="job-top">
              <div>
                <div className="job-title">{job.title}</div>
                <div className="muted small">{[job.company, job.location, job.salary, job.job_type].filter(Boolean).join(" · ") || job.source_label}</div>
              </div>
              <div className="job-badges">
                {typeof job.fit_score === "number" ? <span className="pill pill-neutral">Fit {job.fit_score}</span> : null}
                <span className={`pill ${jobSourceClass(job.source)}`}>{jobBoardLabel(job)}</span>
              </div>
            </div>
            {job.match_reasons.length ? <p className="small muted">Why it made the cut: {job.match_reasons.slice(0, 3).join(" · ")}</p> : null}
            {job.snippet ? <p className="small job-snippet">{job.snippet}</p> : null}
            <p className="muted small">{job.caveat}</p>
            <div className="job-actions">
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={actions.busy}
                onClick={() => void actions.send({ content: `Research ${job.title}`, action: "research_job", job_id: job.id })}
              >
                Research company
              </button>
              {job.url ? <a className="btn btn-ghost btn-sm" href={job.url} target="_blank" rel="noreferrer">Open listing ↗</a> : null}
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** Allow only http(s) links from scraped/provider data; never javascript:/data: URLs. */
export function safeExternalUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url, typeof window !== "undefined" ? window.location.origin : "https://xeera.local");
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.toString() : null;
  } catch {
    return null;
  }
}

export function ResearchCardView({ card, actions }: { card: { type: "company_research"; report: CompanyResearchReport }; actions: CardActions }) {
  const [report, setReport] = useState<CompanyResearchReport>(card.report);
  useEffect(() => {
    let cancelled = false;
    api.get<CompanyResearchReport>(`/api/talent/research/${card.report.id}`)
      .then((fresh) => { if (!cancelled) setReport(fresh); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [card.report.id]);
  useEffect(() => {
    const onUpdated = (event: Event) => {
      const detail = (event as CustomEvent<CompanyResearchReport>).detail;
      if (detail?.id === card.report.id) setReport(detail);
    };
    window.addEventListener("xeera:research-updated", onUpdated);
    return () => window.removeEventListener("xeera:research-updated", onUpdated);
  }, [card.report.id]);
  const citeNumber = new Map(report.citations.map((citation, index) => [citation.id, index + 1]));
  const webLabel = report.web_research_status === "completed"
    ? `Web research via ${report.search_provider}`
    : report.web_research_status === "not_configured"
      ? "Web research not configured"
      : `Web research: ${report.web_research_status.replace(/_/g, " ")}`;
  const needs = report.solution_angle.job_needs.filter((need) => need && need.text?.trim());
  const painPoints = report.solution_angle.customer_pain_points ?? [];
  const evidence = report.solution_angle.evidence_basis;
  const strongEvidence = evidence.filter((item) => item.status === "proven" || item.status === "partial");
  const otherEvidence = evidence.filter((item) => item.status !== "proven" && item.status !== "partial");
  return (
    <section className="card research-card">
      <header className="card-head">
        <span className="card-kicker">Company research</span>
        <span className="card-meta">{webLabel}</span>
      </header>
      <div className="card-heading">
        <h3 className="card-title">{report.job.title}{report.job.company ? ` · ${report.job.company}` : ""}</h3>
        <p className="muted small">{[report.job.location, report.job.source?.replace(/_/g, " ")].filter(Boolean).join(" · ")}</p>
      </div>

      <div className="card-block angle">
        <h4>Your angle</h4>
        <p>{report.solution_angle.summary}</p>
      </div>

      {needs.length > 0 ? (
        <div className="card-block">
          <h4>What the role needs</h4>
          <ul className="need-list">
            {needs.slice(0, 4).map((need, index) => {
              const quote = need.quote?.trim() ?? "";
              const showQuote = quote.length >= 20 && quote.length <= 260 && quote.toLowerCase() !== need.text.trim().toLowerCase();
              return (
                <li key={index}>
                  <span className="need-text">{need.text}</span>
                  {showQuote ? (
                    <span className="need-quote">“{quote}” <span className="cite-ref">[{citeNumber.get(need.citation_id) ?? "?"}]</span></span>
                  ) : (
                    <span className="cite-ref">[{citeNumber.get(need.citation_id) ?? "?"}]</span>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}

      {painPoints.length > 0 ? (
        <div className="card-block">
          <h4>Customer pain points (cited)</h4>
          <ul className="claim-list">
            {painPoints.slice(0, 3).map((pain) => (
              <li key={pain.id}>
                <span>“{pain.quote}”</span>
                <span className="cite-refs">
                  <span className="muted small">{pain.source === "customer_review" ? "customer review" : "community"}</span>
                  <span className="cite-ref">[{citeNumber.get(pain.citation_id) ?? "?"}]</span>
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {strongEvidence.length > 0 ? (
        <div className="card-block">
          <h4>Your evidence</h4>
          <ul className="skill-list compact">
            {strongEvidence.map((item) => (
              <li key={item.skill}>
                <StatusPill status={item.status} />
                <div>
                  <div className="skill-name">{item.skill}</div>
                  <div className="skill-note">{item.note}</div>
                </div>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      <details className="card-block details">
        <summary>
          <h4>Sources &amp; research details</h4>
          <span className="details-meta">{report.citations.length} source{report.citations.length === 1 ? "" : "s"}</span>
        </summary>
        <div className="grounding-body">
          {otherEvidence.length > 0 ? (
            <div className="card-block">
              <h4>Not yet verified</h4>
              <ul className="skill-list compact">
                {otherEvidence.map((item) => (
                  <li key={item.skill}>
                    <StatusPill status={item.status} />
                    <div>
                      <div className="skill-name">{item.skill}</div>
                      <div className="skill-note">{item.note}</div>
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          {report.sections.map((section, sectionIndex) => (
            <div key={sectionIndex} className="card-block">
              <h4>{section.heading}</h4>
              <ul className="claim-list">
                {section.claims.map((claim) => (
                  <li key={claim.id}>
                    <span>{claim.text}</span>
                    <span className="cite-refs">
                      {claim.citation_ids.map((id) => <span key={id} className="cite-ref">[{citeNumber.get(id) ?? "?"}]</span>)}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          ))}

          {report.enrichment ? (
            <div className="card-block">
              <h4>Company profile &amp; suggested contacts{report.enrichment.providers_used.length > 0 ? ` · via ${report.enrichment.providers_used.join(", ")}` : ""}</h4>
              {report.enrichment.company ? (
                <ul className="plain-list">
                  {report.enrichment.company.name ? <li><b>{report.enrichment.company.name}</b>{report.enrichment.company.domain ? ` · ${report.enrichment.company.domain}` : ""}</li> : null}
                  {report.enrichment.company.industry ? <li>Industry: {report.enrichment.company.industry}</li> : null}
                  {report.enrichment.company.employee_count ? <li>Employees: {report.enrichment.company.employee_count}</li> : null}
                  {report.enrichment.company.founded_year ? <li>Founded: {report.enrichment.company.founded_year}</li> : null}
                  {report.enrichment.company.headquarters ? <li>Headquarters: {report.enrichment.company.headquarters}</li> : null}
                  {report.enrichment.company.description ? <li>{report.enrichment.company.description}</li> : null}
                  {report.enrichment.company.website || report.enrichment.company.linkedin_url ? (
                    <li>
                      {report.enrichment.company.website ? <a href={report.enrichment.company.website} target="_blank" rel="noreferrer">Website</a> : null}
                      {report.enrichment.company.website && report.enrichment.company.linkedin_url ? " · " : ""}
                      {report.enrichment.company.linkedin_url ? <a href={report.enrichment.company.linkedin_url} target="_blank" rel="noreferrer">LinkedIn</a> : null}
                    </li>
                  ) : null}
                  {report.enrichment.company.sources.map((source, index) => (
                    <li key={index} className="muted small">
                      Source: {source.provider}
                      {source.url ? <> · <a href={source.url} target="_blank" rel="noreferrer">{source.url}</a></> : null} · fetched {formatWhen(source.fetched_at)}
                    </li>
                  ))}
                </ul>
              ) : null}
              {(report.enrichment.decision_makers ?? []).length > 0 ? (
                <div className="card-block">
                  <h4>Top people to pitch</h4>
                  <ul className="claim-list">
                    {(report.enrichment.decision_makers ?? []).map((contact, index) => (
                      <li key={index}>
                        <span>
                          <b>{contact.name ?? "Unnamed contact"}</b>
                          {contact.role ? ` — ${contact.role}` : ""}
                          {contact.email ? <> · {contact.email}</> : contact.linkedin_url ? <> · <a href={contact.linkedin_url} target="_blank" rel="noreferrer">profile</a></> : null}
                          <div className="muted small">{contact.caveat}</div>
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
              {report.enrichment.contacts.length > 0 ? (
                <ul className="claim-list">
                  {report.enrichment.contacts.map((contact, index) => (
                    <li key={index}>
                      <span>
                        <b>{contact.name ?? "Unnamed contact"}</b>
                        {contact.role ? ` — ${contact.role}` : ""}
                        {contact.company ? ` · ${contact.company}` : ""}
                        {contact.email ? <> · {contact.email} <em>({contact.email_status}{contact.email_confidence !== null ? `, ${contact.email_confidence}%` : ""})</em></> : " · no email found"}
                        {contact.linkedin_url ? <> · <a href={contact.linkedin_url} target="_blank" rel="noreferrer">profile</a></> : null}
                        <div className="muted small">{contact.caveat}</div>
                      </span>
                    </li>
                  ))}
                </ul>
              ) : null}
              {report.enrichment.notices.map((notice, index) => <p key={index} className="muted small">{notice}</p>)}
              <p className="muted small">{report.enrichment.disclosure}</p>
            </div>
          ) : null}

          {report.citations.length > 0 ? (
            <div className="card-block">
              <h4>Citations ({report.citations.length})</h4>
              <ol className="citation-list">
                {report.citations.map((citation) => (
                  <li key={citation.id}>
                    <a href={citation.url} target="_blank" rel="noreferrer">{citation.title ?? citation.url}</a>
                    <blockquote>“{citation.quote}”</blockquote>
                    <div className="muted small">{citation.url} · fetched {formatWhen(citation.fetched_at)}</div>
                  </li>
                ))}
              </ol>
            </div>
          ) : null}

          {report.unknowns.length > 0 ? (
            <div className="card-block">
              <h4>Not verified / unknowns</h4>
              <ul className="plain-list">{report.unknowns.map((item, index) => <li key={index}>{item}</li>)}</ul>
            </div>
          ) : null}

          {report.solution_angle.cautions.length > 0 ? (
            <div className="card-block">
              <h4>Caveats</h4>
              <ul className="plain-list">{report.solution_angle.cautions.map((item, index) => <li key={index}>{item}</li>)}</ul>
            </div>
          ) : null}

          {report.notices.length > 0 ? (
            <div className="card-block notices">{report.notices.map((notice, index) => <p key={index} className="muted small">{notice}</p>)}</div>
          ) : null}

          <p className="muted small disclosure">{report.disclosure}</p>
        </div>
      </details>

      <div className="card-foot">
        {report.candidate_questions?.length && report.candidate_questions_skipped !== true && !report.candidate_questions.some((question) => question.answer?.trim()) ? (
          <span className="muted small">Answer or skip the questions below — then Xeera will draft the pitch around your approach.</span>
        ) : (
          <button type="button" className="btn btn-primary btn-sm" disabled={actions.busy} onClick={() => void actions.send({ content: "Draft my pitch", action: "draft_pitch", research_report_id: report.id })}>Draft my pitch</button>
        )}
      </div>
    </section>
  );
}

/**
 * Xeera's questions to the candidate about how they would solve the cited
 * company problems. Answers are saved to the research report and fed into the
 * pitch draft; the candidate can also skip straight to the pitch.
 */
export function ResearchQuestionsCardView({ card, actions }: { card: ResearchQuestionsCard; actions: CardActions }) {
  const [report, setReport] = useState<CompanyResearchReport>(card.research);
  const [answers, setAnswers] = useState<Record<string, string>>(() => {
    const initial: Record<string, string> = {};
    for (const question of card.research.candidate_questions ?? []) initial[question.id] = question.answer ?? "";
    return initial;
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedNote, setSavedNote] = useState<string | null>(null);
  const dirtyRef = useRef(false);

  useEffect(() => {
    let cancelled = false;
    api.get<CompanyResearchReport>(`/api/talent/research/${card.research.id}`).then((fresh) => {
      if (cancelled) return;
      setReport(fresh);
      if (!dirtyRef.current) {
        const next: Record<string, string> = {};
        for (const question of fresh.candidate_questions ?? []) next[question.id] = question.answer ?? "";
        setAnswers(next);
      }
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [card.research.id]);

  const questions = (report.candidate_questions ?? []).filter((question) => question.question?.trim());
  if (!questions.length) return null;
  const skipped = report.candidate_questions_skipped === true;
  const citeNumber = new Map(report.citations.map((citation, index) => [citation.id, index + 1]));
  const answeredCount = questions.filter((question) => (answers[question.id] ?? "").trim().length > 0).length;
  const hasUnsaved = questions.some((question) => (answers[question.id] ?? "").trim() !== (question.answer ?? "").trim());
  const disabled = busy || actions.busy;
  const canSave = !disabled && !skipped && hasUnsaved && answeredCount > 0;

  function setAnswer(questionId: string, value: string) {
    dirtyRef.current = true;
    setSavedNote(null);
    setAnswers((prev) => ({ ...prev, [questionId]: value }));
  }

  async function save() {
    if (!canSave) return;
    setBusy(true);
    setError(null);
    try {
      const updated = await api.post<CompanyResearchReport>(`/api/talent/research/${report.id}/answers`, { answers });
      setReport(updated);
      dirtyRef.current = false;
      const next: Record<string, string> = {};
      for (const question of updated.candidate_questions ?? []) next[question.id] = question.answer ?? "";
      setAnswers(next);
      window.dispatchEvent(new CustomEvent("xeera:research-updated", { detail: updated }));
      setSavedNote("Saved — I'll use your answers when I draft the pitch.");
      actions.toast("good", "Answers saved.");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function skip() {
    setBusy(true);
    setError(null);
    try {
      const updated = await api.post<CompanyResearchReport>(`/api/talent/research/${report.id}/answers`, { skipped: true });
      setReport(updated);
      dirtyRef.current = false;
      window.dispatchEvent(new CustomEvent("xeera:research-updated", { detail: updated }));
      actions.toast("info", "Questions skipped — drafting your pitch from the cited research.");
      await actions.send({ content: "Draft my pitch", action: "draft_pitch", research_report_id: updated.id });
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function draft() {
    if (busy || actions.busy) return;
    // Never draft from stale saved answers when the user has typed unsaved ones.
    if (!skipped && hasUnsaved && answeredCount > 0) {
      setBusy(true);
      setError(null);
      try {
        const updated = await api.post<CompanyResearchReport>(`/api/talent/research/${report.id}/answers`, { answers });
        setReport(updated);
        dirtyRef.current = false;
        const next: Record<string, string> = {};
        for (const question of updated.candidate_questions ?? []) next[question.id] = question.answer ?? "";
        setAnswers(next);
        window.dispatchEvent(new CustomEvent("xeera:research-updated", { detail: updated }));
        actions.toast("good", "Answers saved — drafting your pitch.");
        await actions.send({ content: "Draft my pitch", action: "draft_pitch", research_report_id: updated.id });
      } catch (err) {
        setError(errorMessage(err));
      } finally {
        setBusy(false);
      }
      return;
    }
    void actions.send({ content: "Draft my pitch", action: "draft_pitch", research_report_id: report.id });
  }

  return (
    <section className="card questions-card">
      <header className="card-head">
        <span className="card-kicker">Before your pitch</span>
        <span className="card-meta">{answeredCount}/{questions.length} answered</span>
      </header>
      <div className="card-heading">
        <h3 className="card-title">How would you solve this company's problems?</h3>
        <p className="muted small">
          Your answers are your own proposed approach. Xeera uses them when writing the pitch — they are not treated as new verified evidence.
        </p>
      </div>

      {skipped ? (
        <p className="muted small">You skipped these questions — the pitch relies on the listing and cited research.</p>
      ) : (
        <div className="questions-list">
          {questions.map((question) => (
            <label key={question.id} className="question-field">
              <span className="question-text">{question.question}</span>
              <span className="muted small">
                {question.why}
                {question.citation_id && citeNumber.has(question.citation_id) ? ` · source [${citeNumber.get(question.citation_id)}]` : ""}
              </span>
              <textarea
                className="question-input"
                value={answers[question.id] ?? ""}
                onChange={(event) => setAnswer(question.id, event.target.value)}
                placeholder="Your approach in a sentence or two…"
                rows={2}
                maxLength={1200}
                disabled={disabled}
              />
            </label>
          ))}
        </div>
      )}

      {error ? <p className="error-text small">{error}</p> : null}
      {savedNote ? <p className="muted small">{savedNote}</p> : null}

      <div className="card-foot question-actions">
        {!skipped ? (
          <>
            <button type="button" className="btn btn-primary btn-sm" disabled={!canSave} onClick={() => void save()}>
              {busy ? "Saving…" : "Save answers"}
            </button>
            <button type="button" className="btn btn-ghost btn-sm" disabled={disabled} onClick={() => void skip()}>
              Skip &amp; draft my pitch
            </button>
          </>
        ) : null}
        {skipped || answeredCount > 0 ? (
          <button type="button" className="btn btn-ghost btn-sm" disabled={disabled} onClick={() => void draft()}>
            {!skipped && hasUnsaved && answeredCount > 0 ? "Save & draft my pitch" : "Draft my pitch"}
          </button>
        ) : null}
      </div>
    </section>
  );
}

export function PitchCardView({ pitch: initialPitch, actions }: { pitch: PitchDraft; actions: CardActions }) {
  const [pitch, setPitch] = useState<PitchDraft>(initialPitch);
  const [feedback, setFeedback] = useState("");
  const [changesOpen, setChangesOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [editSubject, setEditSubject] = useState(initialPitch.subject);
  const [editBody, setEditBody] = useState(initialPitch.body);

  useEffect(() => {
    setPitch(initialPitch);
    setError(null);
  }, [initialPitch.id, initialPitch.status, initialPitch.updated_at]);

  const approved = pitch.status === "approved";
  const canApprove = pitch.status === "draft" || pitch.status === "changes_requested";
  const recipientDrafts = pitch.recipient_drafts ?? [];
  const hasGrounding = pitch.evidence_used.length > 0 || pitch.citations_used.length > 0 || pitch.caveats.length > 0;

  function startEditing() {
    setEditSubject(pitch.subject);
    setEditBody(pitch.body);
    setError(null);
    setEditing(true);
  }

  async function saveEdit() {
    setBusy(true); setError(null);
    try {
      const updated = await api.patch<PitchDraft>(`/api/talent/pitches/${pitch.id}`, { subject: editSubject, body: editBody });
      setPitch(updated);
      setEditing(false);
      actions.toast("info", "Draft saved — still not sent by Xeera.");
    } catch (err) { setError(errorMessage(err)); } finally { setBusy(false); }
  }

  async function approve() {
    setBusy(true); setError(null);
    try {
      const updated = await api.post<PitchDraft>(`/api/talent/pitches/${pitch.id}/approve`, {});
      setPitch(updated);
      actions.toast("good", "Approved — draft ready, not sent by Xeera.");
    } catch (err) { setError(errorMessage(err)); } finally { setBusy(false); }
  }

  async function requestChanges() {
    if (feedback.trim().length < 3) { setError("Tell Xeera what to change first."); return; }
    setBusy(true); setError(null);
    try {
      const updated = await api.post<PitchDraft>(`/api/talent/pitches/${pitch.id}/request-changes`, { feedback: feedback.trim() });
      const reworked = updated.body !== pitch.body || updated.subject !== pitch.subject;
      setPitch(updated);
      setFeedback("");
      setChangesOpen(false);
      actions.toast("info", reworked ? "Draft reworked — still not sent by Xeera." : "Changes noted. The draft is still not sent by Xeera.");
    } catch (err) { setError(errorMessage(err)); } finally { setBusy(false); }
  }

  async function copyDraft() {
    try {
      await navigator.clipboard.writeText(`Subject: ${pitch.subject}\n\n${pitch.body}`);
      actions.toast("good", "Copied to clipboard.");
    } catch {
      actions.toast("bad", "Couldn't access the clipboard in this browser.");
    }
  }

  async function copyRecipientDraft(subject: string, body: string) {
    try {
      await navigator.clipboard.writeText(`Subject: ${subject}\n\n${body}`);
      actions.toast("good", "Recipient draft copied. Still not sent by Xeera.");
    } catch {
      actions.toast("bad", "Couldn't access the clipboard in this browser.");
    }
  }

  async function download(format: "text" | "markdown") {
    setBusy(true); setError(null);
    try {
      const exported = await api.get<PitchExport>(`/api/talent/pitches/${pitch.id}/export?format=${format}`);
      const blob = new Blob([exported.content], { type: format === "markdown" ? "text/markdown;charset=utf-8" : "text/plain;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = exported.filename;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      // Revoke later: Safari/Firefox can abort an immediate revoke.
      window.setTimeout(() => URL.revokeObjectURL(url), 1500);
      actions.toast("good", `Downloaded ${exported.filename}. Not sent by Xeera.`);
    } catch (err) { setError(errorMessage(err)); } finally { setBusy(false); }
  }

  async function openMailApp() {
    setBusy(true); setError(null);
    try {
      const exported = await api.get<PitchExport>(`/api/talent/pitches/${pitch.id}/export?format=mailto`);
      if (exported.mailto_url) window.location.href = exported.mailto_url;
    } catch (err) { setError(errorMessage(err)); } finally { setBusy(false); }
  }

  return (
    <section className="card pitch-card">
      <header className="card-head">
        <span className="card-kicker">Pitch draft</span>
        <StatusPill status={pitch.status} />
      </header>

      {pitch.problem || pitch.approach ? (
        <div className="pitch-brief">
          {pitch.problem ? (
            <div className="pitch-brief-item">
              <span className="pitch-brief-label">The problem</span>
              <p>{pitch.problem}</p>
            </div>
          ) : null}
          {pitch.approach ? (
            <div className="pitch-brief-item">
              <span className="pitch-brief-label">Your angle</span>
              <p>{pitch.approach}</p>
            </div>
          ) : null}
        </div>
      ) : null}

      {editing ? (
        <div className="pitch-approve">
          <label className="field">
            <span>Subject</span>
            <input className="input" value={editSubject} disabled={busy} onChange={(event) => setEditSubject(event.target.value)} />
          </label>
          <label className="field">
            <span>Body</span>
            <textarea className="input" rows={12} value={editBody} disabled={busy} onChange={(event) => setEditBody(event.target.value)} />
          </label>
          <div className="pitch-actions">
            <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => void saveEdit()}>Save draft</button>
            <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => { setEditing(false); setError(null); }}>Cancel</button>
          </div>
        </div>
      ) : (
        <div className="pitch-email">
          <div className="pitch-email-head">
            <span className="pitch-email-label">Subject</span>
            <span className="pitch-subject">{pitch.subject}</span>
          </div>
          <div className="pitch-body">{pitch.body}</div>
        </div>
      )}

      {pitch.attachment ? (
        <div className={`pitch-attachment${pitch.attachment.url ? "" : " pitch-attachment-missing"}`}>
          <div className="pitch-attachment-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M21.44 11.05 12.25 20.24a6 6 0 0 1-8.49-8.49l8.57-8.57a4 4 0 0 1 5.66 5.66l-8.58 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48" />
            </svg>
          </div>
          <div className="pitch-attachment-body">
            <div className="pitch-attachment-title">
              <span>Attached · {pitch.attachment.label}</span>
              {pitch.attachment.url ? (
                <a href={pitch.attachment.url} target="_blank" rel="noreferrer">View profile ↗</a>
              ) : (
                <span className="muted small">No public link yet</span>
              )}
            </div>
            <div className="pitch-attachment-name">
              {pitch.attachment.name ?? "Candidate"}{pitch.attachment.headline ? ` — ${pitch.attachment.headline}` : ""}
            </div>
            {pitch.attachment.verified_skills.length || pitch.attachment.partial_skills.length ? (
              <div className="pitch-attachment-skills">
                {pitch.attachment.verified_skills.slice(0, 4).map((item) => (
                  <span key={item.skill} className="attach-skill attach-skill-verified">
                    {item.skill}{item.score !== null ? ` · ${item.score}/100${item.grade ? ` ${item.grade}` : ""}` : ""}
                  </span>
                ))}
                {pitch.attachment.partial_skills.slice(0, 3).map((skill) => (
                  <span key={skill} className="attach-skill attach-skill-partial">{skill} · partial</span>
                ))}
              </div>
            ) : null}
            {!pitch.attachment.url && pitch.attachment.note ? (
              <div className="pitch-attachment-hint">{pitch.attachment.note}</div>
            ) : null}
          </div>
        </div>
      ) : null}

      <p className="pitch-note">{pitch.delivery_note}</p>
      {pitch.status === "changes_requested" && pitch.feedback ? (
        <p className="pitch-feedback">Requested changes: “{pitch.feedback}”</p>
      ) : null}
      {error ? <div className="inline-error">{error}</div> : null}

      {canApprove && !editing ? (
        changesOpen ? (
          <div className="pitch-changes">
            <textarea
              className="input"
              rows={2}
              placeholder="What should Xeera change? e.g. shorter, lead with the integration work…"
              value={feedback}
              onChange={(event) => setFeedback(event.target.value)}
              disabled={busy}
            />
            <div className="pitch-actions">
              <button type="button" className="btn btn-primary btn-sm" disabled={busy || feedback.trim().length < 3} onClick={() => void requestChanges()}>Update draft</button>
              <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => { setChangesOpen(false); setError(null); }}>Cancel</button>
            </div>
          </div>
        ) : (
          <div className="pitch-actions">
            <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void approve()}>Approve draft</button>
            <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={startEditing}>Edit</button>
            <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => setChangesOpen(true)}>Ask Xeera to rework</button>
          </div>
        )
      ) : null}

      {approved ? (
        <div className="pitch-export">
          <div className="pitch-actions">
            <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => void copyDraft()}>Copy email</button>
            <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => void openMailApp()}>Open in mail app ↗</button>
          </div>
          <div className="pitch-export-links">
            <button type="button" className="link-btn" disabled={busy} onClick={() => void download("text")}>Download .txt</button>
            <button type="button" className="link-btn" disabled={busy} onClick={() => void download("markdown")}>Download .md</button>
          </div>
          <p className="muted small">Approved {formatWhen(pitch.approved_at)}. Xeera still hasn't sent anything — sending is up to you.</p>
        </div>
      ) : null}

      {hasGrounding ? (
        <details className="card-block details">
          <summary>
            <h4>Why this is grounded</h4>
            <span className="details-meta">{pitch.citations_used.length} source{pitch.citations_used.length === 1 ? "" : "s"}</span>
          </summary>
          <div className="grounding-body">
            {pitch.evidence_used.length > 0 ? (
              <div className="card-block">
                <h4>Evidence used</h4>
                <ul className="skill-list compact">
                  {pitch.evidence_used.map((item) => (
                    <li key={item.skill}>
                      <StatusPill status={item.status} />
                      <div>
                        <div className="skill-name">{item.skill}</div>
                        <div className="skill-note">{item.note}</div>
                      </div>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}

            {pitch.citations_used.length > 0 ? (
              <div className="card-block">
                <h4>Sources ({pitch.citations_used.length})</h4>
                <ol className="citation-list">
                  {pitch.citations_used.map((citation) => (
                    <li key={citation.id}>
                      <a href={citation.url} target="_blank" rel="noreferrer">{citation.title ?? citation.url}</a>
                      <blockquote>“{citation.quote}”</blockquote>
                      <div className="muted small">{citation.url} · fetched {formatWhen(citation.fetched_at)}</div>
                    </li>
                  ))}
                </ol>
              </div>
            ) : null}

            {pitch.caveats.length > 0 ? (
              <div className="card-block">
                <h4>Before you send</h4>
                <ul className="plain-list">{pitch.caveats.map((caveat, index) => <li key={index}>{caveat}</li>)}</ul>
              </div>
            ) : null}
          </div>
        </details>
      ) : null}

      {recipientDrafts.length > 0 ? (
        <details className="card-block details">
          <summary>
            <h4>Suggested contacts &amp; personalised drafts ({recipientDrafts.length})</h4>
          </summary>
          <div className="grounding-body">
            <ul className="recipient-list">
              {recipientDrafts.map((draft, index) => (
                <li key={index}>
                  <div className="recipient-head">
                    <div>
                      <b>{draft.recipient.name ?? "Unnamed contact"}</b>
                      {draft.recipient.role ? <span className="muted"> — {draft.recipient.role}</span> : null}
                      <div className="muted small">
                        {draft.recipient.email ?? (draft.recipient.linkedin_url && safeExternalUrl(draft.recipient.linkedin_url) ? <a href={safeExternalUrl(draft.recipient.linkedin_url)!} target="_blank" rel="noreferrer">profile</a> : "No public email found")}
                      </div>
                    </div>
                    <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => void copyRecipientDraft(draft.subject, draft.body)}>Copy draft</button>
                  </div>
                  <details className="recipient-draft-preview">
                    <summary className="muted small">Preview draft</summary>
                    <p className="muted small"><b>Subject:</b> {draft.subject}</p>
                    <pre className="recipient-draft-body">{draft.body}</pre>
                  </details>
                  <div className="muted small">{draft.recipient.caveat}</div>
                </li>
              ))}
            </ul>
          </div>
        </details>
      ) : null}
    </section>
  );
}

export function ScheduleCardView({ card }: { card: ScheduleCard }) {
  const schedule: ScheduleView = card.schedule;
  return (
    <section className="card card-compact">
      <header className="card-head">
        <span className="card-kicker">Schedule</span>
        <StatusPill status={schedule.status} />
      </header>
      <div className="skill-name">{schedule.title}</div>
      <p className="muted small">“{schedule.prompt}”</p>
      <p className="muted small">Next run: {formatWhen(schedule.next_run_at)} · {schedule.cadence}</p>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Recruiter cards: mission, report, approvals (all inline in chat)
// ---------------------------------------------------------------------------
export function MissionStatusCardView({ mission, actions }: { mission: MissionView; actions: CardActions }) {
  const { completed, total } = mission.progress;
  const pct = total && total > 0 ? Math.round((completed / total) * 100) : null;
  return (
    <section className="card card-compact">
      <header className="card-head">
        <span className="card-kicker">Screening mission</span>
        <StatusPill status={mission.status} />
      </header>
      <div className="skill-name">{mission.role_title ?? "Role screening"}</div>
      <p className="muted small">{mission.progress.label}{total ? ` · ${completed} of ${total}` : ""}</p>
      <div className="progress-track"><div className={`progress-fill ${["queued", "running"].includes(mission.status) ? "progress-live" : ""} ${mission.status === "failed" || mission.status === "blocked" ? "progress-bad" : ""}`} style={{ width: pct === null ? "35%" : `${pct}%` }} /></div>
      {mission.error ? <div className="inline-error">{mission.error.message}{mission.error.recovery ? ` ${mission.error.recovery}` : ""}</div> : null}
      <div className="card-foot">
        {mission.status === "completed" && mission.report_id ? (
          <button type="button" className="btn btn-primary btn-sm" onClick={() => void actions.openReport(mission.id)}>Open report</button>
        ) : null}
        {["queued", "running", "awaiting_approval", "failed", "blocked"].includes(mission.status) ? (
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => void actions.refreshMission(mission.id)}>Refresh status</button>
        ) : null}
        {["failed", "blocked", "cancelled", "completed"].includes(mission.status) && mission.report_id ? (
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => void actions.openApprovals()}>Approvals</button>
        ) : null}
      </div>
    </section>
  );
}

export function MissionProgressCardView({ card, actions }: { card: MissionProgressCard; actions: CardActions }) {
  return (
    <section className="card card-compact">
      <header className="card-head">
        <span className="card-kicker">Screening mission</span>
        <StatusPill status={card.status} />
      </header>
      <div className="skill-name">{card.role_title ?? "Role screening"}</div>
      <p className="muted small">{card.phase_label}</p>
      <div className="progress-track">
        <div className={`progress-fill${card.status === "queued" || card.status === "running" ? " progress-live" : ""}`} style={{ width: card.progress.total ? `${Math.round((card.progress.completed / Math.max(1, card.progress.total)) * 100)}%` : "35%" }} />
      </div>
      <div className="card-foot">
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => void actions.refreshMission(card.mission_id)}>Refresh status</button>
        {card.report_ready || card.status === "completed" ? (
          <button type="button" className="btn btn-primary btn-sm" onClick={() => void actions.openReport(card.mission_id)}>Open report</button>
        ) : null}
      </div>
    </section>
  );
}

function FindingRow({ finding, actions, missionId, existing }: { finding: FindingView; actions: CardActions; missionId: string; existing: ApprovalView | undefined }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function prepareInvitation() {
    setBusy(true); setError(null);
    try {
      await api.post<ApprovalView>(`/api/missions/${missionId}/approvals`, { candidate_id: finding.candidate_id });
      actions.toast("info", "Invitation prepared — approve it in the approvals card, with candidate consent.");
      await actions.openApprovals();
    } catch (err) { setError(errorMessage(err)); } finally { setBusy(false); }
  }

  return (
    <li className="finding">
      <div className="finding-top">
        <div>
          <div className="skill-name">{finding.candidate_name}</div>
          <div className="muted small">{finding.priority_explanation}</div>
        </div>
        <StatusPill status={finding.evidence_status} />
      </div>
      <details className="details">
        <summary className="muted small">Skills, evidence and review notes</summary>
        <ul className="skill-list">
          {finding.skills.map((skill) => (
            <li key={skill.skill}>
              <StatusPill status={skill.status} />
              <div>
                <div className="skill-name">{skill.skill}</div>
                <div className="skill-note">{skill.rationale}</div>
              </div>
            </li>
          ))}
        </ul>
        {finding.uncertainty_notes.length > 0 ? <ul className="plain-list small">{finding.uncertainty_notes.map((note, index) => <li key={index}>{note}</li>)}</ul> : null}
        {finding.untrusted_content_flags.length > 0 ? <div className="inline-warn">Untrusted content ignored: {finding.untrusted_content_flags.join(" · ")}</div> : null}
        {finding.suggested_next_step ? <p className="muted small">{finding.suggested_next_step}</p> : null}
      </details>
      {error ? <div className="inline-error">{error}</div> : null}
      <div className="finding-actions">
        {existing ? (
          <span className="muted small">
            Invitation: <StatusPill status={existing.status} /> {existing.execution_status.replace(/_/g, " ")}
            {existing.result?.email_sent ? ` · emailed to ${existing.result.recipient_masked}` : ""}
          </span>
        ) : (
          <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => void prepareInvitation()}>Prepare invitation</button>
        )}
      </div>
    </li>
  );
}

export function ReportPanelView({ mission, report, approvals, actions }: { mission: MissionView; report: ReportView | null; approvals: ApprovalView[]; actions: CardActions }) {
  if (!report) {
    return (
      <section className="card card-compact">
        <header className="card-head"><span className="card-kicker">Screening report</span><StatusPill status={mission.status} /></header>
        <p className="muted small">{mission.status === "completed" ? "The report could not be loaded." : `Not ready yet — ${mission.progress.label}.`}</p>
      </section>
    );
  }
  const counts = report.summary.label_counts;
  return (
    <section className="card">
      <header className="card-head">
        <span className="card-kicker">Screening report · {report.summary.role.title}</span>
        <span className="card-meta">{formatWhen(report.generated_at)}</span>
      </header>
      <div className="card-stats">
        <Stat value={counts.proven} label="Proven" tone="good" />
        <Stat value={counts.partial} label="Partial" tone="warn" />
        <Stat value={counts.not_shown} label="Not shown" />
        <Stat value={counts.not_assessed} label="Not assessed" />
      </div>
      <p className="small">{report.summary.narrative}</p>
      <p className="muted small">{report.summary.reviewed} of {report.summary.total_applicants} applicants reviewed. Labels describe evidence only — Xeera never rejects or contacts anyone.</p>
      <details className="card-block details">
        <summary><h4>Findings ({report.findings.length})</h4></summary>
        <ul className="finding-list">
          {report.findings.map((finding) => (
            <FindingRow
              key={finding.id}
              finding={finding}
              actions={actions}
              missionId={mission.id}
              existing={approvals.find((approval) => approval.action_payload.candidate_id === finding.candidate_id)}
            />
          ))}
        </ul>
      </details>
      <div className="card-foot">
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => void actions.openApprovals()}>Open approvals</button>
      </div>
    </section>
  );
}

function approvalExecutionLabel(approval: ApprovalView): string {
  const followUp = approval.action_type === "assessment_follow_up";
  const role = approval.action_type === "role_post" || approval.action_type === "role_update";
  if (approval.status === "rejected") return followUp ? "Rejected - nothing was sent" : role ? "Rejected - the role was not changed" : "Rejected - not executed";
  if (approval.status === "pending") return "Awaiting your decision";
  if (approval.status === "executed" && approval.execution_status === "succeeded") {
    if (role) return approval.result?.operation === "created" ? "Role posted and verified" : "Role updated and verified";
    if (followUp) {
      const count = approval.result?.sent_count ?? 0;
      return count > 0 ? `Follow-up${count === 1 ? "" : "s"} sent to ${count} candidate${count === 1 ? "" : "s"}` : "Nothing was sent";
    }
    if (approval.result?.email_sent) return `Invite emailed to ${approval.result.recipient_masked ?? "the candidate"} - link verified`;
    if (approval.result?.email_sent === false) return "Link created and verified - email not sent";
    return "Link created and verified";
  }
  if (approval.execution_status === "failed") return role ? "Execution failed - unverified" : approval.result?.invite_url ? "Link verified - email not sent" : "Execution failed - unverified";
  if (approval.execution_status === "blocked") return "Execution blocked";
  return approval.execution_status.replace(/_/g, " ");
}

function formatRoleValue(value: unknown): string {
  if (value === null || value === undefined || value === "") return "none";
  if (Array.isArray(value)) return value.length ? value.join(", ") : "none";
  if (typeof value === "boolean") return value ? "yes" : "no";
  return String(value);
}

function roleFieldLines(role: ApprovalView["action_payload"]["role"]): string[] {
  const source = (role ?? {}) as Record<string, unknown>;
  const fields: Array<[string, string]> = [
    ["title", "Title"],
    ["description", "Description"],
    ["required_skills", "Skills"],
    ["location", "Location"],
    ["is_remote", "Remote"],
    ["job_type", "Job type"],
    ["experience_level", "Experience"],
    ["role_domain", "Domain"],
    ["budget", "Budget"],
    ["deadline", "Deadline"],
    ["benefits", "Benefits"],
    ["application_instructions", "Application instructions"],
    ["status", "Status"],
  ];
  return fields.filter(([key]) => source[key] !== undefined).map(([key, label]) => `${label}: ${formatRoleValue(source[key])}`);
}

const FOLLOW_UP_SKIP_LABELS: Record<string, string> = {
  already_completed: "already completed the assessment",
  followed_up_recently: "followed up recently",
};

export function ApprovalCardView({ approval: initial, actions, onUpdated }: { approval: ApprovalView; actions: CardActions; onUpdated?: (approval: ApprovalView) => void }) {
  const [approval, setApproval] = useState(initial);
  const [consent, setConsent] = useState(false);
  const [basis, setBasis] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => { setApproval(initial); }, [initial.id, initial.status, initial.execution_status, initial.updated_at]);

  // While Vaultio execution is in flight, poll the approval until it reaches a terminal state.
  useEffect(() => {
    const inFlight = approval.status === "approved" && ["not_started", "queued", "started", "retrying"].includes(approval.execution_status);
    if (!inFlight) return;
    let cancelled = false;
    const timer = window.setInterval(async () => {
      try {
        const list = await api.get<ApprovalView[]>("/api/approvals");
        const fresh = list.find((item) => item.id === approval.id);
        if (cancelled || !fresh) return;
        setApproval(fresh);
        onUpdated?.(fresh);
      } catch { /* transient - keep polling */ }
    }, 1500);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [approval.id, approval.status, approval.execution_status, onUpdated]);

  async function act(run: () => Promise<ApprovalView>) {
    setBusy(true); setError(null);
    try {
      const updated = await run();
      setApproval(updated);
      onUpdated?.(updated);
      actions.toast("good", approvalExecutionLabel(updated));
    } catch (err) { setError(errorMessage(err)); } finally { setBusy(false); }
  }

  async function copyLink() {
    const link = approval.result?.invite_url;
    if (!link) return;
    try { await navigator.clipboard.writeText(link); setCopied(true); setTimeout(() => setCopied(false), 2000); } catch { actions.toast("bad", "Couldn't copy the link."); }
  }

  const isFollowUp = approval.action_type === "assessment_follow_up";
  const isRole = approval.action_type === "role_post" || approval.action_type === "role_update";
  const payload = approval.action_payload;
  const candidates = Array.isArray(payload.candidates) ? payload.candidates : [];
  const followUps = approval.result?.follow_ups;
  const roleLines = roleFieldLines(payload.role);
  const roleChanges = payload.changes ? Object.entries(payload.changes) : [];

  return (
    <section className="card card-compact">
      <header className="card-head">
        <span className="card-kicker">
          {isRole ? (approval.action_type === "role_post" ? "New role posting" : "Role update") : isFollowUp ? "Assessment follow-ups" : "Assessment invitation"} · {payload.role_title}
        </span>
        <StatusPill status={approval.status} />
      </header>

      {isRole ? (
        <>
          <div className="skill-name">{payload.role_title ?? "Role"}</div>
          <p className="muted small">
            {approval.status === "pending"
              ? approval.action_type === "role_post"
                ? "After you approve, Vaultio posts this role as open. Nothing is posted until you approve."
                : "After you approve, Vaultio applies this exact change. Nothing is changed until you approve."
              : approvalExecutionLabel(approval)}
          </p>
          {approval.action_type === "role_update" && roleChanges.length > 0 ? (
            <ul className="plain-list small">
              {roleChanges.map(([field, change]) => (
                <li key={field}>
                  <strong>{field.replace(/_/g, " ")}</strong>: {change.previous_known === false ? "not shown" : formatRoleValue(change.from)} → {formatRoleValue(change.to)}
                </li>
              ))}
            </ul>
          ) : roleLines.length > 0 ? (
            <ul className="plain-list small">
              {roleLines.map((line) => <li key={line}>{line}</li>)}
            </ul>
          ) : null}
          {approval.result?.role_id ? (
            <p className="muted small">
              Role {approval.result.operation === "created" ? "posted" : "updated"} · status {approval.result.status ?? "open"} · id {approval.result.role_id}
              {approval.result.verified ? " · verified in Vaultio" : ""}
            </p>
          ) : null}
        </>
      ) : isFollowUp ? (
        <>
          <div className="skill-name">{candidates.length} candidate{candidates.length === 1 ? "" : "s"} without a completed assessment</div>
          <p className="muted small">{approvalExecutionLabel(approval)}</p>
          <ul className="plain-list small">
            {candidates.map((candidate) => (
              <li key={candidate.candidate_id}><strong>{candidate.candidate_name}</strong></li>
            ))}
          </ul>
          <p className="muted small">Reminders go only to candidates who were invited after recorded consent and haven't completed the assessment yet.</p>
        </>
      ) : (
        <>
          <div className="skill-name">{payload.candidate_name}</div>
          <p className="muted small">
            {approval.status === "pending"
              ? "After you approve and confirm consent, Vaultio creates the link and emails the candidate."
              : approvalExecutionLabel(approval)}
          </p>
        </>
      )}

      {approval.status === "pending" && isRole ? (
        <>
          <input
            className="input"
            placeholder="Optional note for the audit ledger"
            value={note}
            disabled={busy}
            onChange={(event) => setNote(event.target.value)}
          />
          {error ? <div className="inline-error">{error}</div> : null}
          <div className="pitch-actions">
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={busy}
              onClick={() => void act(() => api.post<ApprovalView>(`/api/approvals/${approval.id}/approve`, { note: note.trim() || undefined }))}
            >
              {approval.action_type === "role_post" ? "Approve & post role" : "Approve & update role"}
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={busy}
              onClick={() => void act(() => api.post<ApprovalView>(`/api/approvals/${approval.id}/reject`, {}))}
            >
              Reject
            </button>
          </div>
        </>
      ) : null}

      {approval.status === "pending" && !isFollowUp && !isRole ? (
        <>
          <label className="consent-check">
            <input type="checkbox" checked={consent} disabled={busy} onChange={(event) => setConsent(event.target.checked)} />
            <span>{payload.consent_text}</span>
          </label>
          <input
            className="input"
            placeholder="How consent was recorded (e.g. call on 16 Dec)"
            value={basis}
            disabled={busy}
            onChange={(event) => setBasis(event.target.value)}
          />
          {error ? <div className="inline-error">{error}</div> : null}
          <div className="pitch-actions">
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={busy || !consent || basis.trim().length < 3}
              onClick={() => void act(() => api.post<ApprovalView>(`/api/approvals/${approval.id}/approve`, { consent_confirmed: true, consent_basis: basis.trim() }))}
            >
              Approve, create &amp; email invite
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={busy}
              onClick={() => void act(() => api.post<ApprovalView>(`/api/approvals/${approval.id}/reject`, {}))}
            >
              Reject
            </button>
          </div>
        </>
      ) : null}

      {approval.status === "pending" && isFollowUp ? (
        <>
          <input
            className="input"
            placeholder="Optional note for the audit ledger"
            value={note}
            disabled={busy}
            onChange={(event) => setNote(event.target.value)}
          />
          {error ? <div className="inline-error">{error}</div> : null}
          <div className="pitch-actions">
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={busy}
              onClick={() => void act(() => api.post<ApprovalView>(`/api/approvals/${approval.id}/approve`, { note: note.trim() || undefined }))}
            >
              Approve &amp; send follow-ups
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={busy}
              onClick={() => void act(() => api.post<ApprovalView>(`/api/approvals/${approval.id}/reject`, {}))}
            >
              Reject
            </button>
          </div>
        </>
      ) : null}

      {!isFollowUp && approval.result?.invite_url && (approval.status === "executed" || approval.execution_status === "failed") ? (
        <div className="approval-result">
          <a href={approval.result.invite_url} target="_blank" rel="noreferrer" className="invite-link">{approval.result.invite_url}</a>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => void copyLink()}>{copied ? "Copied" : "Copy link"}</button>
        </div>
      ) : null}
      {!isFollowUp && approval.result?.email_sent === true ? (
        <p className="muted small">
          Emailed to {approval.result.recipient_masked}
          {approval.result.email_sent_at ? ` · ${formatWhen(approval.result.email_sent_at)}` : ""}
        </p>
      ) : null}
      {!isFollowUp && approval.result?.email_sent === false && approval.result?.invite_url ? (
        <div className="inline-warn">
          The link is verified, but the email wasn't sent{approval.result.email_error ? `: ${approval.result.email_error}` : "."}
        </div>
      ) : null}

      {isFollowUp && approval.status === "executed" && followUps ? (
        <div className="approval-result" style={{ flexDirection: "column", alignItems: "stretch" }}>
          {followUps.sent.length > 0 ? (
            <ul className="plain-list small">
              {followUps.sent.map((item) => (
                <li key={item.candidate_id}><strong>{item.candidate_name}</strong> — emailed {item.recipient_masked} · {formatWhen(item.sent_at)}</li>
              ))}
            </ul>
          ) : null}
          {followUps.skipped.length > 0 ? (
            <p className="muted small">
              Skipped: {followUps.skipped.map((item) => `${item.candidate_name} (${FOLLOW_UP_SKIP_LABELS[item.reason] ?? item.reason.replace(/_/g, " ")})`).join(", ")}
            </p>
          ) : null}
          {followUps.failed.length > 0 ? (
            <div className="inline-error">Couldn't email: {followUps.failed.map((item) => `${item.candidate_name} (${item.reason})`).join("; ")}</div>
          ) : null}
        </div>
      ) : null}

      {["approved", "executed"].includes(approval.status) && approval.execution_status !== "succeeded" ? (
        <div className="card-foot" aria-busy={!approval.execution_error}>
          {approval.execution_error ? (
            <div className="inline-error">{approval.execution_error}</div>
          ) : (
            <p className="working-inline muted small" role="status" aria-live="polite">
              <span className="spinner spinner-sm" aria-hidden="true" />
              <span>{isFollowUp ? "Sending follow-ups" : "Working on the invitation"}</span>
              <span className="working-ellipsis" aria-hidden="true"><i>.</i><i>.</i><i>.</i></span>
              <StatusPill status={approval.execution_status} />
            </p>
          )}
          {["failed", "blocked"].includes(approval.execution_status) ? (
            <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => void act(() => api.post<ApprovalView>(`/api/approvals/${approval.id}/retry`, {}))}>
              Retry
            </button>
          ) : null}
        </div>
      ) : null}

      {approval.status === "rejected" ? <p className="muted small">{isFollowUp ? "No follow-ups were sent." : isRole ? "Nothing was created or changed." : "Nothing was created or sent."}</p> : null}
      {approval.consent ? <p className="muted small">{isFollowUp || isRole ? "Approval note" : "Consent recorded"}: “{approval.consent.basis}” · {formatWhen(approval.consent.confirmed_at)}</p> : null}
    </section>
  );
}

export function NoticeCardView({ card }: { card: ErrorCard }) {
  return (
    <section className={`card card-compact notice-${card.tone}`}>
      <div className="skill-name">{card.title}</div>
      <p className="muted small">{card.detail}</p>
    </section>
  );
}

export function ActionsRow({ actions, onAction, busy }: { actions: MessageAction[]; onAction: (action: MessageAction) => void; busy: boolean }) {
  if (!actions.length) return null;
  return (
    <div className="msg-actions">
      {actions.map((action, index) => (
        <button key={index} type="button" className="chip" disabled={busy} onClick={() => onAction(action)}>
          {action.label}
        </button>
      ))}
    </div>
  );
}

export function InlineMessageTime({ iso }: { iso: string }) {
  return <span className="msg-time">{formatTime(iso)}</span>;
}

export function Spinner({ label }: { label?: string }): ReactNode {
  return <span className="spinner-wrap"><span className="spinner" />{label ? <span className="muted small">{label}</span> : null}</span>;
}
