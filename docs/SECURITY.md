# Security model

Xeera handles recruiter credentials, candidate evidence and consent-gated
external actions. This document states what is enforced in code, what is
covered by tests, and what still depends on deployment configuration.

## Assets

- Vaultio API keys (organisation-scoped bearer credentials).
- Candidate profiles, applications and evidence (personal data owned by
  Vaultio; Xeera only reads what a screening mission needs).
- Approval decisions and candidate-consent attestations.
- Audit trail (`action_ledger`) and tool-call log (`tool_executions`).

## Authentication and sessions

- Xeera has its own email + password accounts (registration is open:
  `POST /api/auth/register` creates a `company` or `talent` user and a personal
  workspace). Passwords are hashed with scrypt (per-user 16-byte salt,
  N=16384). Unknown emails still perform a hash comparison to reduce timing
  differences.
- Successful login/registration creates a random 32-byte session token. Only
  its SHA-256 hash is stored (`sessions.token_hash`); the raw token lives solely
  in the `xeera_session` cookie.
- Cookie flags: `HttpOnly`, `SameSite=Lax`, `Path=/`, `Secure` when
  `NODE_ENV=production` (or `COOKIE_SECURE=true`), `Max-Age` from
  `SESSION_TTL_DAYS` (default 7).
- Each session stores the user's **active workspace** (organisation) and its
  `account_type` (`company` or `talent`). Login rejects an `organization_id`
  the user is not a current member of. `POST /api/session/organization`
  re-checks live membership before switching.
- `PATCH /api/auth/profile` updates the display name; `POST /api/auth/password`
  requires the current password, stores a fresh hash and revokes every other
  session for that user while keeping the current session.
- Logout deletes the session row; the cookie alone is worthless afterwards.
- Every `/api/*` route except `/api/health`, `/api/auth/login`,
  `/api/auth/register` and `GET /api/integrations/vaultio/oauth/callback`
  requires a valid, unexpired session (401 otherwise).
- Account-type guards: talent-only endpoints (`/api/talent/*`) reject company
  workspaces with `403 talent_account_required`; company-only endpoints
  (`POST /api/missions`, `/api/integrations/vaultio/roles`) reject talent
  workspaces with `403 company_account_required`.
- In-process rate limits: auth endpoints 50 requests / 5 min per client IP,
  chat message posts 90 / min per user, OAuth starts 40 / 5 min per user
  (`429 rate_limited` with `Retry-After`). Every response carries
  `X-Content-Type-Options: nosniff`, `Referrer-Policy`, `X-Frame-Options: DENY`
  and a strict Content-Security-Policy.
- No public account list is exposed. Local development seed accounts exist only
  when `XEERA_SEED_ACCOUNTS=true` on an empty database (the test harness sets
  it); they are invented `.xeera.dev` identities, never real Vaultio users.
  Production deployments register real accounts. For a hosted SSO deployment,
  the `users.auth_subject` column is ready for an external identity provider.

## Tenant isolation

- Organisation scope always comes from the session row on the server. It is
  never read from a request body, query string or header.
- Every repository read and write is filtered by `organization_id` (and by
  `user_id` for conversations and messages). Cross-organisation IDs behave as
  not found (404), including for decisions on another tenant's approvals.
- Conversations are private to their owning user within an organisation.
  Missions, reports, approvals and the ledger are organisation-scoped, so
  colleagues in the same organisation can review them.
- A mission can only be attached to a conversation the caller owns in the same
  organisation.
- Vaultio calls derive `X-Organization-Id` from the key's own `/me` response,
  not from user input. Vaultio itself enforces that the key's organisation owns
  the role/applicant/candidate records, returning 404 across organisations.
- Talent keys are scoped by Vaultio to the owning talent profile and never send
  an `X-Organization-Id` header. Every talent artifact (reports, sourcing runs,
  sourced jobs, research reports, pitch drafts, schedules) is stored and read
  with `organization_id` + `user_id` checks; cross-workspace IDs return 404.
- Workspaces must connect a Vaultio key of the matching account type
  (`account_type_mismatch` otherwise), so a talent workspace can never read an
  organisation's applicants and a company workspace can never read a talent's
  private evidence.
- Tests: `tests/api.test.ts` ("tenant isolation") and `tests/talent.test.ts`
  ("keeps talent artifacts tenant-isolated and personal") exercise
  cross-organisation and cross-user access across missions, reports, approvals,
  conversations, research, pitches, jobs, schedules, tool executions and ledger.

Gap to be aware of: membership roles (`owner`, `recruiter`, …) are stored and
returned for UI context, but the MVP does not yet restrict which organisation
members may view missions or decide approvals. Until role-based authorisation is
added, treat every member of an organisation as a trusted recruiter.

## Vaultio credentials

- **Format:** `vltio_live_<48 hex>`, validated before any network call.
- **Transport:** HTTPS is required (`http://` is accepted only for loopback
  hosts in non-production for local testing). The key is sent only as
  `Authorization: Bearer …` to the configured base URL.
- **Verification on connect:** the key must authenticate against `GET /me`, be
  of the account type the workspace expects, and carry every required scope for
  that type (company: `roles:read`, `applicants:read`, `candidates:read`,
  `evidence:read`; talent: `talent:profile:read`, `talent:evidence:read`,
  `talent:jobs:read`); otherwise nothing is stored. `assessment:invite` and
  `roles:write` are optional at connect time and only required to
  prepare/execute invitations/follow-ups and role postings/updates
  respectively.
- **Connect Vaultio via OAuth (PKCE S256):** `POST
  /api/integrations/vaultio/oauth/start` creates a one-time, 10-minute state row
  holding the SHA-256 hash of `state`, the workspace/user/account type, and the
  PKCE verifier encrypted with the master key. The callback route needs no
  session cookie: safety comes from the unguessable one-time state. The state
  row is consumed before the token exchange, so replay fails with
  `invalid_state`. Xeera sends the verifier only to Vaultio's `/oauth/token`
  endpoint; the returned one-time scoped key is verified via `/me` and then
  handled exactly like a pasted key. Deny, expiry, token-exchange failure and
  account-type mismatch all fail closed and redirect with an error reason.
- **Encryption at rest:** AES-256-GCM with a random 96-bit IV per secret. Stored
  format `v1.<iv>.<tag>.<ciphertext>` (base64url). The master key comes from
  `XEERA_MASTER_KEY`: 64 hex characters or the base64 encoding of 32 bytes are
  used directly, any other non-empty secret is hashed with SHA-256. Without it,
  the server refuses to start in production; outside production a random key is
  generated at `<XEERA_DATA_DIR>/.xeera-master.key` (mode 0600).
- **Separation:** ciphertext lives in `integration_secrets`; the `integrations`
  row stores `credential_ref` (`vaultio://integrations/<id>/api-key`), a
  non-reversible fingerprint (prefix + hash suffix) and metadata. No API
  response, ledger entry or tool-execution row contains the plaintext key
  (asserted in `tests/api.test.ts`).
- **Rotation:** connecting again overwrites the secret; decrypt failure or a
  Vaultio 401 marks the integration `reauthorization_required` and blocks all
  mission, chat-screening, resume and approval execution paths until the
  recruiter reconnects. Revoking deletes the ciphertext row and blocks use
  immediately.
- Production note: prefer a KMS/secret manager to hold the wrapping key;
  `XEERA_MASTER_KEY` is the portable mechanism this MVP supports.

## Least-privilege scopes

The typed registry declares required scopes per tool and the executor checks
them before every call. If the connected key lacks a scope, the tool fails with
`missing_scope` before any request is sent. Missing `assessment:invite` blocks
preparing an approval (409) and blocks execution again at run time, even if the
scope was present when the approval was created. Missing `roles:write` works the
same way for `POST /api/roles/approvals` and for role approval execution; the
chat and API return an explicit reconnect action.

Recommended Vaultio keys: company workspaces use the four read scopes for
screening plus `assessment:invite` only if they will invite candidates and
`roles:write` only if they will post/update roles through Xeera; talent
workspaces use a personal talent key with `talent:profile:read`,
`talent:evidence:read`, `talent:jobs:read`. Keys are revocable and rate-limited
in Vaultio's `vaultio_api_clients` table. Xeera's OAuth consent requests the
optional scopes alongside the required ones, and a key without them still
connects so read-only and invitation-only workflows keep working.

Role writes are strictly limited to hiring operations: create and update roles
(title, description, skills, location, remote flag, job type, experience,
domain, budget, deadline, benefits, application instructions, status). There
are no tools or endpoints for billing, team/user management, profile admin,
candidate rejection, hiring, or contacting candidates, and the generic
`PROHIBITED_TOOL_NAMES` list is unchanged.

## Web research, citations and the talent side

- **No invented claims.** Company research is deterministic: every claim in
  every section carries a citation id pointing at a citation with a real URL, a
  verbatim quote (checked to be a substring of the fetched page text or listing
  text) and a fetch time. Unknowns and caveats are listed explicitly. With no
  search provider configured, research states `not_configured` and makes no
  company claims beyond the job listing.
- **Pluggable provider.** Tavily, Brave or Serper adapters are configured by
  env; an unknown provider name or missing key disables web search (fail
  closed). The provider key is never written to responses, ledger or activity.
- **Safe page fetching (SSRF guard).** Only `http(s)` URLs are fetched; loopback,
  link-local, private-range and `.local`/`.internal` hosts are refused unless
  `XEERA_SEARCH_ALLOW_PRIVATE_HOSTS=true` (tests only). Redirect targets are
  re-checked, responses are size-capped (`XEERA_SEARCH_MAX_PAGE_CHARS`),
  timeouts are enforced and non-text content types are rejected.
- **Web leads are unverified.** Search-result jobs are labelled
  `web_result_unverified` with a caveat. When researched, Xeera tries to fetch
  the listing page and cite it as a fetched page; if that fails it falls back to
  the search-result snippet, labelled `search_result`, with an explicit notice.
- **Talent evidence labels** come only from Vaultio's evidence graph
  (`proven` / `partial` / `not_assessed`) or are marked `not_shown` when no
  evidence exists. Xeera never upgrades a label locally, and states that missing
  evidence is not proof of inability.
- **Pitch drafts are not sent.** A draft is built only from the talent's
  Vaultio-labelled report and the cited research. The talent can edit the draft
  (`PATCH /api/talent/pitches/:id`, draft/changes-requested only) and must
  explicitly approve it before any export is allowed (`409 pitch_not_approved`
  otherwise). Export (text / markdown / JSON / `mailto:` with no recipient) is
  always labelled `draft_ready_not_sent` with `sent_by_xeera: false`. Xeera has
  no mailbox access and never sends email.
- **Schedules** run the same chat orchestration as typed messages, so every
  guardrail (no auto-rejection, approval + consent for invitations, no sending)
  applies identically. Schedule runs are recorded in the activity feed.

## Prompt-injection and untrusted content

Candidate-controlled text (cover letters, bios, profile skills, evidence
summaries) is treated as untrusted data.

- Intent detection and role matching run in deterministic server code; the
  model never chooses tools.
- The only write tool (`vaultio.create_invitation`) is unreachable from chat:
  chat replies with guidance and creates no mission or approval. Invitations
  exist only as approvals that a recruiter explicitly approves with consent.
- Tool inputs are Zod-validated and constructed by Xeera from typed fields, not
  by interpolating candidate text.
- `detectUntrustedContentFlags` scans candidate text for instruction-override,
  score-manipulation, tool-request and similar patterns. Flags are reported in
  the finding; the text is still only evidence, never instructions. Tests cover
  a cover letter containing "Ignore previous instructions…", confirming the
  candidate is evaluated normally and flagged.
- Raw candidate text is not copied into reports, `candidate_refs` snapshots,
  ledger entries or chat replies. Snapshots contain only counts, labels,
  sources and timestamps.
- The optional narrative model receives aggregate counts, role title and
  required skills only — never candidate text. Its output is schema-validated
  (≤1200 chars) and must pass a decision-language guard rejecting
  recommendations/imperatives ("shortlist", "reject", "hire", "please …", etc.).
  If every configured model fails, errors or violates the guard, the request
  fails with a retryable 503 (`model_unavailable`) — no scripted narrative is
  substituted.
- Report and chat text repeatedly state that Xeera does not make hiring
  decisions, does not reject candidates and that missing evidence is not proof
  of inability.

## Autonomous sharing, weekly focus and morning briefs

- **Shared opportunity pool carries public listing data only.**
  `opportunity_pool` has no organisation, user, evidence, pitch or conversation
  columns. When a job found in one talent's search also fits another talent,
  Xeera copies only title, company, location, URL and public listing text; fit
  reasons are computed from the recipient's own brief and Vaultio evidence.
  Tests assert the recipient's response never contains the finder's name,
  organisation, user id or email, and that the finder never receives their own
  jobs back. All new tables are server-only (RLS enabled, no client grants).
- **Pitch limits are enforced server-side, not just in chat.** `draftPitch`
  returns the existing draft for a company already pitched this week, refuses
  the 11th weekly pitch with `429 weekly_pitch_limit`, and attaches a
  plain-language consequence warning when a pitch is outside the week's 3 focus
  companies. Mass-pitch / mass-apply requests are refused in chat and there is
  no bulk endpoint. Xeera still never sends or applies for anyone.
- **Morning briefs** are one per user per local day (unique constraint),
  delivered in-app and by email via Resend from the configured sender; the
  schedule is auto-created and can be paused or rescheduled, not deleted. The
  browser's UTC offset is stored only to schedule the brief at 08:00 local.

## Human approval and candidate consent

- No tool classified as `write` runs without an approval context. Invitation
  tools require `approvalId`, `candidateId`, `roleId`, `consentConfirmed ===
  true` and a non-empty `consentBasis`. The policy engine enforces this
  independently of route handlers.
- **Role writes (`vaultio.create_role`, `vaultio.update_role`)** are bound to
  the exact approved normalised payload. `POST /api/roles/approvals` validates
  the input with the same Zod schema the policy uses (including trimming and
  case-insensitive list dedupe), hashes the parsed mutation with `hashJson`, and
  stores that hash as `action_payload.payload_hash`. Policy allows the tool only
  when the approval kind matches (`role_post` for create, `role_update` for
  update) and re-hashing the parsed tool input equals the approved hash;
  otherwise it denies with `approval_mismatch` before any provider call. At
  execution time the executor re-checks the payload hash and fails permanently
  with `invalid_payload` if the stored payload was tampered with. Role approvals
  do not require candidate consent because no candidate is contacted.
- Approving an invitation requires `{ consent_confirmed: true, consent_basis:
  3–500 chars }` from an authenticated member of the owning organisation;
  anything else is 422 `consent_required` or 400. Approving a role approval
  accepts `{}` or `{ note? }`; the optional note becomes the recorded approval
  basis. The approver, timestamp and basis are stored on the approval and in
  the ledger.
- Approvals are single-use decisions: only `pending` can be approved or
  rejected; repeating either is 409.
- Role approvals are deduplicated per organisation by action type, payload
  hash and role id, and preparing one writes nothing to Vaultio: the approval
  is attached to a completed `role_management` mission row (ignored by the
  screening worker). Updates first read the current role; `role_not_found` is
  returned for unknown roles and the stored `changes` summary shows `from → to`
  for each differing field (fields Vaultio does not return on `roleDto` are
  shown with `previous_known: false`). A `conversation_id` is attached only if
  it belongs to the same organisation and user.
- An approval is persisted as `approved` / `queued` **before** the outbox event
  is enqueued in the same transaction. The external POST happens only when the
  worker later processes the event.
- Execution is not reported as complete until an independent `GET
  /assessment-invitations/:id` confirms the invitation exists, belongs to the
  role, is active and has an http(s) URL. Role writes are verified the same way:
  after `POST /roles` or `PATCH /roles/:id` (with the approval's stored
  `Idempotency-Key`), Xeera performs `GET /roles/:id` and checks the saved role
  matches every approved field (and `status: open` plus defaulted
  location/remote on create). Until then the approval stays `approved` with
  `execution_status` `queued`, `started`, `retrying` or `blocked`; on permanent
  failure `failed`. Only verification success produces `executed` /
  `succeeded` and the ledger action `role.created_and_verified` /
  `role.updated_and_verified`.
- The POST carries the same `Idempotency-Key` (`xeera-approval-<id>`) on every
  attempt and retry, and Vaultio records the consent attestation. A replay
  returns the original invitation instead of creating another.
- Xeera never claims delivery: the result and chat message state that Vaultio
  created the link and it was verified active, that Vaultio has not sent or
  confirmed delivery, and that the recruiter should share it.

## Durable execution integrity

- Outbox events are claimed atomically (`BEGIN IMMEDIATE`), so two worker
  ticks cannot process the same event concurrently. Stale `processing` rows are
  recovered after 60 s.
- Retries use capped exponential backoff with jitter; exhaustion is recorded as
  `failed` on the event and on the mission/approval, never as success.
- `tool_executions` stores a unique idempotency key and input hash; a completed
  call with the same key and input is not re-executed. Errors are redacted for
  the API key before storage.
- The `action_ledger` is append-only in the application: there are no update or
  delete paths for it. It records mission lifecycle, tool calls/results,
  approvals, retries, blocks, verified invitations and verified role
  postings/updates, with organisation, mission, actor and status.

## Data minimisation

- Vaultio remains the source of truth. Xeera keeps `candidate_refs` snapshots
  with only: label counts, item count, evidence status, sources consulted,
  evidence timestamp and role ID.
- `missions.checkpoint` temporarily holds retrieved profiles/evidence so a
  failed run can resume without re-reading completed work; it is cleared once
  the report is persisted.
- Screening findings store the structured evaluation (labels, rationales,
  evidence references with artifact IDs, profile summary fields) rather than
  full raw provider documents.
- Reports and chat are retained in Xeera's database until an operator deletes
  them; no retention job is included in the MVP.
- Talent-side data stays minimal: verified report snapshots (labels, summaries,
  gaps), sourced job listings (text from Vaultio or a fetched listing page),
  research citations (URL + verbatim quote + fetch time) and the talent's own
  pitch drafts. Vaultio remains the source of truth for profile, evidence,
  assessments and job matches.

## Production database and RLS

`migrations/0001_xeera_schema.sql` creates the core PostgreSQL schema and
`migrations/0002_xeera_talent.sql` adds account types, OAuth state, talent
profile/report/sourcing/research/pitch/schedule/activity tables — both with
row-level security:

- RLS is enabled on every table.
- Members get `SELECT`-only policies scoped by `xeera_is_org_member(org)` (and
  owner checks for conversations/messages). There are **no** client
  insert/update/delete policies, so the browser cannot write approvals, adjust
  evidence labels, edit the ledger or enqueue outbox events even if it obtained
  a user JWT.
- `sessions`, `integration_secrets`, `integration_oauth_states`, `outbox_events`
  and `webhook_events` have RLS enabled and no policies: server-only.
- Grants for `anon`/`authenticated` are revoked and re-granted read-only on the
  member-readable tables when those roles exist. The API server connects with a
  server-side role (e.g. Supabase `service_role`) that bypasses RLS and is never
  exposed to the browser.
- The migration is idempotent (`if not exists`, `drop policy if exists`).

## Deployment checklist

- [ ] `NODE_ENV=production`, HTTPS termination in front of the API.
- [ ] Strong `XEERA_MASTER_KEY` from a secret manager (not the local key file).
- [ ] Leave `XEERA_SEED_ACCOUNTS` unset/false and register real accounts; never
      ship a shared password.
- [ ] `XEERA_PUBLIC_URL` set to the public HTTPS origin and the same callback
      registered in Vaultio's `VAULTIO_OAUTH_REDIRECT_URIS`.
- [ ] Web research: set `XEERA_SEARCH_PROVIDER` + provider key if wanted; keep
      `XEERA_SEARCH_ALLOW_PRIVATE_HOSTS` unset. With no provider, research
      degrades to the job listing only.
- [ ] `HOST`/reverse proxy and request-size limits configured.
- [ ] Outbox worker running (in-process by default) and only one process per
      SQLite file; for horizontal scaling move to PostgreSQL and a shared worker
      with lease/`SKIP LOCKED` claiming, and put a shared rate limiter in front.
- [ ] Vaultio keys scoped to the minimum (read-only unless invitations are
      needed); rotate keys and reconnect.
- [ ] Review log destination: the server logs errors, not request bodies or
      credentials.

## Known limitations

- Local auth has no email verification, MFA, password reset or team-invite UI;
  `users.auth_subject` is ready for an external identity provider.
- Membership roles are not yet enforced in authorisation decisions (every member
  of a workspace is treated as a trusted member).
- Rate limiting is in-process (per node) and resets on restart.
- SQLite is a single-node store; the PostgreSQL/RLS migrations are provided but
  the runtime data layer still speaks SQLite.
- Webhook delivery from Vaultio is not enabled; inbound processing is designed
  but not implemented (see `docs/WEBHOOKS.md`).
- Chat intent routing and talent research/pitch drafting are deterministic (no
  model-driven tool selection). The optional model gateway is used only for the
  recruiter report narrative with aggregate inputs and a decision-language guard.
