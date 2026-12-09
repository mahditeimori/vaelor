# Security headers and the CSP migration

Last updated: 2026-12-09

## Where headers live

| Surface | File | Notes |
| --- | --- | --- |
| Static HTML, assets | `public/_headers` | Applied by the Cloudflare Pages asset server. |
| Pages Functions (`/api/**`) | `functions/api/_middleware.ts` | Applied to every function response, including errors. |

The middleware is scoped to `functions/api/` on purpose. A middleware at the root
of `functions/` also runs for every CSS, JS, font and image request, which would
burn the free-plan Function quota on a static page load.

Both files must stay in sync. `wrangler pages dev` and the live deployment read
`public/_headers` after the Astro build copies `public/` into `dist/`.

## Enforced today

| Header | Value | Why |
| --- | --- | --- |
| `X-Content-Type-Options` | `nosniff` | Stops MIME confusion. |
| `X-Frame-Options` | `DENY` | No framing. Also covered by `frame-ancestors` in the CSP. |
| `X-XSS-Protection` | `0` | Disables legacy browser filters that can introduce bugs. |
| `Referrer-Policy` | `strict-origin-when-cross-origin` | Keeps reset tokens in URLs out of third-party referrers. |
| `Permissions-Policy` | sensors, camera, mic, payment disabled | The site uses none of them. |
| `Cross-Origin-Opener-Policy` | `same-origin` | Isolates the browsing context (protects OAuth popups). |
| `X-DNS-Prefetch-Control` | `off` | Avoids leaking visited hosts to DNS prefetch. |
| `Cache-Control: no-store` | on `/api/*`, `/member`, `/owner` | Private data must not be cached by intermediaries. |
| `X-Robots-Tag: noindex` | on `/api/*`, `/member`, `/owner` | Keeps private consoles out of search indexes. |
| `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'; base-uri 'none'` | API responses only | A JSON response never needs to load or run anything. |

## Why the page CSP is report-only

`public/_headers` ships `Content-Security-Policy-Report-Only` with the policy we
intend to enforce. Two legacy pages cannot satisfy it yet:

1. **`public/login.html`** (54 KB) loads `https://cdn.tailwindcss.com` and runs
   a 27 KB inline script, which performs the sign-in, reset and OAuth flows.
   Reset emails and OAuth errors still redirect here, so it cannot be removed
   before it is replaced.
2. **`src/pages/member.astro`** loads the same Tailwind CDN, an inline
   `tailwind.config` block and inline event handlers.
3. Astro also emits one small inline module script on most pages.

Enforcing the policy today would break sign-in and the member desk. Report-only
mode records violations in the browser console without breaking the page, so
the migration can be verified page by page.

## CSP migration checklist (remaining work)

1. Replace the Tailwind CDN with the local build:
   `npm install -D tailwindcss @tailwindcss/cli`, add `src/styles/tailwind.css`,
   generate `public/_astro/tailwind.<hash>.css`, and remove both CDN script tags.
2. Move the `public/login.html` script into `src/scripts/login.ts`, imported from
   `src/pages/login.astro`, and make `/login` render the form directly instead
   of redirecting. Point reset and OAuth links at `/login`.
3. Move `src/pages/member.astro` inline handlers into `src/scripts/member.ts`.
4. Replace inline `<script is:inline>` blocks with module imports; where a small
   bootstrap must stay inline, add its SHA-256 to `script-src`.
5. Change `Content-Security-Policy-Report-Only` to `Content-Security-Policy` in
   `public/_headers`, deploy to a preview branch, and walk every page:
   home, dashboard, terminal, execution, ai, news, docs, member dashboard,
   owner console, login, reset, OAuth callback.
6. Keep the API CSP unchanged; it is already strict.

Generate hashes for any inline script that remains:

```powershell
npm run csp:hashes
```

Keep the hashes only for blocks that must stay inline; remove the rest.

## Verification

```powershell
# Static page headers (local preview)
curl.exe -sI http://127.0.0.1:8788/ | Select-String -Pattern 'content-security|x-frame|referrer|permissions|x-content'

# API headers and request id
curl.exe -sI http://127.0.0.1:8788/api/health | Select-String -Pattern 'content-security|x-request-id|cache-control'

# Cross-site write must be rejected before the handler runs
curl.exe -s -o NUL -w "%{http_code}`n" -X POST http://127.0.0.1:8788/api/auth/logout -H "Origin: https://evil.example"
# expected: 403
```

Live verification after deploy:

```powershell
curl.exe -sI https://vaelor.pages.dev/ | Select-String -Pattern 'content-security|x-frame|referrer'
curl.exe -s https://vaelor.pages.dev/api/health
```

`/api/health?deep=1` performs one KV read and returns `503` when the binding is
unavailable. Use the plain endpoint for uptime monitors so the free-plan read
quota is not consumed.
