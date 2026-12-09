#!/usr/bin/env node
/**
 * Print SHA-256 CSP hashes for inline <script> blocks in a built site.
 *
 * The page CSP is report-only today because the legacy login and member pages
 * still carry inline scripts. After those scripts are moved into modules, any
 * bootstrap that must remain inline needs a hash in `script-src`.
 *
 *   node scripts/csp-hashes.mjs dist
 *   npm run csp:hashes
 *
 * The hash is computed over the exact text between <script> and </script>, as
 * required by the CSP spec. Scripts with a `src` attribute are ignored.
 */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

const target = path.resolve(process.argv[2] || 'dist');
const NON_EXECUTABLE_TYPES = new Set([
  'application/json',
  'application/ld+json',
  'text/template',
  'text/x-handlebars-template',
]);

function walk(directory, files = []) {
  for (const entry of readdirSync(directory)) {
    const full = path.join(directory, entry);
    if (statSync(full).isDirectory()) walk(full, files);
    else if (entry.endsWith('.html')) files.push(full);
  }
  return files;
}

const htmlFiles = walk(target);
const seen = new Set();
const rows = [];

for (const file of htmlFiles) {
  const html = readFileSync(file, 'utf8');
  const script = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let match;
  while ((match = script.exec(html))) {
    const attributes = match[1] || '';
    const source = match[2] || '';
    if (/\bsrc\s*=/i.test(attributes)) continue;
    const type = attributes.match(/\btype\s*=\s*["']?([^"'\s>]+)/i)?.[1]?.toLowerCase();
    if (type && NON_EXECUTABLE_TYPES.has(type)) continue;
    if (!source.trim()) continue;
    const hash = createHash('sha256').update(source, 'utf8').digest('base64');
    const key = `${file}\0${hash}`;
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push({ file: path.relative(process.cwd(), file), hash });
  }
}

if (!rows.length) {
  console.log(`[csp-hashes] no inline scripts in ${path.relative(process.cwd(), target) || target}`);
  process.exit(0);
}

for (const row of rows) {
  console.log(`${row.file}\n  'sha256-${row.hash}'`);
}

const unique = [...new Set(rows.map((row) => row.hash))];
console.log(`\n[csp-hashes] ${rows.length} inline block(s), ${unique.length} unique hash(es)`);
console.log('Add the hashes for any block that remains inline to script-src, for example:');
console.log(`  script-src 'self' ${unique.map((hash) => `'sha256-${hash}'`).join(' ')}`);
