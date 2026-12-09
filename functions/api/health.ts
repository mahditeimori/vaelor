/**
 * GET /api/health — liveness and shallow readiness probe.
 *
 * The default response never touches KV, so an uptime monitor does not consume
 * the free-plan read quota. `?deep=1` performs one KV read and reports
 * `degraded` (503) when the binding is unavailable. No secret is exposed; the
 * commit id is already public in asset hashes.
 */
import type { Env, Handler } from './auth/_lib';
import { json } from './auth/_lib';

const startedAt = Date.now();

function payload(env: Env, commit: string | null) {
  return {
    ok: true,
    status: 'ok',
    service: 'vaelor-pages',
    version: commit ? commit.slice(0, 12) : 'dev',
    branch: env.CF_PAGES_BRANCH ?? null,
    uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
    time: new Date().toISOString(),
  };
}

export const onRequestGet: Handler = async ({ request, env }) => {
  const commit = env.CF_PAGES_COMMIT_SHA ?? null;
  const url = new URL(request.url);
  if (url.searchParams.get('deep') !== '1') return json(payload(env, commit));

  const begin = Date.now();
  try {
    await env.AUTH.get('health:ping');
    return json({
      ...payload(env, commit),
      checks: { kv: { ok: true, ms: Date.now() - begin } },
    });
  } catch {
    return json(
      {
        ok: false,
        status: 'degraded',
        service: 'vaelor-pages',
        version: commit ? commit.slice(0, 12) : 'dev',
        time: new Date().toISOString(),
        checks: { kv: { ok: false, ms: Date.now() - begin } },
      },
      { status: 503, headers: { 'retry-after': '30' } },
    );
  }
};

export const onRequestHead: Handler = async ({ env }) => {
  const headers = new Headers({ 'cache-control': 'no-store' });
  headers.set('x-health-status', 'ok');
  headers.set('x-health-version', (env.CF_PAGES_COMMIT_SHA ?? 'dev').slice(0, 12));
  return new Response(null, { status: 200, headers });
};
