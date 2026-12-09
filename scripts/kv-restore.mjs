#!/usr/bin/env node
/**
 * Restore a logical KV backup produced by scripts/kv-backup.mjs.
 *
 * Dry run by default. Nothing is written until `--apply` is passed.
 *
 * Required environment:
 *   CLOUDFLARE_API_TOKEN   scoped to "Workers KV Storage: Edit"
 *   CLOUDFLARE_ACCOUNT_ID
 * Optional:
 *   KV_NAMESPACE_ID        defaults to the id in wrangler.toml
 *
 * Usage:
 *   npm run restore:kv -- --file backups/kv-2026-12-09.json
 *   npm run restore:kv -- --file backups/kv-2026-12-09.json --apply
 *   npm run restore:kv -- --file backups/kv-2026-12-09.json --prefix u: --overwrite --apply
 *
 * Safety rules:
 *   - Sessions (`sid:`), OAuth state (`oauth:`), rate-limit counters (`rl:`),
 *     consumed reset markers (`reset:`) and outstanding reset tokens (`rst:`)
 *     are skipped unless `--include-ephemeral` is passed. Restoring a session
 *     would resurrect a login that the user already signed out of.
 *   - Existing keys are not overwritten unless `--overwrite` is passed, so a
 *     restore cannot silently roll back newer subscriptions or strategies.
 *   - The file digest is verified before anything is written.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const API = 'https://api.cloudflare.com/client/v4';
const FORMAT = 'vaelor-kv-backup';

const EPHEMERAL_PREFIXES = ['sid:', 'oauth:', 'rl:', 'reset:', 'rst:'];

function arg(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1) return fallback;
  const value = process.argv[index + 1];
  return value && !value.startsWith('--') ? value : true;
}

function namespaceFromWrangler() {
  try {
    const toml = readFileSync(path.join(root, 'wrangler.toml'), 'utf8');
    const match = toml.match(/\[\[kv_namespaces\]\][\s\S]*?\bid\s*=\s*"([^"]+)"/);
    return match?.[1] ?? null;
  } catch {
    return null;
  }
}

const token = process.env.CLOUDFLARE_API_TOKEN;
const account = process.env.CLOUDFLARE_ACCOUNT_ID;
const namespace = process.env.KV_NAMESPACE_ID || namespaceFromWrangler();
const file = arg('file');
const apply = process.argv.includes('--apply');
const overwrite = process.argv.includes('--overwrite');
const includeEphemeral = process.argv.includes('--include-ephemeral');
const verify = process.argv.includes('--verify');
const filterPrefix = typeof arg('prefix') === 'string' ? arg('prefix') : null;
const concurrency = Math.max(1, Math.min(10, Number(arg('concurrency', 4)) || 4));

if (!file || typeof file !== 'string') {
  console.error('Usage: npm run restore:kv -- --file backups/kv-<timestamp>.json [--apply] [--overwrite]');
  process.exit(2);
}
if (!token || !account || !namespace) {
  console.error(
    [
      'Missing configuration.',
      '  CLOUDFLARE_API_TOKEN  required (Workers KV Storage: Edit)',
      '  CLOUDFLARE_ACCOUNT_ID required',
      '  KV_NAMESPACE_ID       optional; read from wrangler.toml when omitted',
    ].join('\n'),
  );
  process.exit(2);
}

let document;
try {
  document = JSON.parse(readFileSync(path.resolve(root, file), 'utf8'));
} catch (error) {
  console.error(`[kv-restore] cannot read ${file}: ${error.message}`);
  process.exit(2);
}
if (document.format !== FORMAT || document.version !== 1 || !Array.isArray(document.keys)) {
  console.error('[kv-restore] unsupported backup format.');
  process.exit(2);
}
if (document.namespaceId && document.namespaceId !== namespace) {
  console.error(
    `[kv-restore] backup was taken from namespace ${document.namespaceId}, target is ${namespace}. ` +
      'Set KV_NAMESPACE_ID to override deliberately.',
  );
  process.exit(2);
}

const digest = createHash('sha256')
  .update(JSON.stringify(document.keys.map(({ key, value, expiration, metadata }) => ({ key, value, expiration, metadata }))))
  .digest('hex');
if (document.sha256 && digest !== document.sha256) {
  console.error('[kv-restore] checksum mismatch: the backup file was modified or corrupted. Refusing to restore.');
  process.exit(2);
}

const selected = document.keys.filter((entry) => {
  if (typeof entry?.key !== 'string' || typeof entry?.value !== 'string') return false;
  if (filterPrefix && !entry.key.startsWith(filterPrefix)) return false;
  if (!includeEphemeral && EPHEMERAL_PREFIXES.some((p) => entry.key.startsWith(p))) return false;
  return true;
});

const authHeaders = { authorization: `Bearer ${token}` };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function request(url, init = {}, attempt = 0) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);
  try {
    const response = await fetch(url, { ...init, headers: { ...authHeaders, ...(init.headers ?? {}) }, signal: controller.signal });
    if ((response.status === 429 || response.status >= 500) && attempt < 5) {
      const retryAfter = Number(response.headers.get('retry-after') ?? 0);
      const wait = retryAfter > 0 ? retryAfter * 1000 : Math.min(30_000, 500 * 2 ** attempt);
      await response.arrayBuffer().catch(() => {});
      await sleep(wait);
      return request(url, init, attempt + 1);
    }
    return response;
  } catch (error) {
    if (attempt < 5 && error?.name !== 'AbortError') {
      await sleep(Math.min(30_000, 500 * 2 ** attempt));
      return request(url, init, attempt + 1);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function listExisting() {
  const names = new Set();
  let cursor = null;
  for (let page = 0; page < 1000; page++) {
    const params = new URLSearchParams({ limit: '1000' });
    if (filterPrefix) params.set('prefix', filterPrefix);
    if (cursor) params.set('cursor', cursor);
    const response = await request(
      `${API}/accounts/${account}/storage/kv/namespaces/${namespace}/keys?${params}`,
    );
    const body = await response.json().catch(() => null);
    if (!response.ok || !body?.success) {
      throw new Error(body?.errors?.map((e) => e.message).join('; ') || `HTTP ${response.status}`);
    }
    for (const entry of body.result ?? []) {
      const name = typeof entry === 'string' ? entry : entry.name;
      if (name) names.add(name);
    }
    const next = body.result_info?.cursor;
    if (!next || next === cursor) break;
    cursor = next;
  }
  return names;
}

async function put(entry) {
  const params = new URLSearchParams();
  if (typeof entry.expiration === 'number' && entry.expiration * 1000 > Date.now()) {
    params.set('expiration', String(entry.expiration));
  }
  const query = params.size ? `?${params}` : '';
  const response = await request(
    `${API}/accounts/${account}/storage/kv/namespaces/${namespace}/values/${encodeURIComponent(entry.key)}${query}`,
    { method: 'PUT', headers: { 'content-type': 'text/plain' }, body: entry.value },
  );
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
}

async function mapLimit(items, limit, worker) {
  let next = 0;
  let done = 0;
  async function run() {
    while (next < items.length) {
      const entry = items[next++];
      await worker(entry);
      done++;
      if (done % 50 === 0 || done === items.length) {
        process.stderr.write(`\r[kv-restore] restored ${done}/${items.length}`);
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
}

console.log(`[kv-restore] backup ${document.createdAt}, ${document.count} keys, namespace ${namespace}`);
console.log(`[kv-restore] selected ${selected.length} keys${filterPrefix ? ` under "${filterPrefix}"` : ''}`);
if (!includeEphemeral) console.log('[kv-restore] ephemeral keys (sessions, OAuth state, resets, rate limits) are skipped');
if (!selected.length) {
  console.error('[kv-restore] nothing to restore.');
  process.exit(1);
}

const existing = await listExisting();
const plan = selected.filter((entry) => overwrite || !existing.has(entry.key));
const skipped = selected.length - plan.length;
console.log(`[kv-restore] to write: ${plan.length}, existing kept: ${skipped}${overwrite ? ' (overwrite enabled)' : ''}`);

if (!apply) {
  console.log('[kv-restore] dry run complete. Re-run with --apply to write.');
  process.exit(0);
}

await mapLimit(plan, concurrency, put);
process.stderr.write('\n');

if (verify) {
  let failed = 0;
  for (const entry of plan) {
    const response = await request(
      `${API}/accounts/${account}/storage/kv/namespaces/${namespace}/values/${encodeURIComponent(entry.key)}`,
    );
    const value = response.ok ? await response.text() : null;
    if (value !== entry.value) {
      failed++;
      console.error(`[kv-restore] verify failed: ${entry.key}`);
    }
  }
  if (failed) {
    console.error(`[kv-restore] ${failed} key(s) did not match after restore.`);
    process.exit(1);
  }
  console.log(`[kv-restore] verified ${plan.length} keys`);
}

console.log(`[kv-restore] restored ${plan.length} keys.`);
console.log('[kv-restore] Sessions were not restored by default; signed-in members may need to sign in again.');
