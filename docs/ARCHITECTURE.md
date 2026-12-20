# Architecture

Xeera is one TypeScript package with three runtime pieces:

- a **Hono HTTP API** (`src/server/app.ts`) that serves `/api/*` and, after a
  build, the React UI from `dist/`;
- an **in-process worker** (`src/server/worker/worker.ts`) started with the API
  unless `XEERA_WORKER_ENABLED=false`; it drives the durable outbox (missions,
  approvals) and ticks due schedules;
- a **SQLite database** through Node's built-in `node:sqlite`
  (`src/server/db.ts`). `migrations/0001_xeera_schema.sql` and
  `migrations/0002_xeera_talent.sql` are the PostgreSQL/RLS equivalents for
  production.

There is one user-facing agent identity. Background workers are execution
infrastructure, not separate personas; every tool call and every consequential
action is attributed in the ledger. Workspaces are either `company` (recruiter
screening) or `talent` (personal job-search partner); both use the same chat
surface.

```
 Browser (React SPA: Chat + Settings, Vaultio-branded)
        |
        v
 Hono API  ── session cookie ──► auth.ts (user, active workspace + account_type)
        |
        ├──► ChatService ──┬─ company ─► MissionService ──┐ enqueue mission.run
        │                  └─ talent ──► TalentService     │
        │                                  │                │
        ├──► ApprovalService ──consent gate─┴► outbox_events┤ enqueue approval.execute
        │                                                   v
        │                                            OutboxWorker (in-process)
        │                                               ├─ missions.run()
        │                                               ├─ approvals.execute()
        │                                               └─ schedules.runDue()
        │                                                      │
        └──► ToolExecutor (policy + scopes + audit + idempotency) ◄┘
                         │
                         v
              VaultioClient ──Bearer key (+ X-Organization-Id for company)──► Vaultio API
              Research providers (Tavily/Brave/Serper) + safe page fetcher ──► public web
```

## Services (`src/server/context.ts`)

| Service | Responsibility |
| --- | --- |
| `IntegrationStore` | connect / verify / revoke Vaultio (company or talent keys), OAuth PKCE state + token exchange, encrypt/decrypt the API key |
| `MissionService` | create, cancel, resume and run screening missions; checkpointed orchestration; report persistence |
| `ApprovalService` | prepare, approve, reject, retry and execute consent-gated invitations, follow-ups and approval-gated role postings/updates; verify the external outcome |
| `ChatService` | interpret recruiter and talent messages, create missions, run the talent flow, dedupe client message IDs, write assistant replies with inline cards |
| `TalentService` | intake, verified report from Vaultio talent evidence, job sourcing, cited company research, pitch drafts/approval/export, computer snapshot |
| `ActivityLog` | append-only activity feed ("Xeera's computer") for every meaningful action |
| `ScheduleService` | user schedules (CRUD, next-run computation, due runs through the chat orchestration) |
| `OutboxWorker` | claim due outbox events atomically, dispatch handlers, retry with backoff, record exhaustion; tick schedules |
| `ToolExecutor` | run a registered tool after policy, scope and input-schema validation; persist `tool_executions` and ledger entries |

## Vaultio connection

1. The user connects in **Settings**: either **Connect Vaultio** (OAuth-style
   consent: Xeera creates a one-time state row with a PKCE S256 challenge and
   redirects to Vaultio's consent page; Vaultio redirects back with a one-time
   code; Xeera exchanges it at `/oauth/token` with the stored verifier and
   receives a freshly issued, scoped key) or by pasting a scoped key from
   Vaultio → Settings → API access. Base URLs require HTTPS (HTTP only for
   loopback during local development).
2. Xeera calls `GET /me` live. The key's account type must match the workspace
   (`company` ↔ organisation key, `talent` ↔ talent key) and it must carry every
   required scope for that type (company: `roles:read`, `applicants:read`,
   `candidates:read`, `evidence:read`; talent: `talent:profile:read`,
   `talent:evidence:read`, `talent:jobs:read`). `assessment:invite` and
   `roles:write` are optional and only needed to prepare/execute invitations
   (and follow-ups) and role postings/updates respectively.
3. The key is encrypted with AES-256-GCM (`v1.<iv>.<tag>.<ciphertext>`, base64url).
   The integration row stores `credential_ref`, `account_type` and a
   fingerprint; ciphertext lives in `integration_secrets`. Neither the API nor
   the UI ever returns it.
4. `verify` re-checks `/me`. A 401 marks the integration
   `reauthorization_required`, which blocks missions, chat screening, talent
   reads and pending approvals until the user reconnects.
5. Revoking deletes the secret row and marks the integration `revoked`.

The Vaultio HTTP client (`src/server/vaultio/client.ts`) sends `Authorization:
Bearer <key>` and, for organisation keys only, `X-Organization-Id` (resolved
from `/me`). Talent keys are scoped by Vaultio itself and never send an
organisation header. It enforces a timeout, retries transient failures (network
errors, 429, 5xx) with exponential backoff, and parses the response envelope
`{ data, pagination?, request_id? }`. Zod schemas reject unfamiliar payloads
(`VaultioSchemaError` → 502) instead of writing unverified state.

## Typed tool registry and policy

`src/server/agent/registry.ts` declares every tool the agent can call with its
Zod input schema, required Vaultio scopes and risk class.

| Tool | Scope | Risk |
| --- | --- | --- |
| `vaultio.me` | — | read |
| `vaultio.list_roles` | `roles:read` | read |
| `vaultio.get_role` | `roles:read` | read |
| `vaultio.list_applicants` | `applicants:read` | read |
| `vaultio.get_candidate` | `candidates:read` | read |
| `vaultio.get_evidence` | `evidence:read` | read |
| `vaultio.get_assessment_results` | `evidence:read` | read |
| `vaultio.get_invitation` | `roles:read` | read |
| `vaultio.create_invitation` | `assessment:invite` | **write** |
| `vaultio.send_invitation_email` | `assessment:invite` | **write** |
| `vaultio.send_follow_up` | `assessment:invite` | **write** |
| `vaultio.create_role` | `roles:write` | **write** |
| `vaultio.update_role` | `roles:write` | **write** |
| `vaultio.talent_profile` | `talent:profile:read` | read |
| `vaultio.talent_evidence` | `talent:evidence:read` | read |
| `vaultio.talent_job_matches` | `talent:jobs:read` | read |

`src/server/agent/policy.ts` is deterministic server-side code that decides
whether a call may proceed:

- the tool must exist and input must pass its schema;
- the connection must be usable (active, decryptable, not revoked or requiring
  reauthorization) and hold the required scope;
- **read** tools run without approval;
- **write** tools refuse to run without an approval context: invitation tools
  need an approval ID, a candidate ID, a role ID, `consentConfirmed === true`
  and a non-empty `consentBasis`; follow-ups trust the original invitation's
  recorded consent; role tools need the matching approval kind (`role_post` /
  `role_update`) and `payloadHash` equal to `hashJson(parsed tool input)` so the
  mutation is byte-for-byte what the human approved.

`ToolExecutor` records every attempt in `tool_executions` under an idempotency
key and appends `tool_call` / `tool_result` ledger entries (redacting the API
key if it ever appears in an error). Re-running with the same key and input
returns the stored result instead of calling Vaultio again.

## Screening mission lifecycle

1. **Create.** `POST /api/missions` or a chat message creates a mission with
   status `queued`, persists objective/input (`{ role_id }`), and enqueues one
   `mission.run` outbox event with dedupe key `mission.run:<missionId>`. An
   `Idempotency-Key` header on `POST /api/missions` returns the existing mission.
2. **Run.** The worker calls `MissionService.run(missionId)`:
   - load and lock the mission; skip terminal states;
   - ensure the integration is usable (otherwise mark `blocked` with recovery
     guidance and publish the event without retrying blindly);
   - **fetch role** via `vaultio.get_role` (checkpointed);
   - **list applicants** via `vaultio.list_applicants`, following `pagination.next_cursor`
     until exhausted or capped by `SCREENING_MAX_APPLICANTS` / `SCREENING_MAX_PAGES`.
     Each page is checkpointed (`apps`, `pages`, `cursor`, `applicantsComplete`,
     `truncated`) so a resumed run never re-reads a page it already stored;
   - **per applicant**: `vaultio.get_candidate` and `vaultio.get_evidence` (with
     `role_id`), checkpointing each completed candidate result;
   - **evaluate** with the deterministic evaluator;
   - **persist** `candidate_refs` (minimal evidence snapshot only: item count,
     label counts, sources, timestamps — never cover letters, CVs or raw evidence
     text), `screening_reports`, and `screening_findings` in one transaction;
   - mark the mission `completed` with coverage and summary; append
     `report.created` and `mission.completed`; update chat with the result.
3. **Partial coverage is explicit.** If the applicant cap or page cap is hit, the
   mission still completes with `data_coverage.truncated = true` and
   `unreviewed` counts listed; it never claims all applicants were reviewed.
4. **Cancellation.** Cancelling a queued mission marks it `cancelled`; when the
   worker later claims the event it does nothing and publishes it.
5. **Resume.** `POST /api/missions/:id/resume` is allowed for `failed` or
   `blocked` missions. It clears the error, re-queues, and the run continues from
   its checkpoint. Completed missions cannot be resumed (409).

### Progress and failure language

Mission `progress.phase` moves through `queued` → `loading_role` →
`listing_applicants` → `reviewing_applicants` → `writing_report` → `completed`,
or to `retrying`, `blocked`, `failed`, `cancelled`. Labels are written so the UI
never claims more than is known: retrying says work is waiting to retry; blocked
says what to do; exhausted says the mission is **not complete**. A mission only
checks `report_id` and `completed` after the report transaction commits.

### Checkpoint format

`missions.checkpoint` is JSON:

```json
{
  "role": { "id": "…", "title": "…", "required_skills": ["…"] },
  "applicants": [{ "id": "…", "role_id": "…", "candidate_id": "…", "status": "…" }],
  "cursor": "off_10",
  "pages": 1,
  "truncated": false,
  "applicantsComplete": false,
  "results": {
    "<candidate_id>": {
      "applicant": {},
      "profile": {},
      "evidence": {},
      "error": null
    }
  }
}
```

`results` holds retrieved profile and evidence data for evaluating the report;
candidates already in `results` are skipped on resume. The checkpoint is cleared
from the mission when the run completes. Long-term Xeera storage is references
and snapshots, not a candidate database.

If a candidate's `GET /candidates/:id` or evidence call returns 404, the
candidate is recorded with `error: "candidate_not_found"` and appears in the
report as unreviewed/limited coverage and in `data_coverage.applicants_failed`
— missing data never turns into a negative claim.

## Evidence evaluation (`src/server/screening/evaluator.ts`)

Requirements come from the Vaultio role's `required_skills`. A small alias table
(`src/shared/skills.ts`) matches case- and punctuation-insensitive skill names
and common synonyms. Vaultio evidence items are normalised before evaluation:

| Vaultio evidence | Normalised status |
| --- | --- |
| assessment-sourced item with `supports` relation (or explicit `proven`) | `proven` |
| other supporting/partial relations, non-assessment work evidence, `contradicts` (below-bar result or contradicting graph row) | `partial` |
| claimed/expected skill with no supporting evidence | `not_assessed` |
| nothing in the records | `not_shown` |

Per requirement, the strongest matching status wins in the order
`proven` > `partial` > `not_assessed` (evidence item) > `not_assessed` (claimed
only in profile) > `not_shown`. A profile claim without evidence is never
upgraded; a `contradicts` relation becomes `partial` with a rationale that says
it is gap evidence, not proof of inability and not a rejection.

For each candidate:

- `review_priority` = `(3×proven + 1×partial) / (3×requirements) × 100`,
  rounded to 1 decimal. It is a review-ordering signal, explicitly **not** a
  hiring probability.
- `confidence` = `(proven + 0.5×partial) / requirements`, rounded to 3 decimals,
  with a coverage label.
- `evidence_status` for the candidate: `proven` only when every requirement is
  proven; `partial` when any is proven or partial; otherwise `not_assessed` if
  any is not assessed; otherwise `not_shown` (or `not_assessed` if the role has
  no explicit skills).
- `human_review_required` is always `true`.
- `uncertainty_notes` explain missing evidence, partial coverage, profile-only
  claims, in-progress assessments and that Xeera does not make hiring decisions.
- `suggested_next_step` may suggest a Vaultio assessment where gaps matter, and
  states that candidate consent and recruiter approval are required before any
  invitation.
- `untrusted_content_flags` record prompt-injection patterns found in candidate
  text (cover letter, bio, profile skills), e.g. instruction override, score
  manipulation, tool requests. Flagged text is ignored as instructions and
  never copied into the report.

Findings are ordered by `review_priority DESC, candidate_name ASC`.

### Optional narrative model

Labels, rationale, ranking and next steps are always deterministic. If
`MODEL_PROVIDER` is not `deterministic`, `src/server/model/narrative.ts` sends
only aggregate counts, role title and required skills (never candidate text) to
an OpenAI-compatible endpoint with a timeout, trying the configured primary
(Fireworks/Nexus) first and the optional DeepSeek fallback second. The reply
must be JSON matching `{ narrative: string ≤ 1200 chars }`; it is checked
against a decision-language guard that rejects recommendations, imperatives
such as "shortlist" or "reject", and similar wording. If every configured
endpoint fails, errors, times out or returns rejected output, Xeera raises a
`ModelUnavailableError` (HTTP 503 `model_unavailable`) and the mission retries
— it never substitutes a scripted narrative. The report records which model
path was used. `MODEL_PROVIDER=deterministic` is an explicit offline/test mode
only.

## Approval and invitation flow

1. **Prepare.** `POST /api/missions/:id/approvals` with `{ candidate_id }` and
   optional `custom_message`, `deadline_at`. Requires a completed report,
   the candidate to be present in that report, and the connection to hold
   `assessment:invite`. It creates one `pending` approval with
   `execution_status: not_started`, an idempotency key
   `xeera-approval-<approvalId>`, and announces in chat that nothing has been
   sent. Repeat requests return the same approval.
2. **Decide.** `POST /api/approvals/:id/approve` requires
   `{ consent_confirmed: true, consent_basis: <3–500 chars> }`; otherwise 422
   `consent_required` (or 400 validation). On success the decision, consent
   attestation and timestamp are stored, status becomes `approved`,
   `execution_status: queued`, and one `approval.execute` outbox event is
   written **before** any dispatch. `reject` records the decision without any
   external call. Only `pending` approvals can be decided.
3. **Execute.** The worker calls `ApprovalService.execute(approvalId)`:
   - re-check the connection and scope; if unusable, mark `execution_status:
     blocked` with recovery instructions and stop (outbox event published, not
     retried into the void);
   - `POST /assessment-invitations` with the same `Idempotency-Key` on every
     attempt and the recorded consent `{ confirmed, basis }`;
   - verify with `GET /assessment-invitations/:id` that the ID exists, matches
     the role, is active, and has an http(s) URL;
   - only then store `result` (invitation ID, URL, verification timestamp,
     delivery note), set `status: executed`, `execution_status: succeeded`,
     write the ledger action `invitation.created_and_verified` and post the
     result in chat.
4. **Failure handling.** Permanent provider errors (e.g. 409/422) mark
   `execution_status: failed` and leave the approval approved-but-not-executed;
   the recruiter can explicitly retry with the same key. Transient errors throw
   to the worker, which schedules retry with exponential backoff; the mission is
   `retrying` (not executed). Retry exhaustion marks the approval `failed` with
   a recovery note. A create that succeeded but failed verification is
   re-posted with the same key; Vaultio replays the original invitation
   (`created: false`) and verification can then complete — no duplicate link is
   created.

The chat message on success says the link was created and verified active, and
explicitly says Vaultio has **not** sent or confirmed delivery and the recruiter
should share it with the candidate.

## Role posting and update flow

Role management stays inside the same guardrails and requires only the optional
`roles:write` scope:

1. **Interpret.** Deterministic chat code recognises posting/updating intent
   (checked before screening so a role description cannot trigger a screen) and
   parses `Title:/Description:/Skills:/Location:/Remote:/Job type:/Experience:/
   Domain:/Budget:/Deadline:/Benefits:/Instructions:/Status:` key-values plus
   common inline phrasing. Updates resolve the target role from the connected
   role list (`matchRoles`); ambiguous or missing details produce a question
   instead of an action.
2. **Prepare.** `POST /api/roles/approvals` (also called from chat) validates
   the exact fields with the registry Zod schemas, requires `roles:write`, and
   creates a pending `role_post` or `role_update` approval on a completed
   `role_management` mission row. The payload stores the normalised mutation,
   its `payload_hash`, and on updates a `changes` summary computed from a live
   `GET /roles/:id`. Identical pending/approved/executed payloads (same role)
   dedupe to the existing approval. Nothing is written to Vaultio yet.
3. **Decide.** `POST /api/approvals/:id/approve` accepts `{}` or `{ note? }`
   (no candidate consent is involved); the approval view shows the posted role
   fields or the `from → to` change list before approval. Rejection never calls
   Vaultio.
4. **Execute.** The worker runs `vaultio.create_role` / `vaultio.update_role`
   through `ToolExecutor` with policy re-checking the kind and payload hash and
   Vaultio receiving `Idempotency-Key: xeera-approval-<approvalId>`, then
   verifies the saved role with `vaultio.get_role`. Only a matching verified
   read marks the approval executed, appends `role.created_and_verified` /
   `role.updated_and_verified`, and posts the result in chat. Transient errors
   retry with the same key; missing scope/revoked keys block until reconnect +
   explicit retry; tampered payloads or permanent 4xx errors fail safely.
   Roles are never screened/invited automatically, and no auto-reject/hire path
   exists.

## Talent flow (`src/server/talent/`)

Talent workspaces go through seven derived steps (`intake → connect → verify →
jobs → research → pitch → ready`); the step is always recomputed from what
actually exists, never from a requested flag.

1. **Intake** (`intake.ts`): six structured questions (desired role, locations
   & setup, seniority, skills, preferences, compensation) asked conversationally
   and stored in `talent_profiles.intake`.
2. **Connect**: a Vaultio talent key (OAuth consent or key paste) with
   `talent:*` scopes.
3. **Verified report** (`report.ts`): `vaultio.talent_profile` +
   `vaultio.talent_evidence` read through the typed executor, then a
   deterministic snapshot in `talent_reports`. Skills keep Vaultio's labels
   (`proven` / `partial` / `not_assessed`) or become `not_shown`; gaps include
   profile/intake skills without evidence; verification steps are deep links
   into Vaultio (`/vaultio-verified`, `/profile`, `/jobs`). Missing evidence is
   never presented as inability.
4. **Job sourcing** (`service.ts#sourceJobs` + `jobBoards.ts` +
   `searchBrief.ts`): the candidate first chooses a source (`vaultio` or `web`);
   only the chosen branch runs. Conversational intake answers are normalized
   into a `SearchBrief` (clean role phrase, typo-tolerant canonical city,
   remote/hybrid/relocate, seniority/years, short skill terms). `vaultio` reads
   Vaultio recommendations and cached external listings, `web` runs
   board-targeted queries against public job boards (Wellfound, YC Work at a
   Startup, Jobberman, Greenhouse, Lever, Ashby and peers; non-board/aggregator
   hosts are rejected) as `web_result_unverified` leads (no Vaultio call), and
   either curates a shortlist before persisting in `job_sourcing_runs` /
   `sourced_jobs` with the chosen `scope`: across the net returns the top 3
   fits, Vaultio up to 5 (`all` marks legacy pre-choice runs). Top board
   candidates are fetch-validated before the shortlist: the listing page must
   load with a non-error status and a single-vacancy listing shape — closed
   roles ("The job you are looking for is no longer open"), 404/410 pages,
   careers indexes (`boards.greenhouse.io/waymo`), redirects to index/search
   pages (`?error=true`) and wrong-role pages are dropped, and the fetched page
   supplies title/company/location/description (`listing_kind: "web_page"`).
   Web leads are cleaned before they can reach the shortlist: Firecrawl
   markdown/HTML is stripped (`cleanBoardSnippet`, `cleanListingTitle`,
   including "Job Application for…" prefixes), and fit scoring matches
   skills/role words as whole words (so "Git" never matches "digital").
5. **Company research** (`research.ts` + `research/provider.ts`): for web leads
   the listing page is fetched and stored as the listing text with its line
   structure kept (falling back to the search snippet, labelled `search_result`).
   `listingUnits()` splits glued job-board headings, drops apply chrome and
   About-us fluff, and picks requirement-bearing sentences for job needs
   (skills are matched as whole words, so "Git" never matches "digital"). The
   pluggable provider (Tavily / Brave / Serper) supplies candidate URLs; up to
   four pages are fetched through the SSRF-guarded fetcher (`http(s)` only,
   private hosts refused, redirects re-checked, size/time capped). Only verbatim
   sentences from fetched pages or the listing become claims, each tied to a
   citation `{ url, title, quote, fetched_at, source_kind }`. Unknowns and
   caveats are explicit; with no provider the report says `not_configured` and
   makes no company claims beyond the listing. Customer pain points
   (`extractCustomerPainQuotes`) are verbatim complaint sentences from fetched
   review/community pages (Trustpilot, G2, Capterra, Reddit, HN, …), each with
   its own citation and `source` (`customer_review` / `community`); employee
   review hosts (Glassdoor, Indeed, AmbitionBox, …) only contribute when the
   sentence has explicit customer/product context. They surface as a cited
   "Customer pain points" section and `solution_angle.customer_pain_points`,
   with cautions that individual complaints are signals, not a survey. From
   those, `buildCandidateQuestions` deterministically builds up to three
   `candidate_questions` (up to two on how the candidate would solve the top
   cited pain points + one on the top listing requirement, `pain-1…`/`need-N`,
   generic first-90-days only when nothing else exists). The report card is
   paired with a `research_questions` card; the candidate can save answers or
   skip (`POST /api/talent/research/:id/answers`, persisted on
   `candidate_questions[*].answer` with `candidate_questions_skipped`). Answers
   are the candidate's proposed approach — never new verified evidence. The
   solution angle uses only the latest verified report's evidence labels.
6. **Pitch draft** (`pitch.ts` + `model/pitch.ts`): `buildPitchDraft` builds a
   grounded deterministic draft (problem → first move → honestly labelled
   evidence → next step). With a model configured, `writePitchWithModel`
   rewrites the email copy as a tailored pitch from the cleaned listing, cited
   research, customer pain points and Vaultio-labelled evidence (plus the
   candidate's saved `solution_answers` as their own plan), written at senior/
   staff-operator
   level: a sharp observation about the team's real problem, a concrete
   solution/first-90-days point of view, honest proof, and a low-friction next
   step that makes the reader curious about the candidate. Output is
   schema-checked and grounding-checked (no URLs, caveats, generic openers,
   clichés or upgrades of partial/unverified skills) before `applyPitchCopy`
   swaps it in — otherwise the deterministic draft stays. Every pitch attaches
   the candidate's **Vaultio Verified profile**: `report.ts` stores the public
   share link (`${vaultioAppBaseUrl}/v/<slug>`) only when the profile is public
   AND `share_with_recruiters` is true; the email gets a plain footer (`Vaultio
   Verified profile: <url>` + verified/partial summary) and the draft carries a
   structured `attachment` (name, headline, proven skills with assessment score
   and grade, partial skills) rendered as an attachment card. Without a public
   profile the footer is omitted and a caveat tells the candidate to publish it.
   The email `body` is otherwise only the email; evidence used, sources, caveats
   and recipient drafts live on the draft object and the card's folded "Why this
   is grounded" section. Requesting changes reworks the copy with the model
   (recorded only when no model is available). The talent can edit the draft
   (`PATCH`) or approve it. Export is blocked until approval and always labelled
   `draft_ready_not_sent` with `sent_by_xeera: false` (text / markdown / JSON /
   recipient-less `mailto:`).
7. **Ready**: approved pitch; the card offers copy/download/mailto and the
   status remains honest — Xeera has no mailbox access.

`GET /api/computer` exposes counts + the activity feed; `ActivityLog` records
connections, reports, sourcing, research, pitches, schedules and mission
lifecycle events.

## Schedules (`src/server/schedules/`)

User-defined recurring prompts (`schedules` table) with kind
(`job_scan | evidence_check | reminder | morning_brief`), cadence (`daily |
weekly | monthly | once`), wall-clock time and a timezone offset.
`computeNextRunAt` uses UTC arithmetic so the server timezone never matters.
The worker ticks due schedules (`OutboxWorker.tickSchedules`), runs the prompt
through `ChatService.runPrompt` in a fresh conversation (so every chat
guardrail applies), records the outcome on the schedule and in the activity
feed, and pauses `once` schedules after running. Schedules can be created in
Settings or in chat (“every Monday at 09:00 find new jobs”).

The **morning brief** is a system-managed `morning_brief` schedule: auto-created
for every user at 08:00 local time (daily), visible in Schedules, reschedulable
or pausable but not deletable. Its runner calls `MorningBriefService.runForUser`
instead of chat: one brief per user per local day (unique constraint) delivered
as a new in-app conversation message with action chips plus a Resend email.
Talent briefs summarize the week's 3 focus companies, shared opportunities and
pitch status (proposing the week's 3 on Monday); recruiter briefs summarize
screening missions, pending approvals and recent activity.

## Autonomous work (`src/server/talent/focus.ts`, `opportunities.ts`, `briefs/`)

- **Weekly 3-company focus.** `TalentService.ensureWeeklyFocus` picks up to 3
  candidates from existing research, sourced jobs and shared opportunities
  (scanning Vaultio/web when the shortlist is thin), researches each with cited
  sources and stores a grounded `FocusSolutionPlan` (listing needs with quotes,
  proposed approach, proven/partial evidence to lead with, outreach angle,
  cautions, citations). The week starts `proposed`; `confirmWeeklyFocus` locks it
  in. The talent can refine a solution in chat (`changes for focus N: …`) and
  swap a company (`replaceFocusCompany`) during the week.
- **Shared public opportunities.** After a talent's job sourcing run, the public
  listing fields (title, company, location, URL, listing text, skills, source)
  are upserted into `opportunity_pool` (no tenant/user columns). Each other
  talent workspace is matched against its own intake and verified report
  (`matchOpportunityForTalent`); matches land in `talent_opportunities` with
  fit reasons computed only from that talent's own profile, capped at 5 new
  shares per talent per day. `researchOpportunity` materializes the shared
  listing as a local sourced job and runs the normal cited research flow.
- **Strict pitch rules.** `draftPitch` enforces one pitch per company per week
  (returns the existing draft), a hard cap of 10 pitch drafts per week
  (`429 weekly_pitch_limit`), and attaches a consequence warning
  (`focus_warning`) when a pitch goes beyond the week's 3 focus companies.
  Chat refuses mass-pitch / mass-apply requests; there is no bulk endpoint and
  Xeera never sends or applies for anyone.

## Durable outbox and worker

`src/server/worker/outbox.ts`:

- `enqueueEvent` inserts with a unique `dedupe_key` (`insert or ignore`), so the
  same logical work is queued once.
- `claimEvents` runs in a `BEGIN IMMEDIATE` transaction: selects `pending` rows
  whose `available_at <= now` ordered by time, marks them `processing`, sets
  `locked_at`, increments `attempts`.
- `recoverStuckEvents` returns `processing` rows older than 60 s to `pending`
  with `locked_at = NULL` (their already-incremented attempt still counts).
- `markPublished` sets `published`, clears the lock and error; `scheduleRetry`
  sets `pending` with `available_at = now + delay`; `markFailed` sets `failed`.

The worker computes delay as `min(baseBackoffMs × 2^(attempt-1), 30 s)` plus up
to 20% jitter, using `OUTBOX_BASE_BACKOFF_MS` and `OUTBOX_MAX_ATTEMPTS`. When
attempts reach the maximum, it marks the event failed and calls the owning
service's `failRetryExhausted`, which sets a truthful `failed` state, recovery
guidance and ledger entry. Unknown event types fail immediately without
touching domain state.

Crash safety: state transitions and the enqueue happen in the same SQLite
transaction as the user decision (approval) or mission creation; the external
call happens only after commit. Side-effecting tool calls carry stable
idempotency keys (`mission:<id>:...`, `xeera-approval-<id>`), so replay after a
crash is safe. Read calls are de-duplicated per mission via `tool_executions`.

## Data model (SQLite `src/server/db.ts`)

| Table | Purpose |
| --- | --- |
| `organizations`, `users`, `organization_members`, `sessions` | identity, membership, hashed session tokens with active workspace; `organizations.account_type` (`company` \| `talent`) |
| `integrations`, `integration_secrets` | connection metadata (incl. `account_type`) + encrypted credential |
| `integration_oauth_states` | one-time OAuth handshake state (hashed state, encrypted PKCE verifier, expiry) |
| `conversations`, `messages` | per-user chat threads with dedupe keys and inline card metadata |
| `missions` | durable mission state, input, checkpoint, error, idempotency key |
| `candidate_refs` | minimal snapshots of external evidence metadata (no raw text) |
| `screening_reports`, `screening_findings` | generated reports and per-candidate findings |
| `approvals` | approval decisions, consent attestation, execution state, result, errors |
| `talent_profiles` | talent workspace step + intake answers |
| `talent_reports` | snapshots of the talent's own verified report |
| `job_sourcing_runs`, `sourced_jobs` | sourcing runs and normalised jobs (Vaultio / cached / web leads) |
| `research_reports` | cited company research reports |
| `pitch_drafts` | pitch drafts, approval state, feedback |
| `opportunity_pool` | shared PUBLIC job listing data only (no organisation/user/evidence columns) |
| `talent_opportunities` | per-talent inbox of matched public opportunities with fit reasons from the recipient's own profile |
| `talent_weekly_focus`, `talent_focus_companies` | weekly 3-company focus (proposed/confirmed) and grounded solution plans |
| `morning_briefs` | one in-app + email morning brief per user per local day (email status recorded) |
| `schedules` | recurring prompts (incl. auto `morning_brief`), next/last run, status |
| `activity_events` | append-only activity feed ("Xeera's computer") |
| `tool_executions` | idempotent typed tool-call log |
| `action_ledger` | append-only audit trail |
| `outbox_events` | durable work queue |
| `webhook_events` | inbox/dedupe for future Vaultio webhook delivery |
| `incidents` | reserved for operational incident tracking (schema present) |

## Web UI (`src/web/`)

A Vaultio-branded, mobile-first React SPA with **two views only: Chat and
Settings**. The old dashboard/sidebar/ledger/mission screens were removed.

- **Auth**: sign in or create an account (talent or company); no public demo
  account list.
- **Chat** (`components/ChatView.tsx`): conversation switcher, bubbles with
  timestamps, action chips, and inline cards rendered by `components/cards.tsx`:
  intake progress, Connect Vaultio, verified report, sourced jobs, company
  research (claims, citations, unknowns, caveats, solution angle), pitch draft
  (edit, approve, request changes, copy, download, mailto), schedules, mission
  status, screening report (findings + prepare invitation), consent-gated
  approval cards, and notices. The composer has a dictation mic (browser speech
  recognition where available, honest fallback otherwise). While a mission or
  approval execution is in flight the UI polls and updates the cards in place.
- **Mobile (≤ 899px)**: the desktop topbar/sidebar/toolbar are replaced by a
  floating header (conversations menu, Xeera avatar pill), a slide-in
  conversations drawer, clean assistant/user bubbles on a soft gray canvas, a
  pill composer (`+` quick actions, hold-or-tap mic dictation, send only while
  typing), a scroll-to-latest button, and a bottom dock (Chat · Settings) plus
  a round New chat button. Settings gets a circular back button. The desktop
  layout is unchanged above 900px.
- **Settings** (`components/SettingsView.tsx`): Vaultio connection (OAuth or key
  paste, verify, disconnect), schedules (create/pause/run/delete), account
  (display name, password change, workspace switch, sign out) and recent
  activity.

All authorisation is enforced server-side; the browser only ever sends the
session cookie.
