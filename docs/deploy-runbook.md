# Deploy and rollback runbook

Last updated: 2026-12-09
Applies to: `vaelor` on Cloudflare Pages (production: https://vaelor.pages.dev)

This runbook covers both deployment paths because the repository does not
assume a Git integration. Use one path consistently; do not mix them during an
incident.

| Path | When | Who can deploy |
| --- | --- | --- |
| A. Pages Git integration | The Pages project is connected to the GitHub repository | Anyone who can push to `main` |
| B. Manual Wrangler / `deploy` workflow | No Git integration, or an out-of-band deploy is required | Holder of `CLOUDFLARE_API_TOKEN` |

## Release owner

The release owner is the person running this checklist. Record the name in the
release log. That person watches the smoke test, the first ten minutes of
Cloudflare analytics, and decides on a rollback.

## Before deploying

1. `git status` is clean except for intended changes; `.env`, `.dev.vars` and
   `backups/` are never staged.
2. `npm ci` from the lockfile.
3. `npm run check` — typechecks `functions/**` and the Pine runtime, then
   compiles the Pages Functions bundle.
4. `npm run build` — Astro build, including the bridge package.
5. `npm test` — contract tests against a local KV. Requires `dist/` from step 4.
6. `npm run backup:kv` if the release touches stored record shapes, strategies,
   subscriptions or owner settings. Store the file outside the repository.
7. Confirm the secret list in `wrangler.toml` matches the Pages project:
   OAuth ids/secrets, `TURNSTILE_*`, `OWNER_EMAILS`, optional `PUBLIC_ORIGIN`,
   `RESEND_API_KEY`, `MAIL_FROM`, optional `MCP_WORKER_ORIGIN`.
8. Write the commit SHA and intended change into the release log below.

`PUBLIC_ORIGIN` deserves special care: it must equal the origin members use. If
it is set to production while testing a preview URL, same-origin write checks
reject preview sign-ins with 403. Leave it unset on preview branches.

## Path A — Pages Git integration

1. Merge or push to `main`.
2. Open Cloudflare dashboard → Workers & Pages → `vaelor` → Deployments.
3. Wait for the new deployment to report **Success**. The commit SHA on the
   deployment must match `git rev-parse --short HEAD`.
4. Run `npm run smoke -- --base https://vaelor.pages.dev`.
5. Check `/api/health?deep=1` returns 200 (one KV read).

If the build fails, production keeps serving the previous deployment; fix
forward or roll back (below).

## Path B — manual Wrangler

```powershell
npx wrangler login                  # once per machine, or set CLOUDFLARE_API_TOKEN
npm ci
npm run check
npm run build
npx wrangler pages deploy dist --project-name vaelor --branch main
```

The command prints the deployment URL and the aliased production URL. Verify
that `https://vaelor.pages.dev/api/health` reports the new commit (the
`version` field is the first 12 characters of `CF_PAGES_COMMIT_SHA`).

The `deploy` GitHub Actions workflow performs the same steps on
`workflow_dispatch`. It requires repository secrets `CLOUDFLARE_API_TOKEN` and
`CLOUDFLARE_ACCOUNT_ID`, plus the optional `SMOKE_EMAIL` / `SMOKE_PASSWORD` for
the authenticated smoke flow.

## Rollback

Pages keeps previous deployments. Prefer the dashboard rollback: it is faster
and does not require a rebuild.

1. Cloudflare dashboard → `vaelor` → Deployments.
2. Find the last known-good production deployment.
3. **Rollback to this deployment** (or re-deploy its commit through Path A/B).
4. Run `npm run smoke`.
5. Record the rollback and its reason in the release log.

KV changes are additive and optional, so a rollback does not need a data
migration. The one exception is a destructive restore or delete: restore from
the backup taken before the release.

```powershell
# Restore is a dry run until --apply is passed.
npm run restore:kv -- --file backups/kv-<timestamp>.json
npm run restore:kv -- --file backups/kv-<timestamp>.json --apply --verify
```

Sessions are intentionally skipped by default. A rollback does not sign members
out; a restore does not resurrect sessions that were already revoked.

## Post-deploy verification

| Check | Command | Expected |
| --- | --- | --- |
| Public smoke | `npm run smoke` | all checks PASS |
| Liveness | `curl.exe -s https://vaelor.pages.dev/api/health` | `"ok":true` |
| KV readiness | `curl.exe -s "https://vaelor.pages.dev/api/health?deep=1"` | 200 |
| Page headers | `curl.exe -sI https://vaelor.pages.dev/` | `x-frame-options`, `referrer-policy`, report-only CSP |
| API headers | `curl.exe -sI https://vaelor.pages.dev/api/health` | `x-request-id`, strict CSP, `no-store` |
| Cross-site write | `curl.exe -s -o NUL -w "%{http_code}" -X POST https://vaelor.pages.dev/api/auth/logout -H "Origin: https://evil.example"` | `403` |
| Login | Sign in with the smoke account in a private window | member dashboard loads |
| Owner | Sign in as an owner | owner console loads, member inventory lists |

## Stop criteria and first response

Roll back immediately if any of these is true after the deployment:

- `/api/health` is not 200, or `?deep=1` returns 503 for more than two minutes.
- Login or registration returns 5xx for multiple users, or all sessions are
  rejected after a deploy that did not change auth.
- `/api/*` responses are missing `x-request-id`, cache private data, or send a
  CORS header.
- A member can open `/owner` data or see strategy source/rule keys.
- Error rate (Cloudflare analytics → Functions) is more than twice the
  pre-deploy baseline for ten minutes.

First response:

1. Announce the rollback in the release log with the timestamp and commit.
2. Roll back with the dashboard, not a hotfix, unless the fix is a one-line
   config change already reviewed.
3. Preserve evidence: copy the failing request ids (`x-request-id`), the
   deployment id and the relevant Worker logs from the dashboard.
4. If KV is the suspected cause, do **not** restore over production until a
   fresh backup exists; KV has no point-in-time recovery.

## Backups

- Run `npm run backup:kv` before releases that change storage, and at least
  weekly during active development.
- The backup includes password hashes, sessions and reset tokens. Keep it
  encrypted at rest and out of the repository (`backups/` is git-ignored).
- Restore drill (quarterly, against a scratch namespace): restore a backup,
  start `wrangler pages dev`, sign in, check a strategy list. Record the drill
  date in the release log.
- RPO = time since the last backup. RTO = time to run the restore plus a smoke
  test (typically under 15 minutes for a small namespace).
- Free-plan KV allows 1,000 writes/day. A restore of a large namespace can
  exhaust that quota; run it during a maintenance window and check the
  dashboard afterwards.

## Scheduled checks

`.github/workflows/smoke.yml` runs every six hours and opens (or updates) an
issue labelled `smoke` on failure, then closes it after recovery. GitHub
disables schedules after 60 days without repository activity; re-enable from
the Actions tab if that happens.

## Release log

Copy this block into `docs/releases.md` (or the team log) for each release.

```text
Date (UTC):
Release owner:
Commit:
Summary:
KV backup:            yes/no, path:
Pre-deploy check:     pass/fail
Deploy path:          A (Git integration) / B (Wrangler)
Smoke test:           pass/fail, run URL:
Rollback:             no / commit + reason
Notes:
```
