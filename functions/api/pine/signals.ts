/**
 * GET /api/pine/signals — evaluates owner-published Pine strategies on
 * TradingView chart bars and returns SIGNAL TICKETS ONLY.
 *
 * The strategy source, AST and compiled rule stay in private AUTH KV keys and
 * are never sent to members. A member must be signed in; results are
 * tier-filtered by the owner catalogue.
 */
import type { Env, Handler } from '../auth/_lib';
import {
  fail,
  failRateLimited,
  fetchWithTimeout,
  getSessionContext,
  json,
  memoryRateLimit,
  requestIp,
} from '../auth/_lib';
import { evaluatePineRule, type PineBar, type PineRule } from '../../../src/lib/pine';
import {
  PineError,
  runProgram,
  type PineProgram,
  type PineTicket,
} from '../../../src/lib/pine/index';
import { STRATEGIES_KV_KEY, type Strategy } from '../owner/strategies';

const WORKER = 'https://trading-llc-mcp.mahdi-t8256.workers.dev';
const CACHE_MS = 30_000;
const RANGE: Record<string, string> = {
  '15m': '5d',
  '30m': '5d',
  '1h': '1mo',
  '1d': '6mo',
  '1wk': '1y',
};

interface CacheEntry {
  at: number;
  bars: PineBar[];
}

interface SignalCacheEntry {
  at: number;
  ticket: PineTicket | null;
}

const barCache = new Map<string, CacheEntry>();
const signalCache = new Map<string, SignalCacheEntry>();
const SIGNAL_CACHE_MS = 30_000;
const CACHE_LIMIT = 200;

function pruneCache<T extends { at: number }>(cache: Map<string, T>, maxMs: number): void {
  if (cache.size <= CACHE_LIMIT) return;
  const now = Date.now();
  for (const [key, entry] of cache) {
    if (now - entry.at > maxMs) cache.delete(key);
  }
  while (cache.size > CACHE_LIMIT) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

async function chartBars(env: Env, symbol: string, interval: string): Promise<PineBar[] | null> {
  const key = `${symbol}:${interval}`;
  const cached = barCache.get(key);
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.bars;
  const worker = env.MCP_WORKER_ORIGIN?.replace(/\/+$/, '') || WORKER;
  const range = RANGE[interval] ?? '5d';
  try {
    const res = await fetchWithTimeout(
      `${worker}/api/chart?id=${encodeURIComponent(symbol)}&range=${encodeURIComponent(range)}&interval=${encodeURIComponent(interval)}`,
      { headers: { accept: 'application/json' } },
      { timeoutMs: 6_000, retries: 1 },
    );
    if (!res.ok) return cached?.bars ?? null;
    const payload = (await res.json()) as { bars?: PineBar[] };
    if (!Array.isArray(payload.bars) || payload.bars.length < 20) return cached?.bars ?? null;
    const bars = payload.bars.filter(
      (b) =>
        b &&
        Number.isFinite(b.time) &&
        Number.isFinite(b.open) &&
        Number.isFinite(b.close) &&
        Number.isFinite(b.high) &&
        Number.isFinite(b.low),
    );
    if (bars.length < 20) return cached?.bars ?? null;
    barCache.set(key, { at: Date.now(), bars });
    pruneCache(barCache, CACHE_MS);
    return bars;
  } catch {
    return cached?.bars ?? null;
  }
}

/** Bound outbound fan-out so one signals request cannot open 30 sockets at once. */
async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  work: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await work(items[index]);
    }
  });
  await Promise.all(workers);
  return results;
}

interface PineSignal {
  id: string;
  strategyId: string;
  strategyName: string;
  symbol: string;
  side: 'buy' | 'sell';
  entry: number;
  sl: number;
  tp: number;
  note: string;
  status: string;
  createdAt: string;
  timeframe: string;
  source: string;
}

export const onRequestGet: Handler = async ({ request, env }) => {
  const context = await getSessionContext(request, env);
  if (!context) return fail(401, 'not_authenticated');

  const userLimit = memoryRateLimit(`pine-signals:${context.user.id}`, 30, 60);
  if (userLimit.limited) {
    return failRateLimited(userLimit.retryAfter, 'Too many signal checks. Try again shortly.');
  }
  const ipLimit = memoryRateLimit(`pine-signals-ip:${requestIp(request)}`, 120, 60);
  if (ipLimit.limited) {
    return failRateLimited(ipLimit.retryAfter, 'Too many signal checks from this network.');
  }

  const raw = await env.AUTH.get<Strategy[]>(STRATEGIES_KV_KEY, 'json');
  const strategies = Array.isArray(raw) ? raw : [];
  const tier = context.subscription.tier;
  const signals: PineSignal[] = [];

  const visible = strategies
    .filter((strategy) => {
      // Legacy rule-only records have no language field; keep evaluating them.
      if ((strategy.language && strategy.language !== 'pine') || !strategy.strategyId) return false;
      const tiers = Array.isArray(strategy.visibleTiers) ? strategy.visibleTiers : [];
      return !tiers.length || tiers.includes(tier);
    })
    .sort((a, b) => (b.addedAt ?? 0) - (a.addedAt ?? 0))
    .slice(0, 12);

  await mapWithConcurrency(visible, 4, async (strategy) => {
    const rawInterval = strategy.interval ?? '15m';
    const interval = RANGE[rawInterval] ? rawInterval : '15m';
    const rawSymbol = strategy.symbol ?? 'gold';
    const symbol = /^[a-z0-9_./-]{1,24}$/i.test(rawSymbol) ? rawSymbol.toLowerCase() : 'gold';
    const bars = await chartBars(env, symbol, interval);
    if (!bars) return;

    let ticket: PineTicket | null = null;

    const cacheKey = `${strategy.strategyId}:${strategy.addedAt ?? 0}:${symbol}:${interval}:${
      bars[bars.length - 1].time
    }`;
    const cached = signalCache.get(cacheKey);
    if (cached && Date.now() - cached.at < SIGNAL_CACHE_MS) {
      ticket = cached.ticket;
    } else {
      const programJson = await env.AUTH.get(`strategy:program:${strategy.strategyId}`);
      if (programJson) {
        try {
          const program = JSON.parse(programJson) as PineProgram;
          const result = runProgram(program, bars, { maxBars: 400 });
          ticket = result.ticket;
        } catch (error) {
          if (error instanceof PineError) {
            console.warn('pine signal evaluation failed:', error.message.slice(0, 240));
          }
          signalCache.set(cacheKey, { at: Date.now(), ticket: null });
          pruneCache(signalCache, SIGNAL_CACHE_MS);
          return;
        }
      } else {
        const ruleRaw = await env.AUTH.get<PineRule>(`strategy:rule:${strategy.strategyId}`, 'json');
        if (!ruleRaw?.maType) return;
        ticket = evaluatePineRule(ruleRaw, bars);
      }
      signalCache.set(cacheKey, { at: Date.now(), ticket });
      pruneCache(signalCache, SIGNAL_CACHE_MS);
    }

    if (!ticket) return;
    signals.push({
      id: `pine:${strategy.strategyId}:${ticket.barTime}`,
      strategyId: strategy.strategyId,
      strategyName: strategy.title,
      symbol: symbol.toUpperCase(),
      side: ticket.side,
      entry: ticket.entry,
      sl: ticket.sl,
      tp: ticket.tp,
      note: 'Owner Pine strategy · server-side evaluation',
      status: 'pending',
      createdAt: new Date(ticket.barTime * 1000).toISOString(),
      timeframe: interval,
      source: 'pine',
    });
  });

  signals.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  return json({ ok: true, signals, checkedAt: Date.now() });
};
