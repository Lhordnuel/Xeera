# Vaultio webhooks: contract and processing design

> **Status:** delivery is not enabled by the Vaultio deployment and Xeera does
> not yet expose an inbound webhook route. This document records the contract
> Vaultio publishes (`GET /webhooks/events`) and the design Xeera will use when
> delivery is enabled. Xeera's current behaviour relies on synchronous reads and
> the durable outbox, not on webhooks.

## What Vaultio publishes

`GET {VAULTIO_API_BASE_URL}/webhooks/events` returns the event catalogue and
signature requirements:

```json
{
  "data": {
    "events": [
      "assessment.invitation.created",
      "assessment.started",
      "assessment.completed",
      "candidate.profile.updated",
      "role.applicant.added",
      "role.applicant.status_changed"
    ],
    "signature": {
      "header": "X-Vaultio-Signature",
      "timestamp_header": "X-Vaultio-Timestamp",
      "scheme": "sha256=<hex HMAC-SHA256 of `${timestamp}.${raw_body}`>",
      "tolerance_seconds": 300,
      "replay_protection": "reject timestamps outside tolerance and deduplicate on event.id"
    },
    "delivery_status": "Event catalogue only. Outbound webhook delivery is not enabled by this deployment."
  }
}
```

| Event | Likely use in Xeera (future) |
| --- | --- |
| `assessment.invitation.created` | Reconcile an approval's execution status if a worker reply was lost |
| `assessment.started` | Refresh a candidate's in-progress note on a report |
| `assessment.completed` | Offer/re-run screening so new verified evidence is reflected |
| `candidate.profile.updated` | Mark existing reports as potentially stale |
| `role.applicant.added` | Offer to refresh a role's screening |
| `role.applicant.status_changed` | Mark coverage as changed; never auto-reject or auto-invite |

Webhooks are **hints that something changed**, not the source of truth. Any
state Xeera acts on is re-read from the Vaultio REST API.

## Signature verification (planned handler)

1. Read the **raw request body bytes** before any JSON parsing; compute over
   exactly those bytes.
2. Read `X-Vaultio-Timestamp` (Unix seconds) and `X-Vaultio-Signature`
   (`sha256=<hex>`). Missing or malformed headers → `401`.
3. Reject timestamps more than **300 seconds** away from current server time
   (limits replay of captured requests).
4. Compute `HMAC-SHA256(secret, `${timestamp}.${rawBody}`)` and compare with the
   supplied hex digest using a constant-time comparison (`crypto.timingSafeEqual`).
   Mismatch → `401`, nothing stored.
5. The signing secret is an inbound-only credential stored like the Vaultio API
   key (encrypted at rest, never logged or returned). Rotate by accepting the
   new secret while the old one is still in its overlap window, then drop the
   old one.

## Dedupe and ordering

- `webhook_events` has `UNIQUE (provider, provider_event_id)` and stores
  `payload_hash`, `received_at`. Inbound handling inserts with
  `ON CONFLICT DO NOTHING` (or `INSERT OR IGNORE`); if no row was inserted the
  event is a duplicate and is acknowledged with `2xx` without reprocessing.
- The event ID comes from the verified payload's `id` (fallback: the
  `X-Vaultio-Event-Id` header if Vaultio adds one when delivery is built).
- Delivery is at-least-once and ordering is not guaranteed. Each event is
  applied idempotently; if an event references state not yet visible (out of
  order), re-read the resource from the API.
- Payloads are untrusted input: validate with Zod, ignore unknown fields, never
  execute or render text from them, and never include payload bodies in logs.

## Response behaviour

- Respond `2xx` quickly after signature verification, dedupe insert and
  enqueueing an internal outbox row (for example `webhook.process`). Do the
  actual work asynchronously through the existing outbox so a slow Vaultio
  read cannot cause webhook retries.
- Non-2xx responses (or timeouts) cause Vaultio to redeliver; duplicates are
  harmless because of the dedupe key.
- A valid event for an unknown organisation/connection is stored and ignored.

## Out of scope today

- Vaultio-side delivery (subscriptions, retries, signing secret issuance).
- The Xeera inbound route and secret-management UI.
- Using webhooks to trigger automatic re-screening or any external action;
  re-runs remain explicit recruiter actions, and invitations remain gated by
  approval + candidate consent.
