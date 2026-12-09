/**
 * GET  /api/member/strategies — the owner strategies this member has added.
 * POST /api/member/strategies — add or remove a strategy: { strategyId, action }.
 *
 * This stores only strategy IDs. Source, AST and rules remain in private owner
 * KV keys and are never reachable from this endpoint.
 */
import type { Env, Handler } from '../auth/_lib';
import {
  fail,
  failRateLimited,
  getSessionContext,
  json,
  memoryRateLimit,
  rateLimit,
  readJson,
  sameOriginError,
} from '../auth/_lib';
import { STRATEGIES_KV_KEY, type Strategy } from '../owner/strategies';

const MAX_ADDED = 50;

function keyFor(userId: string): string {
  return `user:strategies:${userId}`;
}

async function readIds(env: Env, userId: string): Promise<string[]> {
  const raw = await env.AUTH.get<string[]>(keyFor(userId), 'json');
  if (!Array.isArray(raw)) return [];
  return raw.filter((id): id is string => typeof id === 'string' && id.length > 0).slice(0, MAX_ADDED);
}

function visibleTo(strategy: Strategy, tier: string): boolean {
  const tiers = Array.isArray(strategy.visibleTiers) ? strategy.visibleTiers : [];
  return !tiers.length || tiers.includes(tier);
}

function publicStrategy(strategy: Strategy): Record<string, unknown> {
  return {
    strategyId: strategy.strategyId,
    title: strategy.title,
    description: strategy.description,
    language: strategy.language ?? 'json',
    symbol: strategy.symbol ?? 'gold',
    interval: strategy.interval ?? '15m',
    addedAt: strategy.addedAt,
  };
}

export const onRequestGet: Handler = async ({ request, env }) => {
  const context = await getSessionContext(request, env);
  if (!context) return fail(401, 'not_authenticated');
  const limit = memoryRateLimit(`member-strategies:${context.user.id}`, 120, 60);
  if (limit.limited) {
    return failRateLimited(limit.retryAfter, 'Too many strategy-list checks. Try again shortly.');
  }

  const [raw, ids] = await Promise.all([
    env.AUTH.get<Strategy[]>(STRATEGIES_KV_KEY, 'json'),
    readIds(env, context.user.id),
  ]);
  const strategies = Array.isArray(raw) ? raw : [];
  const tier = context.subscription.tier;
  const byId = new Map(strategies.filter((s) => visibleTo(s, tier)).map((s) => [s.strategyId, s]));
  const added = ids.map((id) => byId.get(id)).filter((s): s is Strategy => Boolean(s));

  return json({
    ok: true,
    strategyIds: added.map((s) => s.strategyId),
    strategies: added.map(publicStrategy),
  });
};

interface PostBody {
  strategyId?: string;
  action?: 'add' | 'remove';
}

export const onRequestPost: Handler = async ({ request, env }) => {
  const context = await getSessionContext(request, env);
  if (!context) return fail(401, 'not_authenticated');
  const originError = sameOriginError(request, env);
  if (originError) return fail(403, originError);
  const limit = await rateLimit(env, `member-strategy:${context.user.id}`, 120, 3600);
  if (limit.limited) {
    return failRateLimited(limit.retryAfter, 'Too many strategy changes. Try again later.');
  }

  const body = await readJson<PostBody>(request);
  const id = String(body?.strategyId ?? '').trim().slice(0, 64);
  if (!id) return fail(400, 'strategy_id_missing');

  const raw = await env.AUTH.get<Strategy[]>(STRATEGIES_KV_KEY, 'json');
  const strategies = Array.isArray(raw) ? raw : [];
  const strategy = strategies.find((item) => item.strategyId === id);
  if (!strategy) return fail(404, 'unknown_strategy');
  if (!visibleTo(strategy, context.subscription.tier)) {
    return fail(403, 'tier_required', 'This strategy is not included in your plan.');
  }

  const ids = await readIds(env, context.user.id);
  const action = body?.action === 'remove' ? 'remove' : 'add';
  const next =
    action === 'remove'
      ? ids.filter((item) => item !== id)
      : [id, ...ids.filter((item) => item !== id)].slice(0, MAX_ADDED);

  await env.AUTH.put(keyFor(context.user.id), JSON.stringify(next));
  return json({ ok: true, action, strategyIds: next });
};
