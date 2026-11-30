/**
 * Pine Script support for owner-published strategies.
 *
 * The owner's Pine source NEVER leaves the server. At upload time we compile a
 * small, explicit subset into a numeric rule; the signal endpoint evaluates
 * that rule against TradingView chart bars and returns only the resulting
 * ticket (side, entry, stop, target). No derived rule or source is returned to
 * members.
 *
 * Supported subset:
 *   //@version=5
 *   strategy("Name", overlay=true)
 *   fast = ta.ema(close, 9)        // ta.sma also supported
 *   slow = ta.ema(close, 21)
 *   longSignal = ta.crossover(fast, slow)
 *   shortSignal = ta.crossunder(fast, slow)
 *   rsiSignal = ta.rsi(close, 14) > 70
 *   strategy.entry("Long", strategy.long)
 *   strategy.exit("Exit", stop=..., limit=...)  // or stop_atr / target_atr
 */

export { compileProgram, runProgram } from './pine/index';
export type {
  PineProgram,
  PineCompileProgramResult,
  PineRunResult,
  PinePlotOutput,
  PineMarker,
  PineTrade,
  PineStats,
  PinePosition,
} from './pine/index';

export type StrategyLanguage = 'pine' | 'python' | 'mql5' | 'json';

export interface PineRule {
  maType: 'ema' | 'sma';
  fast: number;
  slow: number;
  op: 'cross' | 'crossunder' | 'gt' | 'lt';
  rsi?: { period: number; level: number; op: 'gt' | 'lt' };
  side: 'buy' | 'sell';
  atrStop: number;
  atrTarget: number;
}

export interface PineCompileResult {
  ok: boolean;
  summary: string;
  rule: PineRule | null;
  errors: string[];
}

export interface PineBar {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface PineTicket {
  side: 'buy' | 'sell';
  entry: number;
  sl: number;
  tp: number;
  barTime: number;
}

/** Detect the language of an uploaded strategy file. */
export function detectStrategyLanguage(source: string, filename = ''): StrategyLanguage {
  const name = filename.toLowerCase();
  const text = source.trim();
  if (name.endsWith('.pine') || /^\/\/@version\s*=\s*\d/i.test(text) || /\bta\.(ema|sma|crossover|crossunder|rsi)\s*\(/i.test(text)) {
    return 'pine';
  }
  if (name.endsWith('.mq5') || name.endsWith('.mq4') || /\bOnCalculate\s*\(|\bOrderSend\s*\(/i.test(text)) {
    return 'mql5';
  }
  const stripped = text.replace(/^\s*\/\/.*$/gm, '').trim();
  if (name.endsWith('.py') || /\bdef\s+on_bar\s*\(|\bimport\s+MetaTrader5\b/i.test(text)) {
    return 'python';
  }
  if (stripped.startsWith('{') || stripped.startsWith('[')) return 'json';
  return 'python';
}

function uniqueNumbers(values: number[]): number[] {
  return values.filter((v, i) => values.indexOf(v) === i).sort((a, b) => a - b);
}

/** Compile the supported Pine subset to a private numeric rule. */
export function compilePine(source: string): PineCompileResult {
  const errors: string[] = [];
  const text = String(source ?? '');
  const code = text.replace(/\/\/[^\n]*/g, ' ').replace(/\/\*[\s\S]*?\*\//g, ' ');
  if (code.trim().length < 12) errors.push('Pine source is empty.');
  if (!/\b(indicator|strategy)\s*\(/i.test(code)) {
    errors.push('Expected an indicator() or strategy() declaration.');
  }

  const maCalls = Array.from(code.matchAll(/\bta\.(ema|sma)\s*\(\s*close\s*,\s*(\d+)\s*\)/gi)).map((m) => ({
    type: m[1].toLowerCase() as 'ema' | 'sma',
    period: Number(m[2]),
  }));
  const periods = uniqueNumbers(maCalls.map((c) => c.period)).filter((n) => n >= 2 && n <= 400);
  if (periods.length < 2 && !/\bta\.rsi\s*\(/i.test(code)) {
    errors.push('Add two moving averages, e.g. ta.ema(close, 9) and ta.ema(close, 21), or an RSI condition.');
  }

  const rsiMatch = code.match(
    /\bta\.rsi\s*\(\s*close\s*,\s*(\d+)\s*\)\s*([<>])\s*(\d+(?:\.\d+)?)/i,
  );
  let rsi: PineRule['rsi'];
  let op: PineRule['op'] = 'cross';
  if (rsiMatch) {
    const period = Number(rsiMatch[1]);
    const level = Number(rsiMatch[3]);
    if (period < 2 || period > 200 || level < 0 || level > 100) {
      errors.push('RSI period must be 2–200 and the level must be 0–100.');
    } else {
      rsi = { period, level, op: rsiMatch[2] === '>' ? 'gt' : 'lt' };
      op = rsi.op;
    }
  } else if (/\bta\.crossunder\s*\(/i.test(code)) {
    op = 'crossunder';
  } else if (!/\bta\.crossover\s*\(/i.test(code)) {
    errors.push('Add ta.crossover(fast, slow) or ta.crossunder(fast, slow) as the entry condition.');
  }

  const stopMatch =
    code.match(/\b(?:stop_atr|stopAtr|atrStop)\s*[:=]\s*(\d+(?:\.\d+)?)/i) ??
    code.match(/\bstop\s*=\s*(\d+(?:\.\d+)?)\s*\*\s*(?:ta\.)?atr\s*\(/i);
  const targetMatch =
    code.match(/\b(?:target_atr|targetAtr|atrTarget)\s*[:=]\s*(\d+(?:\.\d+)?)/i) ??
    code.match(/\blimit\s*=\s*(\d+(?:\.\d+)?)\s*\*\s*(?:ta\.)?atr\s*\(/i);

  const side: PineRule['side'] = /strategy\.short|strategy\.close\s*\(\s*["']short/i.test(code)
    ? 'sell'
    : op === 'crossunder'
      ? 'sell'
      : 'buy';

  const rule: PineRule = {
    maType: maCalls[0]?.type ?? 'ema',
    fast: periods[0] ?? 9,
    slow: periods[1] ?? 21,
    op,
    rsi,
    side,
    atrStop: clampNumber(stopMatch ? Number(stopMatch[1]) : 1.5, 0.1, 20),
    atrTarget: clampNumber(targetMatch ? Number(targetMatch[1]) : 2.5, 0.1, 40),
  };

  const summary = rsi
    ? `${rule.side.toUpperCase()} when RSI(${rsi.period}) ${rsi.op === 'gt' ? '>' : '<'} ${rsi.level}; ATR stops ${rule.atrStop}/${rule.atrTarget}.`
    : `${rule.side.toUpperCase()} on ${rule.maType} ${rule.fast}/${rule.slow} ${op === 'crossunder' ? 'crossunder' : 'crossover'}; ATR stops ${rule.atrStop}/${rule.atrTarget}.`;

  return { ok: errors.length === 0, summary, rule: errors.length ? null : rule, errors };
}

function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

function movingAverage(bars: PineBar[], period: number, type: 'ema' | 'sma'): number[] {
  const out: number[] = [];
  let sum = 0;
  const k = 2 / (period + 1);
  for (let i = 0; i < bars.length; i += 1) {
    const close = bars[i].close;
    if (type === 'sma') {
      sum += close;
      if (i >= period) sum -= bars[i - period].close;
      out.push(i >= period - 1 ? sum / period : NaN);
    } else if (i === 0) {
      out.push(close);
    } else {
      out.push(close * k + out[i - 1] * (1 - k));
    }
  }
  return out;
}

function rsiSeries(bars: PineBar[], period: number): number[] {
  const out: number[] = new Array(bars.length).fill(NaN);
  if (bars.length <= period) return out;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= period; i += 1) {
    const diff = bars[i].close - bars[i - 1].close;
    gain += Math.max(diff, 0);
    loss += Math.max(-diff, 0);
  }
  let avgGain = gain / period;
  let avgLoss = loss / period;
  out[period] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  for (let i = period + 1; i < bars.length; i += 1) {
    const diff = bars[i].close - bars[i - 1].close;
    avgGain = (avgGain * (period - 1) + Math.max(diff, 0)) / period;
    avgLoss = (avgLoss * (period - 1) + Math.max(-diff, 0)) / period;
    out[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  }
  return out;
}

function atrSeries(bars: PineBar[], period = 14): number[] {
  const out: number[] = new Array(bars.length).fill(NaN);
  if (bars.length < 2) return out;
  const tr: number[] = [bars[0].high - bars[0].low];
  for (let i = 1; i < bars.length; i += 1) {
    const prev = bars[i - 1].close;
    tr.push(Math.max(bars[i].high - bars[i].low, Math.abs(bars[i].high - prev), Math.abs(bars[i].low - prev)));
  }
  let sum = 0;
  for (let i = 0; i < Math.min(period, tr.length); i += 1) sum += tr[i];
  let atr = sum / Math.min(period, tr.length);
  for (let i = 0; i < bars.length; i += 1) {
    if (i >= period && i < tr.length) atr = (atr * (period - 1) + tr[i]) / period;
    out[i] = atr;
  }
  return out;
}

/** Evaluate a compiled rule on TradingView chart bars. Returns null when flat. */
export function evaluatePineRule(rule: PineRule, bars: PineBar[]): PineTicket | null {
  if (!Array.isArray(bars) || bars.length < Math.max(rule.fast, rule.slow, rule.rsi?.period ?? 0, 16) + 2) {
    return null;
  }
  const prev = bars.length - 2;
  const curr = bars.length - 1;
  const fast = movingAverage(bars, rule.fast, rule.maType);
  const slow = movingAverage(bars, rule.slow, rule.maType);
  const rsi = rule.rsi ? rsiSeries(bars, rule.rsi.period) : null;

  let fired = false;
  if (rule.rsi && rsi) {
    fired = rule.rsi.op === 'gt'
      ? rsi[prev] <= rule.rsi.level && rsi[curr] > rule.rsi.level
      : rsi[prev] >= rule.rsi.level && rsi[curr] < rule.rsi.level;
  } else if (rule.op === 'crossunder') {
    fired = fast[prev] >= slow[prev] && fast[curr] < slow[curr];
  } else {
    fired = fast[prev] <= slow[prev] && fast[curr] > slow[curr];
  }
  if (!fired || !Number.isFinite(bars[curr].close)) return null;

  const entry = bars[curr].close;
  const atr = atrSeries(bars)[curr];
  const stop = Number.isFinite(atr) && atr > 0 ? atr : Math.max(entry * 0.002, 0.01);
  const direction = rule.side === 'sell' ? -1 : 1;
  return {
    side: rule.side,
    entry,
    sl: entry - direction * stop * rule.atrStop,
    tp: entry + direction * stop * rule.atrTarget,
    barTime: bars[curr].time,
  };
}
