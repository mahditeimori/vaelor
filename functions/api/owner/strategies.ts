/**
 * GET  /api/owner/strategies
 *   Owner (session user in OWNER_EMAILS): full catalogue, mode 'owner'.
 *   Signed-in members: tier-filtered metadata only — source, compiled rules
 *   and private KV keys are NEVER returned.
 *
 * POST /api/owner/strategies — owner-only upload. The strategy source is stored
 *   in a PRIVATE KV key; members only receive metadata. Pine Script is compiled
 *   server-side into a numeric rule for signal evaluation; no source or rule is
 *   sent to the browser of a member. Publishing also creates a notification.
 *
 * DELETE /api/owner/strategies — owner-only removal of catalogue + private data.
 *
 * Storage (AUTH KV):
 *   `strategies:owner`            — metadata array
 *   `strategy:source:<id>`        — private uploaded source (owner only)
 *   `strategy:rule:<id>`          — private compiled Pine rule (owner/server only)
 *   `strategy:program:<id>`       — private Pine AST for the strategy terminal
 */
import type { Env, Handler } from '../auth/_lib';
import {
  fail,
  getSessionContext,
  isOwnerEmail,
  json,
  readJson,
  requestIp,
  sameOriginError,
  tooManyAttempts,
} from '../auth/_lib';
import { compilePine, detectStrategyLanguage, type PineRule, type StrategyLanguage } from '../../../src/lib/pine';
import { compileProgram } from '../../../src/lib/pine/index';
import { appendNotification } from '../notifications';

export const STRATEGIES_KV_KEY = 'strategies:owner';

const MAX_STRATEGIES = 200;
const MAX_SOURCE_CHARS = 200_000;
const TIER_VALUES = ['free', 'operator', 'desk'];
const INTERVALS = ['15m', '30m', '1h', '1d', '1wk'];

export interface Strategy {
  title: string;
  description: string;
  strategyId: string;
  visibleTiers: string[];
  addedAt: number;
  language?: StrategyLanguage;
  symbol?: string;
  interval?: string;
  hasPrivateSource?: boolean;
  ruleSummary?: string;
}

async function readStrategies(env: Env): Promise<Strategy[]> {
  const raw = await env.AUTH.get<Strategy[]>(STRATEGIES_KV_KEY, 'json');
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (s): s is Strategy => Boolean(s) && typeof s?.title === 'string' && s.title.length > 0,
  );
}

function publicStrategy(strategy: Strategy, mode: 'owner' | 'member'): Strategy {
  const base: Strategy = {
    title: strategy.title,
    description: strategy.description,
    strategyId: strategy.strategyId,
    visibleTiers: Array.isArray(strategy.visibleTiers) ? strategy.visibleTiers : [],
    addedAt: strategy.addedAt,
    language: strategy.language ?? 'json',
    symbol: strategy.symbol ?? 'gold',
    interval: strategy.interval ?? '15m',
    hasPrivateSource: Boolean(strategy.hasPrivateSource),
  };
  if (mode === 'owner') base.ruleSummary = strategy.ruleSummary;
  return base;
}

export const onRequestGet: Handler = async ({ request, env }) => {
  const context = await getSessionContext(request, env);
  if (!context) return fail(401, 'not_authenticated');

  const strategies = await readStrategies(env);
  if (isOwnerEmail(env, context.user.email)) {
    return json({ ok: true, mode: 'owner', strategies: strategies.map((s) => publicStrategy(s, 'owner')) });
  }

  const tier = context.subscription.tier;
  const visible = strategies.filter((s) => {
    const tiers = Array.isArray(s.visibleTiers) ? s.visibleTiers : [];
    return tiers.length === 0 || tiers.includes(tier);
  });
  return json({
    ok: true,
    mode: 'member',
    tier,
    strategies: visible.map((s) => publicStrategy(s, 'member')),
  });
};

function slug(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
}

interface PostBody {
  strategy?: Partial<Strategy>;
  source?: string;
  language?: string;
  mode?: 'update';
}

export const onRequestPost: Handler = async ({ request, env }) => {
  const context = await getSessionContext(request, env);
  if (!context) return fail(401, 'not_authenticated');
  if (!isOwnerEmail(env, context.user.email)) return fail(403, 'not_owner', 'Owner access required.');
  const originError = sameOriginError(request, env);
  if (originError) return fail(403, originError);
  if (await tooManyAttempts(env, `owner-strategy:${context.user.id}`, 30, 3600)) {
    return fail(429, 'rate_limited', 'Too many strategy edits. Try again later.');
  }
  if (await tooManyAttempts(env, `owner-strategy:${requestIp(request)}`, 120, 3600)) {
    return fail(429, 'rate_limited', 'Too many strategy edits from this network.');
  }

  const body = await readJson<PostBody>(request);
  const input = body?.strategy;
  if (!input || typeof input !== 'object') {
    return fail(400, 'strategy_missing', 'Expected { strategy: { ... }, source: "..." }.');
  }

  const title = String(input.title ?? '').trim().slice(0, 120);
  if (!title) return fail(400, 'title_invalid', 'Name the strategy.');
  const description = String(input.description ?? '').trim().slice(0, 500);
  const id = slug(String(input.strategyId ?? '')) || slug(title) || `strategy-${Date.now()}`;
  const visibleTiers = Array.isArray(input.visibleTiers)
    ? input.visibleTiers.filter((t): t is string => TIER_VALUES.includes(String(t)))
    : [];
  const interval = INTERVALS.includes(String(input.interval ?? '')) ? String(input.interval) : '15m';
  const symbol = /^[a-z0-9_./-]{1,24}$/i.test(String(input.symbol ?? ''))
    ? String(input.symbol).toLowerCase()
    : 'gold';

  // Metadata-only edit: never rewrite the private source of an existing strategy.
  if (body.mode === 'update') {
    const current = await readStrategies(env);
    const match = current.find((s) => s.title === title || s.strategyId === id);
    if (!match) return fail(404, 'strategy_not_found');
    const updated: Strategy = { ...match, title, description, visibleTiers, symbol, interval };
    const next = current.map((s) => (s === match ? updated : s));
    await env.AUTH.put(STRATEGIES_KV_KEY, JSON.stringify(next));
    return json({ ok: true, strategy: publicStrategy(updated, 'owner'), strategies: next.map((s) => publicStrategy(s, 'owner')) });
  }

  const source = typeof body.source === 'string' ? body.source : '';
  if (!source.trim()) return fail(400, 'source_missing', 'Upload a strategy file or paste its source.');
  if (source.length > MAX_SOURCE_CHARS) {
    return fail(413, 'source_too_large', `Strategy source must be under ${MAX_SOURCE_CHARS} characters.`);
  }

  const language: StrategyLanguage =
    body.language === 'pine' || body.language === 'python' || body.language === 'mql5' || body.language === 'json'
      ? body.language
      : detectStrategyLanguage(source, String(input.strategyId ?? ''));

  let ruleSummary: string | undefined;
  let rule: PineRule | null = null;
  let programJson: string | null = null;
  if (language === 'pine') {
    const compiled = compileProgram(source);
    if (!compiled.ok || !compiled.program) {
      return fail(422, 'pine_invalid', compiled.errors.join(' ') || 'Pine script could not be compiled.');
    }
    programJson = JSON.stringify(compiled.program);
    ruleSummary = compiled.summary;
    const legacy = compilePine(source);
    rule = legacy.ok ? legacy.rule : null;
  }

  const strategy: Strategy = {
    title,
    description,
    strategyId: id,
    visibleTiers,
    addedAt: Date.now(),
    language,
    symbol,
    interval,
    hasPrivateSource: true,
    ruleSummary,
  };

  const next = [...(await readStrategies(env)), strategy].slice(0, MAX_STRATEGIES);
  await Promise.all([
    env.AUTH.put(STRATEGIES_KV_KEY, JSON.stringify(next)),
    env.AUTH.put(`strategy:source:${id}`, source),
    rule ? env.AUTH.put(`strategy:rule:${id}`, JSON.stringify(rule)) : Promise.resolve(),
    programJson ? env.AUTH.put(`strategy:program:${id}`, programJson) : Promise.resolve(),
  ]);

  try {
    await appendNotification(env, {
      kind: 'strategy',
      title: `New strategy: ${title}`,
      body: `${description || 'A strategy was published by the owner.'} Available in the strategy list and signal panel.`,
      visibleTiers,
      strategyId: id,
    });
  } catch (err) {
    console.warn('strategy notification failed', err instanceof Error ? err.message : 'unknown');
  }

  console.log(`owner strategy uploaded: ${title} (${language}) by ${context.user.email}`);
  return json({ ok: true, strategy: publicStrategy(strategy, 'owner'), strategies: next.map((s) => publicStrategy(s, 'owner')) });
};

interface DeleteBody {
  title?: string;
  strategyId?: string;
}

export const onRequestDelete: Handler = async ({ request, env }) => {
  const context = await getSessionContext(request, env);
  if (!context) return fail(401, 'not_authenticated');
  if (!isOwnerEmail(env, context.user.email)) return fail(403, 'not_owner', 'Owner access required.');
  const originError = sameOriginError(request, env);
  if (originError) return fail(403, originError);

  const body = await readJson<DeleteBody>(request);
  const current = await readStrategies(env);
  const match = current.find(
    (s) => (body?.strategyId && s.strategyId === body.strategyId) || (body?.title && s.title === body.title),
  );
  if (!match) return fail(404, 'strategy_not_found');

  const next = current.filter((s) => s !== match);
  await Promise.all([
    env.AUTH.put(STRATEGIES_KV_KEY, JSON.stringify(next)),
    env.AUTH.delete(`strategy:source:${match.strategyId}`),
    env.AUTH.delete(`strategy:rule:${match.strategyId}`),
    env.AUTH.delete(`strategy:program:${match.strategyId}`),
  ]);
  return json({ ok: true, strategies: next.map((s) => publicStrategy(s, 'owner')) });
};
