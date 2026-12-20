# Xeera

**Xeera** is Vaultio's conversational work partner — for both sides of hiring.

- **Talent:** tell Xeera the role you want → a short structured intake → connect
  your Vaultio talent account (OAuth approval in Vaultio or a scoped talent key)
  → read your own verified report and gaps with deep links into Vaultio → source
  jobs (Vaultio matches first, optional web search second) → get a cited company
  research report with a concrete solution angle → review a pitch draft built
  only from Vaultio-labelled evidence and cited sources → approve it → copy,
  export or open it in your own mail app. Delivery stays **“draft ready — not
  sent by Xeera”**; Xeera has no mailbox access.
- **Company:** ask Xeera to screen the existing applicants for a Vaultio role.
  Xeera reads the role, applicants, candidate profiles and verified evidence
  from **Vaultio** (the source of truth for all of it), produces an
  evidence-backed screening report with explicit uncertainty, and stops at any
  consequential action until a human has approved it **and** confirmed candidate
  consent.

Xeera never invents company claims, upgrades a skill to verified without Vaultio
evidence, rejects people, or sends messages on its own. Missing evidence is never
treated as proof of inability. Every company research claim carries its source
URL, verbatim quote and fetch time.

This repository is a separate product with its own accounts, data store and
provider keys. Vaultio remains the system of record for roles, applicants,
talent profiles, assessments and evidence; Xeera stores external IDs, minimal
snapshots, its own workflow state, approvals and audit trail locally (SQLite).

## What works end-to-end

1. **Landing page + chat-first onboarding (no signup form)** - logged-out
   visitors meet Xeera on a calm, minimal Vaultio-branded landing page: one
   promise, a live "Tell Xeera what you need…" prompt with her animated face,
   a three-step preview, the two audiences and the evidence labels;
   any prompt or CTA opens the discovery chat with Xeera (Fireworks-powered
   conversation, with DeepSeek as a fallback; no Vaultio data, tools or side
   effects). Xeera's face is the avatar across the landing, discovery chat and
   workspace chat. The chat
   is limited to a rolling allowance (default 25 user messages per 24h, counted
   per device cookie AND per IP until a Vaultio account is connected). Once the
   visitor is ready, Xeera offers **Connect Vaultio account** or **Create
   Vaultio account** (Vaultio signup returns to the OAuth consent screen). The
   OAuth callback auto-provisions the Xeera user + talent/company workspace from
   the Vaultio grant (real email from Vaultio, or a placeholder if absent),
   links Vaultio, imports the discovery conversation and signs the user in.
   **Sign in** is Vaultio-first: **Continue with Vaultio** sends the visitor
   through Vaultio sign-in (or sign-up) and consent, then provisions or links
   the Xeera workspace and signs them in — no separate Xeera password needed.
   Existing email/password accounts can still use the secondary email form.
   Password reset uses one-time hashed links (30-minute expiry): emailed via
   Resend when `RESEND_API_KEY` is configured, or returned directly outside
   production for local testing; if email delivery isn't configured the screen
   says so and points back to Vaultio sign-in. Resetting a password revokes
   every existing session. Expired or revoked sessions anywhere in the app
   return to sign-in with a clear notice.
   On phones the chat switches to an app-style layout: a floating Xeera header
   (conversations menu, Xeera pill, call button), a slide-in conversations
   drawer, clean readable bubbles on a soft canvas, a pill composer with
   **Hold to speak, tap to type** dictation, a quick-actions `+` menu and a
   bottom dock (Chat · Call · Settings) with a round New chat button.
2. **Chat + Settings only** — a Vaultio-branded, mobile-first chat assistant with
   inline cards for everything (intake, connect, verified report, jobs, company
   research, pitch drafts, schedules, mission status, screening reports and
   approval cards). Settings holds the Vaultio connection, schedules, and
   **What Xeera remembers** — durable notes it learns about each person across
   chats (preferences, style, facts, opinions, goals), which the user can add,
   delete or clear at any time. In chat, saying “remember …” or “forget …”
   updates the same notes. Xeera has a real voice: opinionated, direct, willing
   to push back and hold its position, and it doesn't funnel casual messages
   into a workflow menu.
2. **Connect Vaultio** — approve read-only access in Vaultio (OAuth-style
   authorize + PKCE S256 + one-time code) or paste a scoped per-account API key
   from Vaultio → Settings → API access. Company keys get roles/applicants/
   candidates/evidence read (plus optional `assessment:invite`); talent keys get
   `talent:profile:read`, `talent:evidence:read`, `talent:jobs:read`. Keys are
   verified live against `/me`, encrypted at rest (AES-256-GCM) and never shown
   again. Workspaces are `company` or `talent`, and keys must match the workspace.
3. **Talent flow** — intake → connect → verified report → job sourcing →
   company research → pitch draft → human approval → export. Job sourcing first
   asks whether to scan **Vaultio jobs** (Vaultio matches and cached external
   listings only) or **across the net** (public job boards — Wellfound, YC Work
   at a Startup, Jobberman, Greenhouse, Lever, Ashby and more as fallback — via
   the configured search provider: Firecrawl / Tavily / Brave / Serper). It
   never mixes the two or scans before the choice. Conversational intake answers
   (“i am looking for a software engineering role in san fransico”, hybrid/
   relocate, “mid level 4 years”) are normalized into a clean role phrase, city,
   seniority and skill list before querying (`talent/searchBrief.ts`). Across
   the net scans board-targeted queries, rejects aggregator/non-board hosts,
   fetches the top board listings to confirm each page is open, single-vacancy
   and the right role (dropping 404/410/closed/redirect-to-index pages), and
   picks your **top 3 fits** (Vaultio jobs keeps up to 5 matches), with visible
   reasons and fit scores instead of dumping every hit. Company research runs
   separate queries for the company overview, role, employee reviews (Glassdoor/
   Indeed/AmbitionBox), customer reviews (Trustpilot/G2/Capterra), LinkedIn,
   X/Reddit and news, balances page fetches across those categories, and quotes
   only verbatim passages from fetched pages. Customer-complaint sentences from
   fetched review/community pages are extracted as separate cited pain points
   (employee-review hosts only count with explicit customer/product context).
   Before the pitch, Xeera asks the candidate up to three deterministic
   questions — up to two on how they would solve the top cited customer pain
   points plus one on the top listing requirement — and skips straight to the
   draft on request. Saved answers are the candidate's own proposed approach
   (stored on the report, never upgraded to verified evidence) and are passed
   into the pitch prompt and deterministic draft. With no search provider
   configured, research says so and stays limited to the job listing. Optional enrichment
   providers (Sprout Data firmographics, Hunter and Monid.ai suggested public
   contacts, Firecrawl/Monid page-fetch fallbacks) attach a company profile,
   suggested outreach contacts, and up to three public decision-makers likely to
   hire; pitch drafts include personalised versions for those recipients. Lead
   finding falls back automatically: if Hunter fails or returns no hiring
   contact, Monid people search runs; if that also fails or finds nobody
   relevant, Sprout Data people search runs (scoped to the company domain);
   if that fails or finds nobody relevant, the configured web search provider
   is queried for public LinkedIn profiles with a hiring/people role (no
   email, clearly caveated). Every
   key is optional and fails soft; suggested contacts are public professional
   data or provider suggestions, never consent, and nothing is sent
   automatically.
4. **Recruiter flow** — “Screen the Appointment Sitter applicants.” Xeera matches
   the role, offers choices when ambiguous, or accepts a role chip; a durable
   mission pages through applicants, reads profiles and evidence, labels every
   requirement `proven`, `partial`, `not_shown` or `not_assessed`, and posts the
   report as an inline card in chat.
5. **Approve, then Vaultio emails the invite** - from a completed report a
   recruiter can prepare an assessment invitation for one candidate (or say
   "Invite <name>" in chat). Nothing is created or sent until a recruiter
   approves it and attests that the candidate consented (with a basis). The
   outbox worker creates the invitation with an `Idempotency-Key`, verifies it
   with an independent `GET`, then asks Vaultio to email the invitation link to
   the candidate through Vaultio's existing transactional email service
   (`send-transactional-email`). The verified link and masked recipient are
   saved on the approval and in `invitation_deliveries`.
   **Follow-ups:** Xeera checks Vaultio for each invited candidate's assessment
   status (via `assessment_attempts`) and, when asked ("follow up with pending
   candidates" / "who hasn't taken the assessment?"), reports who hasn't
   completed it and prepares one human-approved batch of gentle reminders.
   Follow-ups reuse the consent recorded with the original invitation, are
   capped (`XEERA_FOLLOW_UP_MAX`, default 2) and spaced out
   (`XEERA_FOLLOW_UP_COOLDOWN_HOURS`, default 20); Vaultio enforces its own
   cooldown and never reminds a candidate who already completed the assessment.
6. **Schedules** — recurring prompts (“every Monday at 09:00 find new jobs”, or
   via Settings) run in a fresh conversation through the same chat guardrails.
   The **morning brief** is auto-on for every user at 08:00 local time: it
   appears in Schedules (reschedule or pause it there), and each morning
   delivers a new in-app chat brief plus an email from
   `hello@xeera.vaultio.tech`. Talent briefs cover the week's focus companies,
   newly shared opportunities and pitch status; recruiter briefs cover
   missions, pending approvals and follow-ups.
7. **Autonomous work (talent)** — runs through the same worker and guardrails:
   - **Weekly 3-company focus.** Each Monday Xeera proposes 3 companies from
     your research/shortlist (scanning for more when it's thin), researches them
     with cited sources and builds a grounded solution plan (company need →
     proposed approach → proven evidence to lead with → outreach angle). You
     confirm the 3, refine each solution in chat (“changes for focus 2: …”) and
     can swap any company during the week.
   - **Shared public opportunities.** When a job found in one talent's search
     also fits another talent's brief/evidence, only the public listing (title,
     company, location, URL, listing text) enters a shared pool and is matched
     to the other talent from their own profile — never anyone's identity,
     evidence, pitch or conversation. Shared opportunities appear in the
     morning brief and can be researched like any job.
   - **Strict anti-spam rules.** Xeera never does mass pitches or mass
     applications and never sends or applies for anyone. Pitch drafts are one
     per company with a hard cap of 10 per week; going beyond the week's 3
     focus companies triggers a plain-language warning about the consequences
     of spreading thin.
8. **Resilience** — mission checkpoints, outbox events and schedules live in the
   database. Transient Vaultio failures retry with exponential backoff and resume
   from the page they reached. Exhausted retries are reported as `failed`, never
   as `completed`. Revoked or rejected credentials block work and say how to
   recover.

## Stack

- **TypeScript** everywhere, one package.
- **API**: [Hono](https://hono.dev) on Node (`@hono/node-server`), Zod validation.
- **Storage**: SQLite via Node's built-in `node:sqlite` (no Docker needed).
  `migrations/0001_xeera_schema.sql` mirrors the schema in PostgreSQL with RLS.
- **Durable work**: transactional outbox + in-process worker, same process.
- **Web**: React 19 + Vite, served by the API from `dist/` after a build.
- **Tests**: Vitest against a fake Vaultio HTTP server.

Requires Node **>= 22.5** (developed on Node 26).

## Quick start

```powershell
cd C:\Users\vokeu\xeera
npm install
Copy-Item .env.example .env    # optional; defaults work for local development
npm run dev:api                # API + worker on http://127.0.0.1:8787
npm run dev:web                # in a second terminal: UI on http://localhost:5173
```

Or build the UI once and run everything from the API process:

```powershell
npm run build                  # writes dist/
npm start                      # http://127.0.0.1:8787 serves API and UI
```

### Local development accounts

The product ships no public demo accounts. Create an account on the sign-in
screen (talent or company) and connect your own Vaultio account in **Settings**
(OAuth approval in Vaultio, or paste a per-account key from Vaultio → Settings →
API access).

For automated tests only, setting `XEERA_SEED_ACCOUNTS=true` on an **empty**
database seeds invented `.xeera.dev` identities (never real Vaultio users):
`owner@acme.xeera.dev`, `recruiter@acme.xeera.dev` (Acme Labs),
`owner@beta.xeera.dev`, `recruiter@beta.xeera.dev` (Beta Labs) and
`maya@talent.xeera.dev` (talent), all with the password from
`XEERA_SEED_PASSWORD` (default `xeera-local-dev`). The Vitest harness uses these
with its own password.

## Deploy (Cloudflare Workers + Supabase Postgres)

Xeera runs as a Cloudflare Worker (`src/server/cloudflare.ts`) with the SPA served
from the Worker's static assets (`dist/`), and Supabase Postgres as the database.

- **Bindings/vars** live in `wrangler.jsonc`: `HYPERDRIVE` (Cloudflare Hyperdrive
  config pointing at the Xeera Supabase database — query caching must stay
  disabled so reads after writes are never stale), `NODE_ENV=production`,
  `XEERA_PUBLIC_URL`, and the Vaultio API/app URLs.
- **Secrets** (set with `wrangler secret put <NAME> --name xeera` or the
  dashboard): `XEERA_MASTER_KEY` (64 hex / base64 32-byte key), `FIREWORKS_API_KEY`
  (optional LLM gateway — see below), `DEEPSEEK_API_KEY` (optional fallback
  model when Nexus fails), `RESEND_API_KEY` (password-reset emails;
  sender is `XEERA_EMAIL_FROM`, set in `wrangler.jsonc` to
  `Xeera <hello@xeera.vaultio.tech>` on the verified Xeera sending domain)
  and optionally `DATABASE_URL` (fallback if
  not using Hyperdrive), search-provider keys (`TAVILY_API_KEY` /
  `BRAVE_API_KEY` / `SERPER_API_KEY` / `FIRECRAWL_API_KEY` / `MONID_API_KEY`)
  and optional enrichment keys (`FIRECRAWL_API_KEY`, `HUNTER_API_KEY`,
  `MONID_API_KEY`, `SPROUTS_API_KEY`).
- **LLM (Fireworks AI + DeepSeek fallback)**: the model gateway
  (report narrative, discovery chat and workspace chat replies) uses Fireworks'
  OpenAI-compatible API (`MODEL_PROVIDER=fireworks`,
  `MODEL_BASE_URL=https://api.fireworks.ai/inference/v1`, `MODEL_NAME=nexus` —
  the Nexus router, which Fireworks' Nexus plan grants by default; pin a
  specific `accounts/fireworks/models/...` ID if your plan allows it). It
  activates when `FIREWORKS_API_KEY` is set. When `DEEPSEEK_API_KEY` is also
  set, DeepSeek's OpenAI-compatible API (`https://api.deepseek.com`,
  `deepseek-flash` by default; override with `DEEPSEEK_MODEL` /
  `DEEPSEEK_BASE_URL`) is tried as a fallback whenever Nexus fails, errors,
  times out or returns output rejected by the guardrails. If every configured
  model fails, Xeera returns an honest, retryable `503 model_unavailable` —
  it never substitutes a canned answer. `MODEL_PROVIDER=deterministic` is an
  explicit offline/test mode only. Models only write chat text and the short
  aggregate-count narrative — labels, ranking, research claims and pitch
  content remain deterministic and evidence-checked.
- **Migrations**: apply `migrations/0001_xeera_schema.sql` through
  `0009_xeera_autonomy.sql` to the Supabase database (e.g.
  `supabase db query --linked --file migrations/0001_xeera_schema.sql`).
  `0007` adds `signin_oauth_states` for **Continue with Vaultio** sign-in;
  `0008` adds server-only `user_memories` (RLS enabled, no client grants) for
  per-user notes Xeera carries across conversations.
- **Worker runtime notes**: services and a single `pg` client are created per
  request and disposed via `ctx.waitUntil` (Workers sockets cannot cross request
  boundaries). A cron trigger (`* * * * *`) runs `scheduled()` which drains the
  durable outbox and due schedules. Static assets are served by Cloudflare and
  `/api/*` is routed to the Worker first (`assets.run_worker_first`).
- **Build/deploy**: `npm run build` then `npx wrangler deploy` (Cloudflare
  Workers Builds with the repo also works: build command `npm run build`,
  deploy command `npx wrangler deploy`).

## Tests and checks

```powershell
npm run typecheck
npm test                       # full Vitest suite (Postgres integration tests skip without a database)
npm run build
```

The suite covers the evaluator labels, policy validation, narrative guard,
authentication and organisation switching, credential encryption/revocation,
cross-tenant isolation, end-to-end screening with real cursor pagination and
checkpoint resume, approval/consent gate, invitation idempotency and
verification, outbox backoff and exhaustion, reauthorization blocking, account
types and registration, OAuth PKCE connect (success, deny, expiry, replay,
token failure), the full talent flow (intake → report → jobs → research → pitch
→ approval → export), cited web research with a local fixture provider,
job-board scanning and shortlist curation, review/social research sections,
decision-maker enrichment and recipient pitch drafts, honest degradation when
research is not configured or pages fail, schedules, and activity/computer
snapshots.

## Repository map

```
src/
  shared/            domain types, evidence vocabulary, scopes, talent/research/card types
  server/
    index.ts         HTTP server entry + graceful shutdown
    app.ts           Hono routes, error mapping, static UI
    auth.ts          sessions, registration, local dev seed, memberships, account types
    config.ts        env loading
    crypto.ts        AES-256-GCM credential encryption, scrypt, tokens
    db.ts            SQLite schema + helpers
    context.ts       service wiring
    activity.ts      append-only activity feed ("Xeera's computer")
    vaultio/         HTTP client: auth, retries, timeouts, OAuth token exchange, talent reads
    integrations/    connect/verify/revoke, OAuth PKCE state, encrypted secret storage
    agent/           typed tool registry (company + talent), policy engine, audited executor
    screening/       deterministic evidence evaluator
    model/           optional narrative gateway + decision-language guard
    missions/        durable screening orchestration + report builder
    approvals/       consent-gated approvals and verified invitation execution
    talent/          intake, verification report, job sourcing, cited research, pitch drafts,
                     weekly focus + solution plans, shared public opportunity matching
    briefs/          morning brief generation (in-app conversation + Resend email)
    research/        pluggable search provider (Tavily/Brave/Serper/Firecrawl/Monid), safe page
                 fetch with Firecrawl/Monid fallbacks, enrichment adapters (Sprout Data,
                 Hunter, Monid.ai)
    schedules/       recurring prompts + next-run computation
    memory/          per-user durable notes (extraction, dedupe, forget/clear)
    chat/            conversational orchestration for recruiter + talent flows
    worker/          outbox primitives + worker loop (also ticks schedules)
  web/               React UI: Vaultio-branded chat + settings only, inline cards
tests/               Vitest suites + fake Vaultio (company/talent/OAuth) + test environment
migrations/          PostgreSQL schema with RLS (0001 core, 0002 talent, 0008 user memory)
docs/                architecture, security, API contract, webhooks
```

## Documentation

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — components, mission lifecycle,
  evidence normalisation, durability and recovery.
- [docs/SECURITY.md](docs/SECURITY.md) — auth, tenant isolation, credential
  handling, prompt-injection defence, approval policy, RLS and audit.
- [docs/API.md](docs/API.md) — Xeera HTTP API and the Vaultio endpoints it uses.
- [docs/WEBHOOKS.md](docs/WEBHOOKS.md) — Vaultio event catalogue, signature
  verification and dedupe design (delivery is out of MVP scope).

## Scope and non-goals

Intentionally not built yet: sending email or any other outbound message (pitch
delivery is a send-ready draft you copy/export/mailto yourself), WhatsApp or
other channels, model-driven chat routing (intents are deterministic), a
separate dashboard/analytics surface, and Vaultio webhook delivery. Xeera does
not discover candidates, reject or hire anyone, or upgrade evidence labels
without Vaultio data.
