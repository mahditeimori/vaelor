/**
 * GET|POST /api/strategy/run
 *
 * Evaluates an owner-published Pine strategy server-side and returns the
 * derived chart data: candles, plot series, entry/exit markers, the current
 * ticket and backtest statistics.
 *
 * Never returned: the uploaded source, the AST, the compiled rule or any
 * private KV key. Members only receive numbers derived from the strategy.
 */
import type { Env, Handler } from '../auth/_lib';
import {
  fail,
  failRateLimited,
  fetchWithTimeout,
  getSessionContext,
  json,
  memoryRateLimit,
  readJson,
  requestIp,
  sameOriginError,
} from '../auth/_lib';
import { evaluatePineRule, type PineRule } from '../../../src/lib/pine';
import {
  runProgram,
  type PineBar,
  type PineProgram,
  type PineRunResult,
} from '../../../src/lib/pine/index';
import { STRATEGIES_KV_KEY, type Strategy } from '../owner/strategies';

const WORKER = 'https://trading-llc-mcp.mahdi-t8256.workers.dev';
const RANGE: Record<string, string> = {
  '15m': '5d',
  '30m': '5d',
  '1h': '1mo',
  '1d': '6mo',
  '1wk': '1y',
};
const INTERVALS = new Set(Object.keys(RANGE));
const CACHE_MS = 30_000;
const MAX_BARS = 600;
const CACHE_LIMIT = 200;

interface BarCacheEntry {
  at: number;
  bars: PineBar[];
}

interface RunCacheEntry {
  at: number;
  result: PineRunResult;
}

const barCache = new Map<string, BarCacheEntry>();
const runCache = new Map<string, RunCacheEntry>();

/** Bound isolate memory: drop expired entries first, then the oldest ones. */
function pruneCache<T extends { at: number }>(cache: Map<string, T>): void {
  if (cache.size <= CACHE_LIMIT) return;
  const now = Date.now();
  for (const [key, entry] of cache) {
    if (now - entry.at > CACHE_MS) cache.delete(key);
  }
  while (cache.size > CACHE_LIMIT) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

function normalizeBars(raw: unknown): PineBar[] {
  if (!Array.isArray(raw)) return [];
  const bars: PineBar[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    const time = Number(row.time);
    const open = Number(row.open);
    const high = Number(row.high);
    const low = Number(row.low);
    const close = Number(row.close);
    if (![time, open, high, low, close].every(Number.isFinite)) continue;
    bars.push({
      time,
      open,
      high,
      low,
      close,
      volume: Number.isFinite(Number(row.volume)) ? Number(row.volume) : 0,
    });
  }
  bars.sort((a, b) => a.time - b.time);
  const deduped: PineBar[] = [];
  for (const bar of bars) {
    if (deduped.length && deduped[deduped.length - 1].time === bar.time) deduped[deduped.length - 1] = bar;
    else deduped.push(bar);
  }
  return deduped.slice(-MAX_BARS);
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
    const payload = (await res.json()) as { bars?: unknown };
    const bars = normalizeBars(payload.bars);
    if (bars.length < 20) return cached?.bars ?? null;
    barCache.set(key, { at: Date.now(), bars });
    pruneCache(barCache);
    return bars;
  } catch {
    return cached?.bars ?? null;
  }
}

function memberStrategy(strategy: Strategy): Record<string, unknown> {
  return {
    strategyId: strategy.strategyId,
    title: strategy.title,
    description: strategy.description,
    symbol: strategy.symbol ?? 'gold',
    interval: strategy.interval ?? '15m',
    language: strategy.language ?? 'pine',
    visibleTiers: Array.isArray(strategy.visibleTiers) ? strategy.visibleTiers : [],
    addedAt: strategy.addedAt,
  };
}

function emptyResult(bars: PineBar[], symbol: string, interval: string): PineRunResult {
  return {
    symbol,
    interval,
    lastBarTime: bars[bars.length - 1]?.time ?? 0,
    bars,
    plots: [],
    markers: [],
    ticket: null,
    position: null,
    trades: [],
    stats: { trades: 0, wins: 0, winRate: 0, avgR: 0, maxDrawdown: 0 },
  };
}

async function handle(request: Request, env: Env): Promise<Response> {
  const context = await getSessionContext(request, env);
  if (!context) return fail(401, 'not_authenticated');
  // Chart polling is high volume; use per-isolate counters so the free KV
  // write quota is not consumed by every poll.
  const userLimit = memoryRateLimit(`strategy-run:${context.user.id}`, 120, 60);
  if (userLimit.limited) {
    return failRateLimited(userLimit.retryAfter, 'Too many strategy runs. Try again shortly.');
  }
  const ipLimit = memoryRateLimit(`strategy-run-ip:${requestIp(request)}`, 300, 60);
  if (ipLimit.limited) {
    return failRateLimited(ipLimit.retryAfter, 'Too many strategy runs from this network.');
  }
  if (request.method !== 'GET') {
    const originError = sameOriginError(request, env);
    if (originError) return fail(403, originError);
  }

  const url = new URL(request.url);
  let id = url.searchParams.get('id') ?? '';
  let symbol = url.searchParams.get('symbol') ?? '';
  let interval = url.searchParams.get('interval') ?? '';

  if (request.method !== 'GET') {
    const body = await readJson<{ id?: string; symbol?: string; interval?: string }>(request, 16_384);
    if (body) {
      id = id || String(body.id ?? '');
      symbol = symbol || String(body.symbol ?? '');
      interval = interval || String(body.interval ?? '');
    }
  }

  id = id.trim().slice(0, 64);
  if (!id) return fail(400, 'strategy_id_missing', 'Expected ?id=<strategyId>.');

  const raw = await env.AUTH.get<Strategy[]>(STRATEGIES_KV_KEY, 'json');
  const strategies = Array.isArray(raw) ? raw : [];
  const strategy = strategies.find((item) => item.strategyId === id);
  if (!strategy) return fail(404, 'unknown_strategy');

  const tier = context.subscription.tier;
  const tiers = Array.isArray(strategy.visibleTiers) ? strategy.visibleTiers : [];
  if (tiers.length && !tiers.includes(tier)) {
    return fail(403, 'tier_required', 'This strategy is not included in your plan.');
  }
  // Legacy records uploaded before the language field existed have no
  // `language` but do have a private rule or program; let them through.
  if (strategy.language && strategy.language !== 'pine') {
    return fail(422, 'not_pine', 'This strategy is not a Pine strategy and has no chart runtime.');
  }

  const resolvedSymbol = /^[a-z0-9_./-]{1,24}$/i.test(symbol)
    ? symbol.toLowerCase()
    : (strategy.symbol ?? 'gold');
  const resolvedInterval = INTERVALS.has(interval) ? interval : (strategy.interval ?? '15m');

  const bars = await chartBars(env, resolvedSymbol, resolvedInterval);
  if (!bars || bars.length < 20) {
    return fail(503, 'chart_unavailable', 'Price history is temporarily unavailable. Try again shortly.');
  }

  const cacheKey = `${id}:${resolvedSymbol}:${resolvedInterval}:${bars[bars.length - 1].time}`;
  const cached = runCache.get(cacheKey);
  if (cached && Date.now() - cached.at < CACHE_MS) {
    return json({ ok: true, strategy: memberStrategy(strategy), result: cached.result, cached: true });
  }

  const programJson = await env.AUTH.get(`strategy:program:${id}`);
  if (programJson) {
    let program: PineProgram;
    try {
      program = JSON.parse(programJson) as PineProgram;
    } catch {
      return fail(500, 'program_corrupt', 'The strategy runtime is unavailable.');
    }

    try {
      const result = runProgram(program, bars, { maxBars: MAX_BARS });
      result.symbol = resolvedSymbol;
      result.interval = resolvedInterval;
      runCache.set(cacheKey, { at: Date.now(), result });
      pruneCache(runCache);
      return json({ ok: true, strategy: memberStrategy(strategy), result, cached: false });
    } catch (error) {
      const detail =
        error instanceof Error ? error.message.slice(0, 240) : 'unknown runtime error';
      console.warn('strategy runtime failed:', detail);
      return fail(422, 'pine_runtime', 'The strategy could not be evaluated on the current price history.');
    }
  }

  // Legacy strategies uploaded before the interpreter existed still produce a
  // last-bar ticket from their private numeric rule.
  const rule = await env.AUTH.get<PineRule>(`strategy:rule:${id}`, 'json');
  if (rule?.maType) {
    const ticket = evaluatePineRule(rule, bars);
    const result = emptyResult(bars, resolvedSymbol, resolvedInterval);
    result.ticket = ticket;
    result.markers = ticket
      ? [
          {
            time: ticket.barTime,
            position: ticket.side === 'buy' ? 'belowBar' : 'aboveBar',
            shape: ticket.side === 'buy' ? 'arrowUp' : 'arrowDown',
            text: ticket.side === 'buy' ? 'BUY' : 'SELL',
          },
        ]
      : [];
    return json({ ok: true, strategy: memberStrategy(strategy), result, cached: false, legacy: true });
  }

  return fail(409, 'program_missing', 'Re-publish this strategy to enable the chart runtime.');
}

export const onRequestGet: Handler = async ({ request, env }) => handle(request, env);
export const onRequestPost: Handler = async ({ request, env }) => handle(request, env);
