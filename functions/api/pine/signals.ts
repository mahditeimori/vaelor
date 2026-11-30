/**
 * GET /api/pine/signals — evaluates owner-published Pine rules on TradingView
 * chart bars and returns SIGNAL TICKETS ONLY. Strategy source and compiled
 * rules stay in private AUTH KV keys and are never sent to members.
 *
 * A member must be signed in. Results are tier-filtered by the owner catalogue.
 */
import type { Env, Handler } from '../auth/_lib';
import { fail, getSessionContext, json } from '../auth/_lib';
import { evaluatePineRule, type PineBar, type PineRule } from '../../../src/lib/pine';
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

const barCache = new Map<string, CacheEntry>();

async function chartBars(symbol: string, interval: string): Promise<PineBar[] | null> {
  const key = `${symbol}:${interval}`;
  const cached = barCache.get(key);
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.bars;
  const range = RANGE[interval] ?? '5d';
  try {
    const res = await fetch(
      `${WORKER}/api/chart?id=${encodeURIComponent(symbol)}&range=${encodeURIComponent(range)}&interval=${encodeURIComponent(interval)}`,
      { headers: { accept: 'application/json' } },
    );
    if (!res.ok) return cached?.bars ?? null;
    const payload = (await res.json()) as { bars?: PineBar[] };
    if (!Array.isArray(payload.bars) || payload.bars.length < 20) return cached?.bars ?? null;
    const bars = payload.bars.filter(
      (b) => b && Number.isFinite(b.time) && Number.isFinite(b.close) && Number.isFinite(b.high) && Number.isFinite(b.low),
    );
    barCache.set(key, { at: Date.now(), bars });
    return bars;
  } catch {
    return cached?.bars ?? null;
  }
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

  const raw = await env.AUTH.get<Strategy[]>(STRATEGIES_KV_KEY, 'json');
  const strategies = Array.isArray(raw) ? raw : [];
  const tier = context.subscription.tier;
  const signals: PineSignal[] = [];

  await Promise.all(
    strategies.map(async (strategy) => {
      if (strategy.language !== 'pine' || !strategy.strategyId) return;
      const tiers = Array.isArray(strategy.visibleTiers) ? strategy.visibleTiers : [];
      if (tiers.length && !tiers.includes(tier)) return;

      const ruleRaw = await env.AUTH.get<PineRule>(`strategy:rule:${strategy.strategyId}`, 'json');
      if (!ruleRaw?.maType || !ruleRaw?.fast || !ruleRaw?.slow) return;
      const interval = strategy.interval ?? '15m';
      const symbol = strategy.symbol ?? 'gold';
      const bars = await chartBars(symbol, interval);
      if (!bars) return;
      const ticket = evaluatePineRule(ruleRaw, bars);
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
        note: `Pine rule signal · ${ruleSummaryText(ruleRaw)}`,
        status: 'pending',
        createdAt: new Date(ticket.barTime * 1000).toISOString(),
        timeframe: interval,
        source: 'pine',
      });
    }),
  );

  signals.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  return json({ ok: true, signals, checkedAt: Date.now(), requestOrigin: new URL(request.url).origin });
};

function ruleSummaryText(rule: PineRule): string {
  if (rule.rsi) return `RSI(${rule.rsi.period}) ${rule.rsi.op === 'gt' ? '>' : '<'} ${rule.rsi.level}`;
  return `${rule.maType} ${rule.fast}/${rule.slow} ${rule.op === 'crossunder' ? 'crossunder' : 'crossover'}`;
}
