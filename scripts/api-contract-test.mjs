#!/usr/bin/env node
/**
 * API contract tests against a local `wrangler pages dev` instance.
 *
 *   npm run build        # produces dist/
 *   npm test             # starts a local server with local KV, runs the suite
 *
 * No Cloudflare account, network access or production data is involved: the
 * server writes to `.wrangler/contract-state` and the market-data worker is
 * not called because no strategies are installed. Every account created here
 * is random and local.
 *
 * The suite is the executable form of docs/api-checklist.md:
 *   - health and headers
 *   - CSRF / origin enforcement and body ceilings
 *   - registration, login, session rotation
 *   - authorization: a member can never reach owner routes
 *   - reset tokens: single use, all sessions invalidated
 *   - rate limiting and Retry-After
 *   - Pine strategy endpoints reject malformed input without leaking internals
 */
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const port = Number(process.env.CONTRACT_PORT || 8799);
const base = `http://127.0.0.1:${port}`;
const dist = path.join(root, 'dist');
const wranglerScript = path.join(root, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
/** Isolated local KV so repeated runs never inherit rate-limit counters. */
const persistTo = path.join(root, '.wrangler', 'contract-state');

if (!existsSync(path.join(dist, 'index.html'))) {
  console.error('[contract] dist/ is missing. Run `npm run build` first.');
  process.exit(2);
}

function namespaceFromWrangler() {
  const toml = readFileSync(path.join(root, 'wrangler.toml'), 'utf8');
  const match = toml.match(/\[\[kv_namespaces\]\][\s\S]*?\bid\s*=\s*"([^"]+)"/);
  if (!match) throw new Error('cannot find the KV namespace id in wrangler.toml');
  return match[1];
}
const namespaceId = process.env.KV_NAMESPACE_ID || namespaceFromWrangler();

const results = [];
function check(name, condition, detail = '') {
  results.push({ name, ok: Boolean(condition), detail });
  console.log(`${condition ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
}

const serverLines = [];
let server = null;

function stripAnsi(value) {
  return value.replace(/\u001b\[[0-9;]*m/g, '');
}

async function waitForServer(timeoutMs) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (server.exitCode !== null) throw new Error(`wrangler exited with code ${server.exitCode}`);
    const text = stripAnsi(serverLines.join(''));
    const match = text.match(/Ready on (https?:\/\/[^\s]+)/);
    if (match) {
      // Prefer the URL wrangler reports, but keep our requested port.
      return match[1];
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  throw new Error(`server did not become ready within ${timeoutMs}ms`);
}

async function stopServer() {
  if (!server || server.exitCode !== null) return;
  if (process.platform === 'win32') {
    try {
      spawn('taskkill', ['/pid', String(server.pid), '/T', '/F'], { stdio: 'ignore' });
    } catch {
      server.kill('SIGKILL');
    }
  } else {
    try {
      process.kill(-server.pid, 'SIGTERM');
    } catch {
      server.kill('SIGTERM');
    }
  }
  await Promise.race([
    new Promise((resolve) => server.once('exit', resolve)),
    new Promise((resolve) => setTimeout(resolve, 5000)),
  ]);
}

async function request(pathname, { method = 'GET', headers = {}, body, redirect = 'manual' } = {}) {
  const response = await fetch(`${base}${pathname}`, {
    method,
    headers,
    body,
    redirect,
    signal: AbortSignal.timeout(20_000),
  });
  const text = await response.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    // Non-JSON responses are expected for pages.
  }
  const cookies = response.headers.getSetCookie?.() ?? [];
  return { status: response.status, headers: response.headers, text, json, cookie: cookies[0]?.split(';')[0] ?? null };
}

const origin = base;
const jsonHeaders = { origin, 'content-type': 'application/json' };

function jsonBody(value) {
  return JSON.stringify(value);
}

function suffix() {
  return `${Date.now().toString(36)}${randomBytes(3).toString('hex')}`;
}

async function register(label, tag) {
  const email = `contract-${label}-${tag}@example.com`;
  const password = `contract password ${tag}`;
  const response = await request('/api/auth/register', {
    method: 'POST',
    headers: jsonHeaders,
    body: jsonBody({ email, password, name: `Contract ${label}` }),
  });
  return { email, password, response, cookie: response.cookie };
}

async function login(identifier, password) {
  return request('/api/auth/login', {
    method: 'POST',
    headers: jsonHeaders,
    body: jsonBody({ identifier, password }),
  });
}

function sessionCookie(response) {
  return response.cookie;
}

function currentEmail(response) {
  return response.json?.user?.email ?? null;
}

function cookieHeaders(cookie, extra = {}) {
  return { ...extra, cookie };
}

function parseError(response) {
  return response.json?.error ?? null;
}

try {
  rmSync(persistTo, { recursive: true, force: true });
  server = spawn(
    process.execPath,
    [wranglerScript, 'pages', 'dev', 'dist', '--port', String(port), '--ip', '127.0.0.1', '--persist-to', persistTo],
    {
      cwd: root,
      env: { ...process.env, CI: '1', WRANGLER_SEND_METRICS: 'false' },
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  server.stdout.on('data', (chunk) => serverLines.push(chunk.toString()));
  server.stderr.on('data', (chunk) => serverLines.push(chunk.toString()));

  await waitForServer(90_000);
  console.log(`[contract] local server ready on ${base}`);

  /* ---------- health, headers, static surface ---------- */
  const health = await request('/api/health');
  check('health is 200', health.status === 200, String(health.status));
  check('health body is ok', health.json?.ok === true);
  check('health carries x-request-id', Boolean(health.headers.get('x-request-id')));
  check(
    'API CSP is default-src none',
    (health.headers.get('content-security-policy') || '').includes("default-src 'none'"),
  );
  check('API sends no CORS origin', !health.headers.get('access-control-allow-origin'));

  const deep = await request('/api/health?deep=1');
  check('deep health reads KV', deep.status === 200 && deep.json?.ok === true, String(deep.status));

  const home = await request('/');
  check('home page is 200', home.status === 200, String(home.status));
  check('home has frame protection', Boolean(home.headers.get('x-frame-options')));
  check('home has report-only CSP', Boolean(home.headers.get('content-security-policy-report-only')));

  /* ---------- CSRF and body ceilings ---------- */
  const crossOrigin = await request('/api/auth/logout', {
    method: 'POST',
    headers: { origin: 'https://evil.example', 'content-type': 'application/json' },
    body: '{}',
  });
  check('cross-site write is rejected', crossOrigin.status === 403, String(crossOrigin.status));

  const noOrigin = await request('/api/auth/logout', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  check('origin-less write is rejected', noOrigin.status === 403, String(noOrigin.status));

  const oversized = await request('/api/auth/login', {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify({ email: 'a'.repeat(2_100_000) }),
  });
  check('middleware caps the body at 2 MB', oversized.status === 413, String(oversized.status));

  /* ---------- accounts, sessions, authorization ---------- */
  const tag = suffix();
  const accountA = await register('a', tag);
  const accountB = await register('b', tag);
  check('register A is 201', accountA.response.status === 201, String(accountA.response.status));
  check('register B is 201', accountB.response.status === 201, String(accountB.response.status));
  check('register sets an HttpOnly session', Boolean(accountA.cookie) && accountA.response.headers.get('set-cookie')?.toLowerCase().includes('httponly'));

  const loginA1 = await login(accountA.email, accountA.password);
  const loginA2 = await login(accountA.email, accountA.password);
  const loginB1 = await login(accountB.email, accountB.password);
  check('login A1 is 200', loginA1.status === 200, String(loginA1.status));
  check('login A2 is 200', loginA2.status === 200, String(loginA2.status));
  check('login B1 is 200', loginB1.status === 200, String(loginB1.status));
  const a1 = sessionCookie(loginA1);
  const a2 = sessionCookie(loginA2);
  const b1 = sessionCookie(loginB1);
  check('each login gets a distinct session id', new Set([a1, a2, b1, accountA.cookie]).size === 4);

  const meA = await request('/api/auth/me', { headers: cookieHeaders(a1) });
  const meB = await request('/api/auth/me', { headers: cookieHeaders(b1) });
  check('A reads A', meA.status === 200 && currentEmail(meA) === accountA.email);
  check('B reads B', meB.status === 200 && currentEmail(meB) === accountB.email);

  const ownerFeatures = await request('/api/owner/features', { headers: cookieHeaders(a1) });
  const ownerMembers = await request('/api/owner/members', { headers: cookieHeaders(a1) });
  check('member cannot read owner features', ownerFeatures.status === 403, String(ownerFeatures.status));
  check('member cannot list owner members', ownerMembers.status === 403, String(ownerMembers.status));
  check('owner denial is explicit', parseError(ownerFeatures) === 'not_owner' || parseError(ownerFeatures) === 'not_authenticated');

  const noSession = await request('/api/auth/me');
  check('anonymous /me is 401', noSession.status === 401, String(noSession.status));

  /* ---------- password change rotates only this browser ---------- */
  const changed = await request('/api/auth/password', {
    method: 'POST',
    headers: cookieHeaders(a1, jsonHeaders),
    body: jsonBody({ currentPassword: accountA.password, newPassword: `${accountA.password} v2` }),
  });
  const a3 = sessionCookie(changed);
  check('password change is 200', changed.status === 200, String(changed.status));
  check('password change rotates the acting session', Boolean(a3) && a3 !== a1);
  check('old A1 session is dead', (await request('/api/auth/me', { headers: cookieHeaders(a1) })).status === 401);
  check('other A2 session is dead', (await request('/api/auth/me', { headers: cookieHeaders(a2) })).status === 401);
  check('B session survives A password change', (await request('/api/auth/me', { headers: cookieHeaders(b1) })).status === 200);
  check('new A3 session works', (await request('/api/auth/me', { headers: cookieHeaders(a3) })).status === 200);

  /* ---------- reset token: single use, invalidates every session ---------- */
  const loginB2 = await login(accountB.email, accountB.password);
  const b2 = sessionCookie(loginB2);
  const resetToken = `contract-reset-${randomBytes(16).toString('hex')}`;
  const tokenHash = createHash('sha256').update(resetToken).digest('hex');
  const recordPath = path.join(tmpdir(), `.vaelor-contract-reset-${tag}.json`);
  writeFileSync(recordPath, JSON.stringify({ email: accountB.email, at: Date.now() }), 'utf8');
  try {
    execFileSync(
      process.execPath,
      [wranglerScript, 'kv', 'key', 'put', '--namespace-id', namespaceId, '--local', '--persist-to', persistTo, `rst:${tokenHash}`, '--path', recordPath],
      { cwd: root, stdio: 'ignore', env: { ...process.env, WRANGLER_SEND_METRICS: 'false' } },
    );
  } finally {
    try {
      rmSync(recordPath, { force: true });
    } catch {
      // best effort
    }
  }

  const resetBody = jsonBody({ token: resetToken, password: 'reset contract password' });
  const reset = await request('/api/auth/reset', { method: 'POST', headers: jsonHeaders, body: resetBody });
  check('reset with a valid token is 200', reset.status === 200, String(reset.status));
  check('reset kills session B1', (await request('/api/auth/me', { headers: cookieHeaders(b1) })).status === 401);
  check('reset kills session B2', (await request('/api/auth/me', { headers: cookieHeaders(b2) })).status === 401);
  const replay = await request('/api/auth/reset', { method: 'POST', headers: jsonHeaders, body: resetBody });
  check('reset token is single use', replay.status === 400 && parseError(replay) === 'token_invalid', String(replay.status));
  check('old B password no longer works', (await login(accountB.email, accountB.password)).status === 401);
  check('new B password works', (await login(accountB.email, 'reset contract password')).status === 200);

  /* ---------- rate limiting ---------- */
  let limited = null;
  for (let attempt = 0; attempt < 8; attempt++) {
    const response = await request('/api/auth/forgot', {
      method: 'POST',
      headers: jsonHeaders,
      body: jsonBody({ email: `nobody-${tag}@example.com` }),
    });
    if (response.status === 429) {
      limited = response;
      break;
    }
  }
  check('forgot eventually returns 429', Boolean(limited));
  check('429 carries Retry-After', Number(limited?.headers.get('retry-after') ?? 0) > 0);

  /* ---------- Pine / strategy contract ---------- */
  const runMissing = await request('/api/strategy/run', { headers: cookieHeaders(a3) });
  check('strategy run requires an id', runMissing.status === 400 && parseError(runMissing) === 'strategy_id_missing', String(runMissing.status));

  const runUnknown = await request('/api/strategy/run', {
    method: 'POST',
    headers: cookieHeaders(a3, jsonHeaders),
    body: jsonBody({ id: 'no-such-strategy' }),
  });
  check('unknown strategy is 404', runUnknown.status === 404, String(runUnknown.status));
  check('unknown strategy leaks no path', !runUnknown.text.includes('functions/'));

  const runOversized = await request('/api/strategy/run', {
    method: 'POST',
    headers: cookieHeaders(a3, jsonHeaders),
    body: jsonBody({ id: 'x', symbol: 'a'.repeat(20_000) }),
  });
  check('strategy run body is capped', runOversized.status === 413, String(runOversized.status));

  const signals = await request('/api/pine/signals', { headers: cookieHeaders(a3) });
  check('pine signals is 200 for a member', signals.status === 200, String(signals.status));
  check('pine signals returns no private keys', !signals.text.includes('strategy:source:') && !signals.text.includes('strategy:rule:'));
  check('pine signals returns a list', Array.isArray(signals.json?.signals));

  const notifications = await request('/api/notifications', { headers: cookieHeaders(a3) });
  check('notifications is 200 for a member', notifications.status === 200, String(notifications.status));

  const logout = await request('/api/auth/logout', {
    method: 'POST',
    headers: cookieHeaders(a3, jsonHeaders),
    body: '{}',
  });
  check('logout is 200', logout.status === 200, String(logout.status));
  check('logout revokes the session', (await request('/api/auth/me', { headers: cookieHeaders(a3) })).status === 401);
} catch (error) {
  console.error(`[contract] fatal: ${error.message}`);
  results.push({ name: 'suite completed', ok: false, detail: error.message });
  if (serverLines.length) {
    console.error('[contract] last server output:');
    console.error(stripAnsi(serverLines.join('')).split('\n').slice(-40).join('\n'));
  }
} finally {
  await stopServer();
}

const failed = results.filter((result) => !result.ok);
console.log(`[contract] ${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
