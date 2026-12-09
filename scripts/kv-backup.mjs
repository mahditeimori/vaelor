#!/usr/bin/env node
/**
 * Logical backup of the AUTH KV namespace through the Cloudflare REST API.
 *
 * Why REST and not `wrangler kv key get` in a loop: a namespace with a few
 * thousand keys would spawn a process per key. This script lists keys with the
 * paginated list endpoint (1000 per page) and downloads values with four
 * concurrent requests.
 *
 * Required environment:
 *   CLOUDFLARE_API_TOKEN   scoped to "Workers KV Storage: Read" for this account
 *   CLOUDFLARE_ACCOUNT_ID
 * Optional:
 *   KV_NAMESPACE_ID        defaults to the id in wrangler.toml
 *
 * Usage:
 *   npm run backup:kv
 *   npm run backup:kv -- --out backups/before-release.json --prefix u:
 *
 * The output file contains password hashes, session records and reset tokens.
 * Treat it like a password database: `backups/` is git-ignored, and the file is
 * created with owner-only permissions where the OS supports it.
 */
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const API = 'https://api.cloudflare.com/client/v4';
const FORMAT = 'vaelor-kv-backup';
const VERSION = 1;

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
const prefix = typeof arg('prefix') === 'string' ? arg('prefix') : null;
const concurrency = Math.max(1, Math.min(10, Number(arg('concurrency', 4)) || 4));
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const outPath = path.resolve(root, String(arg('out', `backups/kv-${stamp}.json`)));

if (!token || !account || !namespace) {
  console.error(
    [
      'Missing configuration.',
      '  CLOUDFLARE_API_TOKEN  required (Workers KV Storage: Read)',
      '  CLOUDFLARE_ACCOUNT_ID required',
      '  KV_NAMESPACE_ID       optional; read from wrangler.toml when omitted',
    ].join('\n'),
  );
  process.exit(2);
}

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

async function listPage(cursor) {
  const params = new URLSearchParams({ limit: '1000' });
  if (prefix) params.set('prefix', prefix);
  if (cursor) params.set('cursor', cursor);
  const url = `${API}/accounts/${account}/storage/kv/namespaces/${namespace}/keys?${params}`;
  const response = await request(url);
  const body = await response.json().catch(() => null);
  if (!response.ok || !body?.success) {
    const message = body?.errors?.map((e) => e.message).join('; ') || `HTTP ${response.status}`;
    throw new Error(`KV list failed: ${message}`);
  }
  return body;
}

async function readValue(key) {
  const url = `${API}/accounts/${account}/storage/kv/namespaces/${namespace}/values/${encodeURIComponent(key)}`;
  const response = await request(url);
  if (!response.ok) throw new Error(`KV get failed for "${key}": HTTP ${response.status}`);
  return response.text();
}

async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  async function run() {
    while (next < items.length) {
      const index = next++;
      results[index] = await worker(items[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
  return results;
}

console.log(`[kv-backup] namespace ${namespace}${prefix ? `, prefix "${prefix}"` : ''}`);

const listed = [];
let cursor = null;
for (let page = 0; page < 1000; page++) {
  const body = await listPage(cursor);
  for (const entry of body.result ?? []) {
    const name = typeof entry === 'string' ? entry : entry.name;
    if (!name) continue;
    listed.push({
      key: name,
      expiration: typeof entry === 'object' ? entry.expiration ?? null : null,
      metadata: typeof entry === 'object' ? entry.metadata ?? null : null,
    });
  }
  process.stderr.write(`\r[kv-backup] listed ${listed.length} keys`);
  const next = body.result_info?.cursor;
  if (!next || next === cursor) break;
  cursor = next;
}
process.stderr.write('\n');

if (!listed.length) {
  console.error('[kv-backup] no keys matched; nothing written.');
  process.exit(1);
}

const keys = await mapLimit(listed, concurrency, async (entry, index) => {
  const value = await readValue(entry.key);
  if ((index + 1) % 50 === 0 || index + 1 === listed.length) {
    process.stderr.write(`\r[kv-backup] fetched ${index + 1}/${listed.length} values`);
  }
  return {
    key: entry.key,
    value,
    expiration: entry.expiration,
    metadata: entry.metadata,
    sha256: createHash('sha256').update(value).digest('hex'),
  };
});
process.stderr.write('\n');

const digest = createHash('sha256')
  .update(JSON.stringify(keys.map(({ key, value, expiration, metadata }) => ({ key, value, expiration, metadata }))))
  .digest('hex');
const document = {
  format: FORMAT,
  version: VERSION,
  namespaceId: namespace,
  prefix,
  createdAt: new Date().toISOString(),
  count: keys.length,
  sha256: digest,
  keys,
};

mkdirSync(path.dirname(outPath), { recursive: true });
const temp = `${outPath}.tmp`;
writeFileSync(temp, `${JSON.stringify(document, null, 2)}\n`, 'utf8');
try {
  chmodSync(temp, 0o600);
} catch {
  // Windows ignores POSIX modes; the file is still covered by .gitignore.
}
renameSync(temp, outPath);

console.log(`[kv-backup] wrote ${keys.length} keys to ${path.relative(root, outPath)}`);
console.log(`[kv-backup] sha256 ${digest}`);
console.log('[kv-backup] store this file like a password database; it contains password hashes and sessions.');
