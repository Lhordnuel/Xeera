# API contract

Two surfaces are documented here: Xeera's own HTTP API (consumed by the React
UI) and the Vaultio recruiter API that Xeera consumes. The Vaultio side lives
in the Vaultio repository, https://github.com/Lhordnuel/vaultio.2
(`supabase/functions/vaultio-api/`).

## Xeera HTTP API

Base path `/api`. All responses are JSON. Successful responses wrap payloads as
`{ "data": … }`; errors use:

```json
{ "error": { "code": "some_code", "message": "Human readable", "details": {} } }
```

`details` is optional. `Cache-Control: no-store` is set on error responses.

### Authentication

Send the `xeera_session` cookie (HttpOnly, SameSite=Lax, `Secure` in
production, set by login/register). The session resolves both the user and the
**active workspace** (organisation); no endpoint accepts an organisation ID from
the client. Missing/expired sessions get `401 unauthorized` and the cookie is
cleared. Workspaces have an `account_type` of `company` or `talent`.

Public endpoints (no session): `GET /api/health`, `POST /api/auth/login`,
`POST /api/auth/register`, `POST /api/auth/forgot-password`,
`POST /api/auth/reset-password`, `POST /api/auth/vaultio/start`, the anonymous
discovery endpoints (`GET /api/discovery/session`,
`POST /api/discovery/messages`, `POST /api/discovery/oauth/start`) and
`GET /api/integrations/vaultio/oauth/callback` (protected by one-time
server-side OAuth state + PKCE, not a cookie).

### Discovery chat (pre-account onboarding)

Anonymous visitors chat with Xeera before creating an account. The
`xeera_discovery` cookie (HttpOnly, hashed server-side) resumes the
conversation; every message also records a hashed IP. The allowance is a
rolling window (default 25 user messages per 24h, `XEERA_DISCOVERY_LIMIT` /
`XEERA_DISCOVERY_WINDOW_HOURS`) enforced per device AND per IP; exceeding it
returns `429 discovery_limit_reached` with `details: { limit, window_hours,
resets_at }`. Discovery is conversation-only: no Vaultio data, tools or side
effects.

| Method & path | Purpose |
| --- | --- |
| `GET /api/discovery/session` | Get or create the device's discovery session; returns `{ messages, remaining, limit, window_hours, limit_reached, resets_at, connect: { show, reason } }` |
| `POST /api/discovery/messages` | Body `{ content, client_message_id? }`; replies via Fireworks (DeepSeek fallback + claim guard) before storing the turn, returns the updated session view |
| `POST /api/discovery/oauth/start` | Creates a one-time discovery OAuth state; returns `{ authorize_url, signup_url, signin_url, expires_at }`. `signup_url` opens Vaultio signup with the consent URL as `redirect` |

The OAuth callback recognises discovery states: it exchanges the code, reads
the Vaultio account (type, org/talent, email, name), provisions or matches the
Xeera user + workspace, links Vaultio, imports the discovery messages as the
first conversation (followed by a handoff message), revokes the discovery
state and signs the user in by setting `xeera_session`, redirecting to
`/?vaultio=connected&onboarding=1`. Errors redirect to `/?vaultio=error&reason=...`
without creating an account, and the discovery cookie + conversation are kept
so the visitor can retry without losing their chat.

### Sign in with Vaultio

The sign-in screen's primary action is **Continue with Vaultio**:
`POST /api/auth/vaultio/start` (public) creates a one-time state in
`signin_oauth_states` and returns `{ authorize_url, signup_url, signin_url,
expires_at }`. The shared OAuth callback recognises sign-in states, exchanges
the code, provisions or matches the Xeera user + workspace by Vaultio account
or email, connects Vaultio, sets `xeera_session` and redirects to
`/?vaultio=connected&signin=1`. Unlike discovery onboarding, no discovery
session is created and no conversation is imported. Errors redirect to
`/?vaultio=error&reason=...&flow=signin` without creating a session.

Every response carries `X-Content-Type-Options`, `Referrer-Policy`,
`X-Frame-Options` and a strict `Content-Security-Policy`. Auth endpoints are
rate limited per client IP (50 per 5 minutes), chat message posts per user (90
per minute) and OAuth starts per user (40 per 5 minutes); exceeding a limit
returns `429 rate_limited` with `Retry-After`.

| Method & path | Purpose |
| --- | --- |
| `GET /api/health` | `{ ok: true, service: "xeera", version }` |
| `POST /api/auth/login` | Body `{ email, password, organization_id? }`; sets cookie; returns session payload |
| `POST /api/auth/register` | Body `{ email, password, display_name, account_type: "company" \| "talent", company_name? (required for company) }`; creates the user + personal workspace; 201 with session payload |
| `POST /api/auth/vaultio/start` | Public. Starts "Continue with Vaultio" sign-in; returns `{ authorize_url, signup_url, signin_url, expires_at }`. |
| `POST /api/auth/forgot-password` | Body `{ email }`. Always returns the generic message plus `email_configured` (whether Resend is configured); in dev/`XEERA_EXPOSE_RESET_LINK` also returns `reset_url`. |
| `POST /api/auth/logout` | Deletes session row and cookie; `{ ok: true }` |
| `GET /api/session` | `{ user, organization, account_type, memberships[] }` |
| `POST /api/session/organization` | Body `{ organization_id }`; verifies live membership; returns updated session payload |
| `PATCH /api/auth/profile` | Body `{ display_name }`; returns updated session payload |
| `POST /api/auth/password` | Body `{ current_password, new_password (8–200) }`; revokes all other sessions for the user, keeps the current one |

Session payload: `{ user: { id, email, display_name, organizations[] },
organization: { id, name }, account_type: "company" | "talent", memberships:
[{ id, name, role, account_type }] }`.

Login/register errors: `400 validation_error`, `400 invalid_credentials`
(missing fields), `401 invalid_credentials`, `403 forbidden` (not a member of
the requested workspace), `403 no_organization`, `409 email_taken`.

### Vaultio connection

| Method & path | Purpose |
| --- | --- |
| `GET /api/integrations/vaultio` | Connection view or `null`: provider, `account_type` (`company \| talent`), status, external account, base URL, scopes, key fingerprint, last verified/error. Never returns the key. |
| `POST /api/integrations/vaultio/connect` | Body `{ api_key, base_url? }`. Validates format/URL, calls `/me` live, checks the key's account type matches the workspace and that all required scopes are granted, encrypts and stores. Returns the view. |
| `POST /api/integrations/vaultio/oauth/start` | Begins Connect Vaultio. Creates a one-time state row (hashed state + encrypted PKCE verifier) and returns `{ authorize_url, state, expires_at, redirect_uri, account_type, scopes }`. |
| `GET /api/integrations/vaultio/oauth/callback` | Public. Handles discovery onboarding states, sign-in states, then signed-in integration states (in that order). Validates the one-time state, exchanges `code` at Vaultio `/oauth/token` with the PKCE verifier, verifies the issued key via `/me`, stores it, then `302` redirects to `<XEERA_PUBLIC_URL>/?vaultio=connected…` (or `signin=1` / `onboarding=1`) or `/?vaultio=error&reason=<code>`. |
| `POST /api/integrations/vaultio/verify` | Re-checks `/me`. 200 active, or `409 invalid_credentials` and marks `reauthorization_required`. |
| `DELETE /api/integrations/vaultio` | Revokes: deletes the encrypted secret, sets status `revoked`. |
| `GET /api/integrations/vaultio/roles` | Company workspaces only. Lists Vaultio roles through the typed registry (audited). |

Required scopes: company keys need `roles:read`, `applicants:read`,
`candidates:read`, `evidence:read` (optional `assessment:invite` for
invitations and follow-ups, optional `roles:write` for posting and updating
roles); talent keys need `talent:profile:read`, `talent:evidence:read`,
`talent:jobs:read`. Optional scopes are requested during OAuth but do not
block connecting with a key that lacks them; the related actions fail with
`409 missing_scope` and reconnect guidance instead.
Connect errors: `400 invalid_api_key`, `400 invalid_base_url`, `422
account_type_mismatch`, `422 organization_required`, `422
talent_profile_required`, `422 invalid_credentials`, `422 insufficient_scopes`
(`details.missing_scopes`). OAuth callback error reasons: `invalid_state`,
`state_expired`, `access_denied`, `provider_error`, `missing_code`,
`state_unreadable`, `token_exchange_failed`, `account_type_mismatch`,
`token_rejected`, `connect_failed`. Connection/verify errors: `409
integration_missing`, `409 integration_revoked`, `409
reauthorization_required`, `409 missing_scope`.

### User memory (what Xeera remembers)

| Method & path | Purpose |
| --- | --- |
| `GET /api/memories` | Caller's durable notes in the active organisation (most salient first, max 100): `{ id, kind, content, salience, source, created_at, updated_at }`. `kind` is `preference \| fact \| opinion \| goal \| style`; `source` is `chat \| user \| intake`. |
| `POST /api/memories` | Body `{ content (2–220), kind? }`; saves a note (201), deduplicating by normalized content. Rejects credentials/payment/ID/contact data with `400 validation_error`. |
| `DELETE /api/memories/:id` | Forgets one note owned by the caller in this organisation (`404 not_found` otherwise). |
| `DELETE /api/memories` | Clears all of the caller's notes in this organisation; returns `{ deleted }`. |

Notes are scoped to `(organization_id, user_id)` and injected into the
workspace chat system prompt with the person's display name. Chat messages also
teach notes deterministically: explicit “remember …” requests, clear
first-person preferences/style/facts/opinions/goals, and talent intake answers.
“Forget …” in chat deletes matching notes. Only explicit self-disclosures are
stored — never inferred trivia — and sensitive strings (passwords, codes,
payment details, government IDs, emails, long digit strings) are dropped.

### Conversations and chat

| Method & path | Purpose |
| --- | --- |
| `GET /api/conversations` | Caller's conversations in the active organisation (summaries with last message). |
| `POST /api/conversations` | Body `{ title? }`; creates a conversation (201). |
| `GET /api/conversations/:id` | `{ conversation, messages[] }`; 404 if not owned by the caller in this organisation. |
| `POST /api/conversations/:id/messages` | Body `{ content (1–4000), client_message_id?, role_id?, action?, job_id?, research_report_id?, timezone_offset_minutes? }`; returns `{ conversation, messages[], mission }`. |

Chat behaviour (recruiter, `company` workspaces):

- A repeated `client_message_id` in the same conversation returns the existing
  state without inserting another message or mission.
- When a model is configured, messages about how Xeera or a workflow works
  (“How do you screen applicants?”) are answered conversationally by the model
  rather than intercepted by intent regexes. Free-form replies come from the
  model with the persona prompt, the user's display name and their saved notes;
  a canned script is never sent as a fallback (`503 model_unavailable` if every
  configured endpoint fails).
- `action: "screen_role"` / `role_id` / screening verbs ("screen", "review
  applicants", …) start screening. If a role matches the message it is chosen;
  otherwise Xeera lists role chips (`{ label, kind: "screen_role", role_id }`).
- Messages about invitations return guidance only — they never create an
  approval or call Vaultio.
- If Vaultio is not connected, needs reauthorization, or is revoked, the reply
  explains and offers actions (`connect`, `open_approvals`) without creating a
  mission.
- `mission` is the created mission view or `null`. New missions start `queued`;
  the worker does the work. Assistant messages carry inline `metadata.cards`
  (`mission`, `approvals`, `notice`, …) and `metadata.actions` chips.

Chat behaviour (talent, `talent` workspaces) — `mission` is always `null`:

- Intake comes first: Xeera asks six structured questions in order and saves
  each answer (`intake_progress` card). Greetings/help during intake do not get
  saved as answers.
- Before Vaultio is connected the reply is a `connect_vaultio` card.
- Once connected: `refresh`/`report`/`evidence` regenerates the verified report
  (`verification_report` card); asking for jobs (`find jobs`, a “Find jobs” chip)
  first replies with a source question and two `source_jobs` chips — `Vaultio
  jobs` (`job_scope: "vaultio"`) or `Across the net` (`job_scope: "web"`). No
  Vaultio or web scan runs until the candidate chooses (via `job_scope` on the
  message, a chip, or a typed reply like “across the net” or “across all job
  boards”). Any bare source phrase goes straight to scanning even without a
  pending question. Only the chosen source is read: across the net scans all
  configured job boards and returns the **top 3 fits** with fit scores; Vaultio
  jobs curates up to 5 from the candidate’s matches and cached listings. The
  reply attaches a `jobs` card scoped to that choice and offers the other source
  when nothing came back. A job chip /
  `action: "research_job"` + `job_id` builds cited research
  (`company_research` card); `draft`/`pitch` creates a pitch draft (`pitch`
  card); `approve` approves the latest draft; `changes: …` requests changes;
  schedule phrases (“every Monday at 09:00 find new jobs”) create a schedule
  (`schedule` card); scheduled job scans skip the question and run Vaultio
  unless the prompt names another source. Short replies like “next”/“ok”
  continue the current step.

### Talent workspace (`talent` accounts only; `403 talent_account_required` otherwise)

| Method & path | Purpose |
| --- | --- |
| `GET /api/talent/profile` | Intake view: `{ step, intake, next_field, next_question, answered, total, updated_at }`. Steps: `intake → connect → verify → jobs → research → pitch → ready`. |
| `PUT /api/talent/intake` | Body `{ field, value }`; saves one intake answer. |
| `GET /api/talent/report` | Latest verified report snapshot or `null`. |
| `POST /api/talent/report` | Reads `/talent/profile` + `/talent/evidence` via the typed tool executor and stores a new verified report. |
| `GET /api/talent/jobs` | Latest job-sourcing run (`jobs[]` is the curated shortlist of up to 5, each with `source`, optional `board`, `match_reasons`, `confidence`, `caveat`, `url`, …) or `null`. |
| `POST /api/talent/jobs/source` | Optional body `{ scope?: "vaultio" \| "web" }` (default `"vaultio"`; invalid values return `400 validation_error`). With `"vaultio"` only Vaultio recommendations and cached external listings are read. With `"web"` only job boards are scanned via the configured search provider (`site:` queries for Wellfound, YC Work at a Startup, Jobberman, Greenhouse, Lever, Ashby, plus a generic web fallback only when boards return nothing); no Vaultio call is made. Either way results are shortlisted with fit scores and reasons: across the net returns the top 3 fits from all boards (or the generic web fallback only when boards return nothing), while `"vaultio"` keeps up to 5 (max 2 per company, deduped, board listings labelled `board`/`source_label`) as `web_result_unverified`, and the returned run records `scope`. 200. |
| `GET /api/talent/jobs/:id` | One sourced job (refreshed with fetched listing text after research). |
| `GET /api/talent/research` / `GET /api/talent/research/:id` | Stored company research reports. |
| `POST /api/talent/research` | Body `{ sourced_job_id }` (or `job_id`). Fetches the listing page for web leads, runs the configured search provider with separate overview/role/employee-review/customer-review/LinkedIn/X-Reddit/news queries, fetches up to eight pages balanced across categories (direct fetch, then optional Firecrawl/Monid fallbacks) and builds a cited report + solution angle. Fetched review and social pages get their own quoted sections; when none were fetched the report lists that as an unknown and makes no rating or sentiment claim. When enrichment providers are configured (Sprout Data, Hunter, Monid.ai), the report also carries `enrichment`: `{ company (firmographics + sources), contacts[] (suggested public contacts with email status/confidence + caveat), decision_makers[] (up to 3 public contacts whose roles suggest hiring authority), providers_configured, providers_used, notices, disclosure }`. Suggested contacts and decision-makers are never consent and are never contacted automatically. 201. |
| `GET /api/talent/pitches` / `GET /api/talent/pitches/:id` | Pitch drafts. |
| `POST /api/talent/pitches` | Body `{ research_report_id?, sourced_job_id?, timezone_offset_minutes? }`; drafts a pitch from Vaultio-labelled evidence + cited research, plus `recipients[]` and personalised `recipient_drafts[]` (same evidence-backed body with each decision-maker's greeting) when decision-makers exist. One pitch per company per week (repeat returns the existing draft); hard cap 10 per week (`429 weekly_pitch_limit`); adds `focus_company`, `weekly_pitch_count`, `weekly_pitch_cap` and `focus_warning` when outside the week's 3 focus companies. 201. |
| `PATCH /api/talent/pitches/:id` | Body `{ subject?, body? }`; the talent edits their draft (draft / changes_requested only; approved drafts are locked with `409 pitch_already_approved`). |
| `POST /api/talent/pitches/:id/approve` | Human approval gate. Marks the draft approved; delivery stays `draft_ready_not_sent`. |
| `POST /api/talent/pitches/:id/request-changes` | Body `{ feedback }`; records requested changes. |
| `GET /api/talent/pitches/:id/export?format=text\|markdown\|json\|mailto` | Export an **approved** draft (`409 pitch_not_approved` before approval). Always `delivery: "draft_ready_not_sent"`, `sent_by_xeera: false`; `mailto` returns a `mailto:` URL with no recipient. JSON export also includes `recipients[]` and `recipient_drafts[]`. |

Company research report fields: `id`, `organization_id`, `generated_at`, `job`,
`search_provider`, `web_research_status` (`completed | partial | not_configured
| no_results`), `notices[]`, `sections[]` (each claim has `quote` and
`citation_ids`), `unknowns[]`, `solution_angle` (`summary`, `evidence_basis[]`,
`job_needs[]`, `cautions[]`), `citations[]` (`url`, `title`, `quote`,
`fetched_at`, `source_kind`), `sources[]`, `disclosure`, `model`.

### Schedules, activity, computer

| Method & path | Purpose |
| --- | --- |
| `GET /api/talent/opportunities` | Public opportunities shared/matched to this talent from other talent searches (listing data + fit reasons from this talent's own brief/evidence only). |
| `POST /api/talent/opportunities/:id/research` | Materialises the shared opportunity as a local sourced job and runs cited company research. 201. |
| `GET /api/talent/focus` | This week's 3-company focus (`?generate=1` proposes it if missing). Returns items with solution plans, pitch counts and the hard cap (10). |
| `POST /api/talent/focus/propose` | Proposes this week's focus (up to 3 researched companies with grounded solution plans) for the talent to confirm. |
| `POST /api/talent/focus/confirm` | Confirms/locks in the proposed focus. |
| `POST /api/talent/focus/replace` | Body `{ position (1-3), sourced_job_id? \| job_id? \| opportunity_id?, timezone_offset_minutes? }`; swaps one focus company (auto-picks the next best candidate when no target is given). |
| `GET /api/briefs` | Caller's recent morning briefs (in-app content + email status). |
| `POST /api/briefs/run` | Generates today's brief now (idempotent per local day). |
| `PUT /api/preferences/timezone` | Body `{ timezone_offset_minutes }`; stores the browser's UTC offset and moves the auto morning brief schedule to 08:00 local. |
| `GET /api/schedules` | Caller's schedules in the active workspace (includes the auto-on `morning_brief` schedule). |
| `POST /api/schedules` | Body `{ title?, prompt, kind: "job_scan" \| "evidence_check" \| "reminder", cadence: "daily" \| "weekly" \| "monthly" \| "once", time_of_day: "HH:MM", day_of_week? (0–6, weekly), day_of_month? (1–28, monthly), timezone_offset_minutes? (-840–840) }`. 201. |
| `PATCH /api/schedules/:id` | Update fields and/or `status: "active" \| "paused"`. |
| `DELETE /api/schedules/:id` | Delete a schedule. |
| `POST /api/schedules/:id/run` | Run a schedule immediately; the result lands in a new conversation. |
| `GET /api/activity?limit=` | Activity feed for the active workspace (`kind`, `title`, `detail`, `status`, `refs`, `created_at`). |
| `GET /api/computer` | Snapshot: `{ account_type, integration, counts, activity[], generated_at }`. |

Each due schedule run starts a fresh conversation titled `Scheduled: <title>`
and runs its prompt through the normal chat orchestration. `once` schedules
pause themselves after running. Run errors are recorded on the schedule and in
the activity feed.

### Missions

| Method & path | Purpose |
| --- | --- |
| `GET /api/missions?conversation_id=` | Organisation-scoped mission views (newest first). |
| `POST /api/missions` | Body `{ role_id, conversation_id? }`; optional `Idempotency-Key` header (scoped per organisation) returns the existing mission. 201 with mission view. |
| `GET /api/missions/:id` | `{ mission, report, approvals }`; 404 across organisations. |
| `POST /api/missions/:id/resume` | Re-queues a `failed` or `blocked` mission from its checkpoint. `409 mission_not_resumable` for other states; `409 reauthorization_required` if the connection is unusable. |
| `POST /api/missions/:id/cancel` | Cancels a queued mission. `409 mission_not_cancellable` otherwise. |
| `GET /api/missions/:id/tool-executions` | Tool-call log for the mission (`tool_name`, `idempotency_key`, `status`, `attempt_count`, `input`, `result`, `error`, timings), max 500. |
| `POST /api/missions/:id/approvals` | Prepare an assessment invitation approval. See below. 201. |
| `POST /api/roles/approvals` | Company only. Prepare a role posting (`role_post` / `create`) or role update (`role_update` / `update`) approval bound to the exact normalised payload hash. 201. |

Mission view fields: `id`, `organization_id`, `mission_type` (`screening`),
`objective`, `status` (`queued | running | awaiting_approval | completed |
blocked | failed | cancelled`), `external_role_id`, `role_title`, `progress:
{ phase, label, completed, total }`, `result` (reviewed, label counts, report
id), `error: { code, message, recovery?, retryable? } | null`, `report_id`,
`conversation_id`, timestamps.

Report view:

```json
{
  "id": "…",
  "mission_id": "…",
  "generated_at": "…",
  "summary": {
    "methodology_version": "…",
    "role": { "id": "…", "title": "…", "required_skills": ["…"] },
    "criteria": [{ "skill": "…", "weight": 1 }],
    "label_counts": { "proven": 0, "partial": 0, "not_shown": 0, "not_assessed": 0 },
    "total_applicants": 30,
    "reviewed": 30,
    "unreviewed": [{ "candidate_id": "…", "reason": "…" }],
    "data_coverage": {
      "applicants_retrieved": 30, "applicants_reviewed": 30,
      "applicants_failed": 0, "pages_retrieved": 3, "truncated": false
    },
    "sources": {
      "evidence_sources_observed": ["…"],
      "model": { "provider": "deterministic", "model": null, "used_for": "…", "prompt_version": null }
    },
    "narrative": "…",
    "ranking_method": "…",
    "limitations": ["…"],
    "untrusted_content_notice": "…",
    "generated_at": "…",
    "role_context_chars_reviewed": 1234
  },
  "findings": [
    {
      "candidate_id": "…",
      "candidate_name": "…",
      "evidence_status": "proven | partial | not_shown | not_assessed",
      "review_priority": 58.3,
      "priority_explanation": "…",
      "confidence": 0.708,
      "confidence_label": "high evidence coverage",
      "human_review_required": true,
      "strengths": [{ "skill": "…", "status": "proven", "rationale": "…", "evidence_refs": [] }],
      "gaps": [],
      "skills": [{ "skill": "…", "status": "…", "rationale": "…", "evidence_refs": [] }],
      "profile_summary": { "headline": "…", "years_of_experience": 5, "…": "…" },
      "assessment_attempts": [{ "assessment_id": "…", "status": "completed", "completed_at": "…" }],
      "uncertainty_notes": ["…"],
      "untrusted_content_flags": [],
      "suggested_next_step": "…"
    }
  ]
}
```

Prepare-approval body: `{ candidate_id, custom_message? (≤2000), deadline_at?
(ISO-8601), candidate_cap? (int 1–10000) }`. Errors: `400 validation_error`,
`404 not_found`, `404 candidate_not_in_report`, `409 report_not_ready`, `409
missing_scope` (no `assessment:invite`). Repeated requests for the same
candidate return the existing approval.

Prepare-role body (company accounts): `{ kind: "role_post" | "create", conversation_id?, ...role fields }`
or `{ kind: "role_update" | "update", role_id, conversation_id?, ...fields }`.
Role fields mirror Vaultio: `title` (3–200, required on create), `description`
(20–5000, required on create), `required_skills?` (≤30, deduped),
`location?` (≤120 or null), `is_remote?`, `job_type?` (`full_time | part_time
| contract | freelance | null`), `experience_level?` (`entry | junior | mid |
senior | any | null`), `role_domain?` (fixed enum or null), `budget?` (0–1,000,000,
≤2 decimals), `deadline?` (`YYYY-MM-DD | null`), `benefits?` (≤20 or null),
`application_instructions?` (≤3000 or null), and on update `status?` (`open |
in_progress | completed | cancelled`). Unknown fields are rejected with `400
validation_error`. Errors: `400 validation_error`, `404 role_not_found`,
`409 missing_scope` (key lacks `roles:write`). Preparing writes nothing to
Vaultio: Xeera stores the normalised mutation, its hash, and (for updates) a
field-by-field `changes` summary on a completed `role_management` mission.
Repeating the same normalised payload (same role for updates) returns the
existing pending/approved/executed approval; a different payload creates a new
one. For updates Xeera first reads the current role via `GET /roles/:id`.

### Approvals

| Method & path | Purpose |
| --- | --- |
| `GET /api/approvals?status=` | Organisation-scoped approvals (newest first), optionally filtered by `status`. |
| `POST /api/approvals/:id/approve` | Invitation approvals: body `{ consent_confirmed: true, consent_basis: "3-500 chars" }`. Follow-up approvals (`action_type: "assessment_follow_up"`): body `{}` or `{ note? }` (the original invitation consent is reused). Role approvals (`action_type: "role_post" | "role_update"`): body `{}` or `{ note? }` — candidate consent is not required; the optional note is stored as the approval basis. Records decision + attestation, queues execution. |
| `POST /api/approvals/:id/reject` | Body `{ reason? }`; records rejection, no external call. |
| `POST /api/approvals/:id/retry` | Re-queues an approved approval whose execution is `failed` or `blocked` (and the connection is usable). |

Approve errors: `422 consent_required` when `consent_confirmed` is not exactly
`true` or `consent_basis` is missing/too short after trimming; `400
validation_error` for wrong types or a basis longer than 500 characters; `409
approval_not_pending` for any non-`pending` approval; `404` across
organisations. Retry errors: `409 approval_not_retryable`, `409
reauthorization_required`, `409 missing_scope`, `409 integration_revoked`.

Approval view: `id`, `organization_id`, `mission_id`, `requested_from`,
`action_type` (`assessment_invitation` | `assessment_follow_up` | `role_post` |
`role_update`), `action_payload` (role, candidate(s), custom message, deadline,
consent text, delivery note; follow-up approvals list `candidates: [{ candidate_id,
candidate_name, delivery_id }]`; role approvals carry `kind`, `payload_hash`,
`role_title`, the normalised `role` mutation, `role_id` on updates, optional
`changes: { field: { from, to, previous_known? } }`, and `consent_required:
false`), `status` (`pending | approved | rejected | expired | executed`),
`execution_status` (`not_started | queued | started | retrying | succeeded |
failed | blocked`), `consent` (on role approvals this is the recruiter's
approval note), `result`, `last_error: { code, message, recovery? } | null`,
`decided_by`, `decided_at`, timestamps.

Invitation execution result: `invitation_id`, `invite_url`, `role_id`,
`role_title`, `verified: true`, `verified_at`, `delivery` (`email_sent` or
`email_failed`), `email_sent`, `email_sent_at`, `recipient_masked`,
`email_message_id`, `email_error?`. Vaultio creates the link, verifies it, and
emails the invitation through its existing transactional email service; if the
email fails the verified link stays available on the approval and execution can
be retried. Follow-up execution result: `sent_count`, `skipped_count`,
`failed_count`, `follow_ups: { sent[], skipped[], failed[] }`, `completed_at`.
Role execution result: `operation` (`created | updated`), `role_id`,
`role_title`, `status`, `role_domain`, `experience_level`, `location`,
`is_remote`, `job_type`, `required_skills`, `verified: true`, `verified_at`,
plus `changes` (changed field names) on updates. Execution posts/patches
Vaultio with the approval's stable `Idempotency-Key`, independently reads the
saved role back with `GET /roles/:id`, checks every approved field (including
status `open` and defaulted location/remote on create), and only then marks the
approval executed with ledger action `role.created_and_verified` /
`role.updated_and_verified`. Policy re-checks the approval kind and payload
hash at execution time; a tampered payload fails permanently with
`invalid_payload`. Transient failures retry with the same key
(`role.execution_retrying`), permanent failures mark `failed`
(`role.execution_failed`), and a revoked key or missing `roles:write` scope
blocks (`role.execution_blocked`) until reconnect + explicit retry.

### Assessment invitation emails + follow-ups (Vaultio API)

Vaultio's `vaultio-api` (vaultio.2 repository) exposes two scope-gated
(`assessment:invite`) endpoints that use Vaultio's existing
`send-transactional-email` infrastructure:

- `POST /assessment-invitations/:id/send` — body `{ candidate_id, consent: {
  confirmed: true, basis }, custom_message? }`; emails the `assessment-invite`
  template to the candidate (email resolved server-side) and returns `{ sent,
  delivery: "email_sent", recipient_masked, message_id, sent_at }`.
- `POST /assessment-invitations/:id/follow-up` — body `{ candidate_id,
  custom_message? }`; refuses candidates who already completed the assessment
  (`409 assessment_already_completed`), enforces a per-candidate cooldown
  (`429 follow_up_too_soon`), and emails the `assessment-follow-up` reminder
  template.

Both require an `Idempotency-Key` header and replay the original response on
retry. Xeera tracks deliveries in `invitation_deliveries` and checks assessment
status through `vaultio.get_evidence` (`assessment_attempts`).

### Ledger

`GET /api/ledger?mission_id=&limit=` — append-only audit entries for the active
organisation, newest first, `limit` 1–200 (default 100). Entry fields:
`id`, `organization_id`, `mission_id`, `actor_type` (`user | agent | system |
integration`), `actor_id`, `actor_name`, `action`, `target_type`, `target_id`,
`status`, `explanation`, `evidence`, `created_at`.

### Error codes (Xeera)

`validation_error` (400), `unauthorized` (401), `forbidden` (403),
`talent_account_required` / `company_account_required` (403), `not_found`
(404), `rate_limited` (429), `*_not_pending` / `*_not_resumable` /
`*_not_cancellable` / `pitch_not_approved` / `pitch_already_approved` /
`research_required` / `job_required` / `integration_*` / `missing_scope` /
`account_type_mismatch` / `report_not_ready` / `invalid_credentials` (409),
`consent_required` (422), `insufficient_scopes` (422), `internal_error` (500),
`model_unavailable` (503 — every configured model failed; retry),
`provider_schema` (502), `vaultio_<code>` (502/503 — upstream failures, with
`details.provider_status` and `details.provider_request_id`).

---

## Vaultio API consumed by Xeera

Base URL: `https://qnlvdeozmdoarhmkudwa.supabase.co/functions/v1/vaultio-api/api/v1`
(override with `VAULTIO_API_BASE_URL`). Implemented in the Vaultio repo as Edge
Function `vaultio-api` (`verify_jwt = false`; it authenticates scoped API keys
`vltio_live_<48 hex>` or Supabase user JWTs itself). Vaultio issues per-account
keys: organisation keys for company workspaces and talent keys for personal
talent accounts.

- **Auth:** `Authorization: Bearer <api key>` (or a Supabase JWT for account
  management / OAuth consent).
- **Tenant header:** `X-Organization-Id` for organisation keys (derived by
  Xeera from `GET /me`). Talent keys are scoped by the key itself and never
  send it.
- **Envelope:** `{ "data": …, "pagination"?: { "limit", "next_cursor", "has_more" }, "request_id": "…" }`.
- **Errors:** HTTP status with `{ "error": { "code", "message", "details"? }, "request_id" }`.
- **Pagination:** cursor-based (`limit`, `cursor`); list endpoints return
  top-level `pagination.next_cursor`.

| Method & path | Scope | Notes |
| --- | --- | --- |
| `GET /me` | any valid key | Organisation / talent profile, `account_type`, key name, credential type, scopes, API version. Used on connect, verify and OAuth completion. |
| `GET /roles?limit=&cursor=&status=` | `roles:read` | Roles owned by the key's organisation. |
| `GET /roles/:id` | `roles:read` | Role detail including `required_skills`. Cross-org → 404. |
| `POST /roles` | `roles:write` | Requires `Idempotency-Key`. Body uses the role fields above (no `status`; new roles start `open`); Vaultio applies defaults (`budget 0`, `deadline null`, `job_type contract`, `experience_level mid`, `required_skills []`, `location "Remote"`, `is_remote true`, `benefits []`) and classifies `role_domain` by rules when omitted. Returns `201` with `{ data: roleDto, meta: { question_pool_started }, request_id }`. Replays return the same role with `Idempotent-Replayed: true`; reuse with a different body → 409. |
| `PATCH /roles/:id` | `roles:write` | Requires `Idempotency-Key`. Partial update of the role fields plus `status`; `null`/`""` for `location` becomes `"Remote"`, for `job_type`/`experience_level` clears them. Unknown fields or an empty patch → `400 validation_error`; cross-org or missing role → `404`. Returns `200` with the updated role DTO and `meta.question_pool_started`. Replays with the same key + body return the cached response. |
| `GET /roles/:id/applicants?limit=&cursor=&status=&stage=` | `applicants:read` | Paginated applicants for the role. Xeera requests `limit=50` and follows `next_cursor`. |
| `GET /candidates/:id` | `candidates:read` | Profile + applications (including the role-specific cover letter and `has_cv`). Cross-org candidate → 404. |
| `GET /candidates/:id/evidence?role_id=` | `evidence:read` | Evidence items normalised by Vaultio (see below), evidence graph, assessment attempts. Cross-org → 404. |
| `GET /assessments/:id/results` | `evidence:read` | Completed assessment result and skill evidence (available in the registry; not needed by the MVP screening loop). |
| `POST /assessment-invitations` | `assessment:invite` | Requires `Idempotency-Key` and body `{ role_id, candidate_id, custom_message?, deadline_at?, candidate_cap?, consent: { confirmed: true, basis } }`. Returns the invitation; replays return the same invitation with `Idempotent-Replayed: true`; reuse with a different body → 409. |
| `GET /assessment-invitations/:id` | `roles:read` | Used to independently verify a created invitation. |
| `GET /talent/profile` | `talent:profile:read` | The connected talent's own Vaultio profile and verified-profile settings. Organisation keys get `403 talent_account_required`. |
| `GET /talent/evidence` | `talent:evidence:read` | The connected talent's own `verified_skill_assessments`, evidence items, pending assessments and online-presence status (tokens/emails excluded). |
| `GET /talent/jobs/matches?limit=` | `talent:jobs:read` | The connected talent's `job_recommendations` joined to jobs + keyword-ranked `external_jobs_cache` entries. |
| `POST /oauth/token` | none (PKCE) | Public token exchange: `{ grant_type: "authorization_code", client_id: "xeera", code, code_verifier, redirect_uri }`. Validates the PKCE S256 challenge and one-time 5-minute code, then returns `{ access_token, token_type: "Bearer", scope, credential_type: "api_key", key, account: { type, organization, talent } }` — a freshly issued scoped key shown once. |
| `GET /webhooks/events` | any valid key | Event catalogue and signature requirements (see `docs/WEBHOOKS.md`). |

### Connect Vaultio (OAuth-style consent, PKCE S256)

The browser flow is: Xeera `POST /api/integrations/vaultio/oauth/start` →
redirect to Vaultio `<VAULTIO_APP_BASE_URL>/connect/xeera` with `client_id=xeera`,
`redirect_uri`, `response_type=code`, `code_challenge`,
`code_challenge_method=S256`, `state`, `scope` → the signed-in Vaultio user
approves a company organisation or their talent profile
(`GET/POST /oauth/authorize` on the Vaultio API, JWT-authenticated) → Vaultio
redirects to Xeera's callback with `code` + `state` (or `error=access_denied`)
→ Xeera exchanges the code at `POST /oauth/token` using its stored PKCE verifier
→ the returned key is verified via `/me` and encrypted at rest. The state row is
one-time and expires after 10 minutes; authorization codes are one-time and
expire after 5 minutes. Redirect URIs must be in Vaultio's
`VAULTIO_OAUTH_REDIRECT_URIS` allowlist (`Xeera`'s callback).

### Evidence fields Xeera relies on

Each evidence item: `candidate_id`, `assessment_id`, `role_id`, `skill`,
`status` (`proven | partial | not_assessed`), `evidence_summary`,
`artifact_refs[]`, `assessed_at`, `assessment_version`, `source`, plus optional
`raw_relation` (`supports | contradicts | …`), `confidence`, `scores`. Item-level
statuses are normalised by Vaultio:

- assessment-sourced `supports` → `proven`;
- other supporting/partial relations, repo/work signals or `contradicts` →
  `partial`;
- claimed with no supporting evidence → `not_assessed`;
- nothing → `not_shown`.

Evidence graph rows are public-safe (active, non-private, non-rejected);
contradicting evidence requires human approval in Vaultio. Standalone graded
`verified_skill_assessments` and org-scoped legacy assessment attempts are
included as context only.

### Invitation response fields

`id`, `role_id`, `role_title`, `is_active`, `candidate_cap`, `deadline_at`,
`custom_message`, `invite_url` (`<app>/apply/<token>`), `created_at`,
`updated_at`, `delivery: "link_only_not_sent"`, `delivery_note`. On creation
Xeera also receives `created` and `consent_recorded`.

Xeera's verification step requires: matching `id`, matching `role_id`,
`is_active === true`, and an `http(s)` `invite_url`. Vaultio does not send
email; delivery is the recruiter's responsibility.

### Error mapping in Xeera

| Upstream condition | Xeera behaviour |
| --- | --- |
| 401 | Mark connection `reauthorization_required`; block work; surface `reauthorization_required` |
| 403 | Treat as `missing_scope`; do not retry blindly |
| 404 on candidate/evidence | Record the candidate as unreviewed, not as a negative finding |
| 429 / 5xx / network / timeout | Retryable: client retries reads (3 attempts) then mission fails over to outbox backoff; invitations are not retried inside the client so the outbox owns retries with the same idempotency key |
| 409/422 on invitation create | Permanent failure (`execution_status: failed`), recruiter can retry later with the same key |
| Non-conforming payload | `provider_schema` 502, no state written |
