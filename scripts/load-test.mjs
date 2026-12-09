#!/usr/bin/env node
/**
 * Small, dependency-free load probe for the Pages Functions surface.
 *
 * The Cloudflare free plan is the constraint: this script deliberately refuses
 * to hammer stateful routes unless you opt in with `--allow-any`. The default
 * target is `/api/health`, which performs no KV read.
 *
 *   npm run loadtest
 *   npm run loadtest -- --requests 100 --concurrency 5 --max-p95 800
 *   npm run loadtest -- --path "/api/health?deep=1" (one KV read per request)
 *
 * Thresholds are exit criteria, not a benchmark: p95 milliseconds and error
 * rate percent. Exit 1 when either is exceeded or any 5xx is observed.
 */
const API_DEFAULT = '/api/health';

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1) return fallback;
  const value = process.argv[index + 1];
  return value && !value.startsWith('--') ? value : true;
}

const base = String(arg('base', process.env.LOAD_BASE || 'https://vaelor.pages.dev')).replace(/\/+$/, '');
const pathName = String(arg('path', API_DEFAULT));
const requests = Math.max(1, Math.min(1000, Number(arg('requests', 60)) || 60));
const concurrency = Math.max(1, Math.min(20, Number(arg('concurrency', 6)) || 6));
const maxP95 = Number(arg('max-p95', 800)) || 800;
const maxErrorRate = Number(arg('max-error-rate', 1)) || 1;
const warmup = Math.max(0, Math.min(20, Number(arg('warmup', 3)) || 3));
const allowAny = process.argv.includes('--allow-any');

if (!pathName.startsWith('/api/')) {
  console.error('[loadtest] only /api/* paths are allowed.');
  process.exit(2);
}
if (!allowAny && pathName !== '/api/health') {
  console.error(
    `[loadtest] ${pathName} touches KV or auth state. Use --allow-any if you really mean it.`,
  );
  process.exit(2);
}

const origin = new URL(base).origin;

async function one() {
  const started = performance.now();
  try {
    const response = await fetch(`${base}${pathName}`, {
      headers: { origin, 'user-agent': 'vaelor-loadtest/1.0' },
      signal: AbortSignal.timeout(15_000),
    });
    await response.arrayBuffer();
    return { ms: performance.now() - started, status: response.status };
  } catch (error) {
    return { ms: performance.now() - started, status: 0, error: error.name };
  }
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[index];
}

console.log(`[loadtest] ${base}${pathName} · ${requests} requests · concurrency ${concurrency}`);

for (let i = 0; i < warmup; i++) await one();

const samples = [];
let next = 0;
async function worker() {
  while (next < requests) {
    next++;
    samples.push(await one());
  }
}
const startedAll = performance.now();
await Promise.all(Array.from({ length: concurrency }, worker));
const elapsed = (performance.now() - startedAll) / 1000;

const latencies = samples.map((s) => s.ms).sort((a, b) => a - b);
const errors = samples.filter((s) => s.status === 0 || s.status >= 500);
const nonSuccess = samples.filter((s) => s.status !== 200);
const errorRate = (nonSuccess.length / samples.length) * 100;
const p95 = percentile(latencies, 95);

console.log(
  [
    `completed ${samples.length} requests in ${elapsed.toFixed(2)}s (${(samples.length / elapsed).toFixed(1)} rps)`,
    `status: ${[...new Set(samples.map((s) => s.status))].sort().join(', ')}`,
    `latency ms: p50 ${percentile(latencies, 50).toFixed(0)} · p95 ${p95.toFixed(0)} · p99 ${percentile(latencies, 99).toFixed(0)} · max ${latencies.at(-1).toFixed(0)}`,
    `non-200 rate: ${errorRate.toFixed(2)}% (limit ${maxErrorRate}%)`,
  ].join('\n'),
);

let failed = false;
if (p95 > maxP95) {
  console.error(`[loadtest] FAIL p95 ${p95.toFixed(0)}ms exceeds ${maxP95}ms`);
  failed = true;
}
if (errorRate > maxErrorRate || errors.length) {
  console.error(`[loadtest] FAIL non-200 rate ${errorRate.toFixed(2)}% (limit ${maxErrorRate}%), 5xx/timeouts ${errors.length}`);
  failed = true;
}
process.exit(failed ? 1 : 0);
