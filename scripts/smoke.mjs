#!/usr/bin/env node
/**
 * Post-deploy smoke test. Dependency-free, safe to run against production.
 *
 *   npm run smoke
 *   npm run smoke -- --base https://vaelor.pages.dev
 *
 * Public checks always run. The authenticated flow runs only when
 * SMOKE_EMAIL and SMOKE_PASSWORD are set; use a dedicated test account.
 *
 * Exit code 0 = every check passed, 1 = at least one failed. Credentials and
 * cookies are never printed.
 */
const base = String(
  (() => {
    const index = process.argv.indexOf('--base');
    return index !== -1 && process.argv[index + 1] ? process.argv[index + 1] : process.env.SMOKE_BASE || 'https://vaelor.pages.dev';
  })(),
).replace(/\/+$/, '');

const email = process.env.SMOKE_EMAIL;
const password = process.env.SMOKE_PASSWORD;
const results = [];
let cookie = null;

async function call(label, pathName, init = {}, check) {
  const started = Date.now();
  let response;
  try {
    response = await fetch(`${base}${pathName}`, {
      redirect: 'follow',
      ...init,
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    results.push({ label, ok: false, detail: `request failed: ${error.message}` });
    return null;
  }
  const ms = Date.now() - started;
  const body = init.method === 'HEAD' ? '' : await response.text();
  let problem = null;
  try {
    problem = check(response, body);
  } catch (error) {
    problem = error.message;
  }
  results.push({ label, ok: !problem, detail: problem || `${response.status} in ${ms}ms` });
  return { response, body };
}

function expectStatus(...allowed) {
  return (response) => (allowed.includes(response.status) ? null : `expected ${allowed.join('/')}, got ${response.status}`);
}

function header(response, name) {
  return response.headers.get(name);
}

console.log(`[smoke] ${base} at ${new Date().toISOString()}`);

await call('home page', '/', {}, (response, body) => {
  if (response.status !== 200) return `expected 200, got ${response.status}`;
  if (!/text\/html/.test(header(response, 'content-type') || '')) return 'expected an HTML page';
  if (!body.includes('Vaelor')) return 'home page looks empty';
  return null;
});

await call('login page', '/login', {}, (response, body) => {
  if (response.status !== 200) return `expected 200, got ${response.status}`;
  if (!/text\/html/.test(header(response, 'content-type') || '')) return 'expected an HTML page';
  if (!/sign in|log in|password/i.test(body)) return 'login page looks empty';
  return null;
});

await call('static security headers', '/', { method: 'HEAD' }, (response) => {
  const required = ['x-content-type-options', 'x-frame-options', 'referrer-policy', 'permissions-policy'];
  const missing = required.filter((name) => !header(response, name));
  return missing.length ? `missing header(s): ${missing.join(', ')}` : null;
});

await call('report-only CSP present', '/', { method: 'HEAD' }, (response) => {
  const csp = header(response, 'content-security-policy-report-only') || header(response, 'content-security-policy');
  return csp ? null : 'no CSP header on the page';
});

await call('health liveness', '/api/health', {}, (response, body) => {
  if (response.status !== 200) return `expected 200, got ${response.status}`;
  if (!header(response, 'x-request-id')) return 'missing x-request-id';
  if (header(response, 'access-control-allow-origin')) return 'API must not send CORS headers';
  if (!header(response, 'content-security-policy')?.includes("default-src 'none'")) return 'API CSP is not strict';
  try {
    const parsed = JSON.parse(body);
    return parsed.ok === true ? null : 'health body is not ok';
  } catch {
    return 'health body is not JSON';
  }
});

await call('health + KV read', '/api/health?deep=1', {}, (response, body) => {
  if (response.status === 503) return 'KV binding is degraded';
  if (response.status !== 200) return `expected 200, got ${response.status}`;
  try {
    return JSON.parse(body).ok === true ? null : 'deep health body is not ok';
  } catch {
    return 'deep health body is not JSON';
  }
});

await call('cross-site write rejected', '/api/auth/logout', {
  method: 'POST',
  headers: { origin: 'https://evil.example', 'content-type': 'application/json' },
  body: '{}',
}, expectStatus(403));

await call('origin-less write rejected', '/api/auth/logout', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: '{}',
}, expectStatus(403));

await call('invalid login rejected', '/api/auth/login', {
  method: 'POST',
  headers: { origin: base, 'content-type': 'application/json' },
  body: JSON.stringify({ identifier: 'smoke-not-a-user@example.invalid', password: 'not-the-password' }),
}, (response) => {
  // 429 means the abuse brake is working; both are healthy outcomes.
  return [401, 429].includes(response.status) ? null : `expected 401/429, got ${response.status}`;
});

if (email && password) {
  const login = await call('test account login', '/api/auth/login', {
    method: 'POST',
    headers: { origin: base, 'content-type': 'application/json' },
    body: JSON.stringify({ identifier: email, password }),
  }, expectStatus(200));
  cookie = login?.response.headers.get('set-cookie')?.split(';')[0] ?? null;
  if (!cookie) {
    results.push({ label: 'test account session', ok: false, detail: 'login returned no session cookie' });
  } else {
    await call('authenticated /me', '/api/auth/me', { headers: { cookie } }, (response, body) => {
      if (response.status !== 200) return `expected 200, got ${response.status}`;
      try {
        const parsed = JSON.parse(body);
        return parsed.ok && parsed.user?.email === email ? null : 'session does not match the test account';
      } catch {
        return 'body is not JSON';
      }
    });
    await call('logout', '/api/auth/logout', {
      method: 'POST',
      headers: { origin: base, cookie, 'content-type': 'application/json' },
      body: '{}',
    }, expectStatus(200));
    await call('session revoked after logout', '/api/auth/me', { headers: { cookie } }, expectStatus(401));
  }
} else {
  console.log('[smoke] SMOKE_EMAIL/SMOKE_PASSWORD not set; skipping the authenticated flow.');
}

const failed = results.filter((r) => !r.ok);
for (const result of results) {
  console.log(`${result.ok ? 'PASS' : 'FAIL'}  ${result.label}  (${result.detail})`);
}
console.log(`[smoke] ${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
