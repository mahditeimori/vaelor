# Deployment checklist — status and evidence

Source: the 24-item "Deployment day" checklist (backend/API edition).
Scope: the Cloudflare Pages site and its Pages Functions in this repository.
Hosting constraint: Cloudflare Pages free plan + one KV namespace (`AUTH`).
No Durable Objects, D1, R2 or paid log/metric products are used.

Status legend: **done**, **partial**, **n/a**. See the run commands at the end.

## API security

| # | Item | Status | Evidence / next step |
| --- | --- | --- | --- |
| 1 | Secrets and environment variables | done | No secret is committed; `.env*` and `.dev.vars` are ignored. Secrets arrive through Pages environment variables (`wrangler.toml` documents every name). Structured logs never print a token, password or Authorization value. Rotating a leaked secret is an owner action in the Cloudflare dashboard. |
| 2 | HTTPS and TLS | done | `*.pages.dev` serves a Cloudflare-managed certificate with automatic renewal; `Secure` cookies are set on HTTPS. No custom domain is configured, so there is no proxy hop to audit. |
| 3 | Authentication and token lifecycle | done | Opaque 32-byte session ids in an `HttpOnly; SameSite=Lax; Secure` cookie; 30-day default / 180-day "remember me"; logout deletes the KV record; password change, reset and owner reset bump `sessionVersion`, which invalidates every older session; login rotates a pre-existing session id (fixation). OAuth state is single-use, 10-minute TTL, provider-bound. |
| 4 | Authorization and BOLA | done | Every member route derives identity from the session, never from a client-supplied id. Owner routes require `OWNER_EMAILS`. Strategy source/rule/program keys are never returned to members. `scripts/api-contract-test.mjs` asserts that a member cannot read owner features or the member inventory, that two members' sessions are isolated, and that a password change/reset cannot be used to take over another account. |
| 5 | CORS and CSRF | done | The API emits no `Access-Control-Allow-Origin`. `functions/api/_middleware.ts` rejects every unsafe `/api` request whose `Origin`/`Referer` is not this site, and rejects requests with no origin signal. Cookies are `SameSite=Lax`; JSON bodies are required, so simple form CSRF cannot reach a handler. |
| 6 | Password hashing | done | PBKDF2-HMAC-SHA256, 100 000 iterations (the Workers runtime cap), 16-byte per-user random salt, constant-time comparison. Raw passwords are never stored or logged. Argon2id is not available in the Workers runtime. |
| 7 | Input validation and body limits | done | `readJson` enforces `Content-Length` before buffering and a hard byte cap after reading (256 KB default, 16 KB strategy-run body, 4 KB kill switch, 1 MiB owner upload). An oversized body throws `PayloadTooLargeError`, which middleware maps to `413 payload_too_large`. Middleware rejects >2 MB before a handler runs. Slugs, symbols, intervals, tiers, emails, usernames and passwords have explicit length/format checks. |
| 8 | Injection | done | No SQL and no shell execution. KV keys are built from fixed prefixes plus validated slugs, hashed tokens, server-generated ids or a session id that must match a strict base64url pattern. |
| 9 | Rate limiting | done (best effort) | Per-account and per-IP limits on login, register, forgot, reset, password, owner password reset, OAuth start/callback, strategy upload/delete/run, signal evaluation, subscription request/grant, notifications, member delete, kill switch and identity polling. 429 responses carry `Retry-After`. KV counters are not atomic, so the limit is an abuse brake, not an exact quota; high-volume polling uses per-isolate counters to protect the free write quota. |
| 10 | Dependencies and image security | done | Weekly Dependabot updates for npm and GitHub Actions (`.github/dependabot.yml`), `npm ci` from the committed lockfile in CI, and `npm audit --omit=dev --audit-level=critical` (advisory in CI). The lockfile was upgraded with `npm audit fix`; `npm audit` now reports 0 vulnerabilities. There is no container image. |

## Version, data and recovery

| # | Item | Status | Evidence / next step |
| --- | --- | --- | --- |
| 11 | API contract and OpenAPI | done | `docs/openapi.yaml` (OpenAPI 3.1, 25 paths) documents auth, member, owner, strategy, subscription and MT5 routes with shared `Error`, `AuthPayload`, `PublicStrategy`, `Notification` and rate-limit shapes. Error responses document `Retry-After`, `x-rate-limit-reset` and `requestId`. |
| 12 | Tests and staging | done | `npm test` starts a local `wrangler pages dev` with local KV and runs 49 contract checks: health/headers, CSRF, body ceilings, registration/login, session rotation, member-vs-owner authorization, reset single-use and session invalidation, rate limiting, Pine endpoint validation and private-key non-disclosure. CI runs the suite on every push and PR. Preview branches are the staging surface; leave `PUBLIC_ORIGIN` unset on previews. |
| 13 | Capacity and load test | done | `scripts/load-test.mjs` is a dependency-free load probe with p95 and non-200 thresholds (default 60 requests, concurrency 6, p95 800 ms, 1% errors). It refuses stateful routes unless `--allow-any` is passed, because free-plan KV allows 1 000 writes/day. Thresholds and the free-plan caveat are in the deploy runbook. |
| 14 | Reproducible CI/CD | done | `.github/workflows/ci.yml` runs `npm ci`, the API typecheck, the Functions bundle build, the Astro build and the contract tests on every push/PR. `.github/workflows/deploy.yml` is a manual Pages deploy using repository secrets. Both the Git-integration and manual Wrangler paths are documented in `docs/deploy-runbook.md`. |
| 15 | Database migration | n/a | The data store is KV with no schema. Record shape changes are additive and optional fields; old sessions without `version` are treated as version 0. |
| 16 | Backup and restore | done | `scripts/kv-backup.mjs` pages the KV list endpoint and downloads values with bounded concurrency; the output carries a SHA-256 digest. `scripts/kv-restore.mjs` is dry-run by default, verifies the digest, skips ephemeral sessions/OAuth/reset/rate-limit keys, keeps existing keys unless `--overwrite`, and supports `--apply --verify`. KV has no PITR; the RPO is the backup interval. The restore drill is in `docs/deploy-runbook.md`. |
| 17 | Connections, capacity, privileges | n/a | No database and no connection pool. The only stateful dependency is one KV namespace; the Pages token should be scoped to this project. |

## Failure behaviour

| # | Item | Status | Evidence / next step |
| --- | --- | --- | --- |
| 18 | Timeout, retry, idempotency | done | `fetchWithTimeout` applies a 6–8 s `AbortSignal` to chart, OAuth, Resend and Turnstile calls. Retries are bounded (max 1 for idempotent chart GETs, 0 for token exchange and email), with exponential backoff and jitter. Strategy upload is an upsert by `strategyId`; subscription grant is a set operation; duplicate pending plan requests are deduplicated. |
| 19 | Error handling and stack traces | done | `fail()` strips `detail` from every 5xx. Middleware catches unhandled exceptions, returns `{ ok:false, error:'internal_error', requestId }` and logs the real detail server-side. Expected 4xx errors keep a user-facing explanation. |
| 20 | Health checks and graceful shutdown | done | `GET /api/health` is a no-KV liveness probe; `?deep=1` performs one KV read and returns 503 when it fails. `HEAD` is supported. Pages is serverless, so there is no process to drain; requests are bounded by the platform timeout and all outbound calls have their own timeout. |
| 21 | Observability and alerts | partial | Every API response carries `x-request-id` (the `cf-ray` when present); middleware logs one JSON line with id, method, path, status and duration. Cloudflare analytics covers traffic/errors. `.github/workflows/smoke.yml` runs every six hours and opens/updates a GitHub issue on failure, then closes it after recovery. Detection is up to six hours, not instant, and the free plan has no Logpush/pager; the runbook covers the first response. |

## Rollout and verification

| # | Item | Status | Evidence / next step |
| --- | --- | --- | --- |
| 22 | Rollout and rollback | done | `docs/deploy-runbook.md` covers both deploy paths (GitHub integration and manual Wrangler/dashboard rollback), how to identify the active commit, rollback steps and stop criteria. KV changes are additive, so a rollback needs no data migration; a destructive change is restored from the pre-release backup. |
| 23 | Smoke test after deploy | done | `npm run smoke` checks the public page, login page, static headers, report-only CSP, health, deep health, cross-origin rejection, invalid login, and (when `SMOKE_EMAIL`/`SMOKE_PASSWORD` are set) login, `/me`, logout and session revocation. The deploy workflow and the runbook run it after every deploy. |
| 24 | Post-deploy runbook and owner | done | `docs/deploy-runbook.md` defines the release owner, pre-deploy checks, dashboard locations, stop criteria, first response, rollback, backup/restore drill and a release-log template. |

## Accepted limitations (documented, not hidden)

- **KV counters are not atomic.** Two concurrent requests can both read the same
  count. Limits are deliberately conservative; auth routes also have a
  per-isolate burst brake. Exact global quotas require Durable Objects, which
  are outside the free-plan constraint.
- **KV has no point-in-time recovery.** Backups are logical dumps of every key
  with a prefix, taken on a schedule; the RPO is the schedule interval.
- **PBKDF2 is capped at 100 000 iterations** by the Workers runtime. This is the
  strongest available setting; Argon2id/scrypt are not exposed.
- **The page CSP is report-only** until the legacy login page and member
  dashboard are migrated. API responses already send a strict CSP. See
  `docs/security-headers.md`.
- **No WAF or bot management** is configured beyond Turnstile and rate limits;
  those are paid features on some plans, so the app-level controls carry the load.
- **Alerting is not instant.** The scheduled smoke workflow detects an outage on
  its next six-hour run. GitHub also pauses schedules after 60 days without
  repository activity. Cloudflare's free plan has no Logpush or pager.
- **Free-plan quota.** One KV namespace allows roughly 100 000 reads and
  1 000 writes per day. High-volume polling uses per-isolate counters precisely
  to stay inside that budget; a KV restore or a traffic spike can exhaust it.

## How to run the checks

| Command | What it does | Needs |
| --- | --- | --- |
| `npm run check` | Typecheck `functions/**` + Pine, bundle the Functions | Node 22+ |
| `npm test` | Start a local server and run the 49 contract checks | `dist/` (`npm run build`) |
| `npm run build` | Astro build, including the bridge package | Node 22+ |
| `npm run smoke` | Public + optional authenticated production checks | `SMOKE_EMAIL`/`SMOKE_PASSWORD` for the auth flow |
| `npm run loadtest` | p95/error probe against `/api/health` | network |
| `npm run csp:hashes` | Print hashes for inline scripts during the CSP migration | `dist/` |
| `npm run backup:kv` | Dump every KV key to `backups/` | `CLOUDFLARE_API_TOKEN` (KV read), `CLOUDFLARE_ACCOUNT_ID` |
| `npm run restore:kv -- --file <backup>` | Dry-run restore; add `--apply` | `CLOUDFLARE_API_TOKEN` (KV edit), `CLOUDFLARE_ACCOUNT_ID` |

## Documentation index

- `docs/openapi.yaml` — API contract.
- `docs/deploy-runbook.md` — release, rollback, incident response, backup drill.
- `docs/security-headers.md` — enforced headers and the report-only CSP migration.
- `docs/api-checklist.md` — this file.
