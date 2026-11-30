/**
 * Pine subset runtime.
 *
 * The program is evaluated bar-by-bar with Pine-style series semantics:
 * assignments append one value per bar, `x[1]` reads the previous value, and
 * stateful builtins (EMA, RSI, ATR, crossover, …) keep their own state.
 *
 * No uploaded code is ever executed with eval/new Function. The AST is data,
 * and every node is interpreted by the switch statements below.
 */
import {
  PINE_COLORS,
  PINE_PLOT_PALETTE,
  PineError,
  type Expr,
  type PineBar,
  type PineMarker,
  type PinePlotOutput,
  type PinePosition,
  type PineProgram,
  type PineRunOptions,
  type PineRunResult,
  type PineStats,
  type PineTicket,
  type PineTrade,
  type PineValue,
  type PlotSpec,
  type Stmt,
} from './types';

interface ExprState {
  outputs: PineValue[];
  bar?: number;
  ema?: number | null;
  ema2?: number | null;
  ema3?: number | null;
  buf?: number[];
  sum?: number;
  count?: number;
  avgGain?: number;
  avgLoss?: number;
  atr?: number;
  prevA?: number | null;
  prevB?: number | null;
  prevSrc?: number | null;
  prev2Src?: number | null;
}

interface OpenTrade {
  side: 'buy' | 'sell';
  entry: number;
  sl: number;
  tp: number;
  entryTime: number;
}

interface PlotAccumulator {
  spec: PlotSpec;
  values: Array<number | null>;
}

const SUPPORTED = new Set([
  'strategy',
  'indicator',
  'plot',
  'plotshape',
  'plotchar',
  'alertcondition',
  'hline',
  'bgcolor',
  'barcolor',
  'fill',
  'strategy.entry',
  'strategy.exit',
  'strategy.close',
  'strategy.close_all',
  'strategy.cancel',
  'strategy.cancel_all',
  'ta.ema',
  'ta.sma',
  'ta.rsi',
  'ta.atr',
  'ta.crossover',
  'ta.crossunder',
  'ta.change',
  'ta.highest',
  'ta.lowest',
  'ta.macd',
  'ta.bb',
  'ta.stoch',
  'ta.tr',
  'math.abs',
  'math.max',
  'math.min',
  'math.round',
  'math.floor',
  'math.ceil',
  'math.sqrt',
  'math.pow',
  'math.log',
  'math.sign',
  'math.avg',
  'nz',
  'na',
  'input.int',
  'input.float',
  'input.bool',
  'input.string',
  'input.source',
  'input.timeframe',
  'color.new',
  'color.rgb',
]);

export function calleePath(expr: Expr): string | null {
  if (expr.kind === 'ident') return expr.name;
  if (expr.kind === 'member') {
    const base = calleePath(expr.object);
    return base ? `${base}.${expr.name}` : null;
  }
  return null;
}

function num(value: PineValue): number {
  if (typeof value === 'number') return value;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (value == null) return NaN;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : NaN;
}

function intArg(value: PineValue | undefined, fallback: number): number {
  const parsed = Math.round(num(value ?? null));
  return Number.isFinite(parsed) && parsed > 0 ? Math.min(parsed, 1000) : fallback;
}

function truthy(value: PineValue): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) && value !== 0;
  if (typeof value === 'string') return value.length > 0;
  return false;
}

function record(state: ExprState, index: number, value: PineValue): void {
  while (state.outputs.length < index) state.outputs.push(null);
  state.outputs[index] = value;
}

function plotSpec(call: Expr, index: number): PlotSpec {
  const args = call.kind === 'call' ? call.args : [];
  const named = new Map<string, Expr>();
  for (const arg of args) if (arg.name) named.set(arg.name, arg.value);

  const titleNode = named.get('title');
  const title = titleNode?.kind === 'str' ? titleNode.value : `Plot ${index + 1}`;
  const paneNode = named.get('pane');
  const paneValue = paneNode?.kind === 'str' ? paneNode.value : '';
  const first = args[0]?.value;
  const sourcePath = first ? calleePath(first) : null;
  const separate =
    paneValue === 'separate' ||
    sourcePath === 'ta.rsi' ||
    sourcePath === 'ta.stoch' ||
    sourcePath === 'ta.macd' ||
    /(rsi|stoch|macd)/i.test(title);
  const colorNode = named.get('color');
  const color =
    colorNode?.kind === 'str'
      ? colorNode.value
      : colorNode?.kind === 'member'
        ? memberValue(colorNode)
        : PINE_PLOT_PALETTE[index % PINE_PLOT_PALETTE.length];

  return {
    id: `plot-${index + 1}`,
    title,
    pane: separate ? 'separate' : 'main',
    color: typeof color === 'string' ? color : undefined,
  };
}

function memberValue(expr: Expr): PineValue {
  const path = calleePath(expr);
  if (!path) return null;
  const [namespace, name] = path.split('.');
  if (!name) return null;

  if (namespace === 'color') return PINE_COLORS[name] ?? PINE_COLORS.gray;
  if (namespace === 'math') {
    if (name === 'pi') return Math.PI;
    if (name === 'e') return Math.E;
  }
  if (namespace === 'strategy') {
    if (name === 'long') return 'long';
    if (name === 'short') return 'short';
  }
  return name;
}

class Runtime {
  private readonly vars = new Map<string, Array<PineValue | undefined>>();
  private readonly states = new WeakMap<Expr, ExprState>();
  private readonly plots = new Map<Expr, PlotAccumulator>();
  private readonly plotIds = new WeakMap<Expr, string>();
  private readonly markers: PineMarker[] = [];
  private readonly trades: PineTrade[] = [];
  private readonly atr: number[];
  private readonly barSeries: Record<string, number[]>;
  private open: OpenTrade | null = null;
  private lastEntryTicket: PineTicket | null = null;
  private plotCounter = 0;
  private steps = 0;
  private entryCount = 0;
  private readonly maxSteps: number;
  private readonly maxBars: number;
  private readonly bars: PineBar[];
  private index = 0;

  constructor(private readonly program: PineProgram, bars: PineBar[], options: PineRunOptions = {}) {
    this.maxBars = Math.max(50, Math.min(options.maxBars ?? 500, 5000));
    this.maxSteps = Math.max(10_000, options.maxSteps ?? 2_000_000);
    this.bars = bars.slice(-this.maxBars);
    this.barSeries = {
      open: this.bars.map((b) => b.open),
      high: this.bars.map((b) => b.high),
      low: this.bars.map((b) => b.low),
      close: this.bars.map((b) => b.close),
      volume: this.bars.map((b) => b.volume),
      time: this.bars.map((b) => b.time),
      hl2: this.bars.map((b) => (b.high + b.low) / 2),
      hlc3: this.bars.map((b) => (b.high + b.low + b.close) / 3),
      ohlc4: this.bars.map((b) => (b.open + b.high + b.low + b.close) / 4),
    };
    this.atr = this.buildAtr(14);
  }

  run(): PineRunResult {
    for (let index = 0; index < this.bars.length; index += 1) {
      this.index = index;
      this.execBlock(this.program.body);
      this.managePosition();
    }
    this.finish();

    const last = this.bars[this.bars.length - 1];
    const plots: PinePlotOutput[] = [];
    for (const accumulator of this.plots.values()) {
      const data = accumulator.values
        .map((value, index) =>
          value != null && Number.isFinite(value)
            ? { time: this.bars[index].time, value }
            : null,
        )
        .filter((point): point is { time: number; value: number } => point !== null);
      if (!data.length) continue;
      plots.push({ ...accumulator.spec, data });
    }

    return {
      symbol: '',
      interval: '',
      lastBarTime: last?.time ?? 0,
      bars: this.bars,
      plots,
      markers: this.markers,
      ticket:
        this.lastEntryTicket && last && this.lastEntryTicket.barTime === last.time
          ? this.lastEntryTicket
          : null,
      position: this.open ? { ...this.open } : null,
      trades: this.trades,
      stats: this.stats(),
    };
  }

  /* ---------------------------------------------------------------- */
  /* Statements                                                        */
  /* ---------------------------------------------------------------- */

  private execBlock(statements: Stmt[]): void {
    for (const statement of statements) this.execStmt(statement);
  }

  private execStmt(statement: Stmt): void {
    this.tick();

    if (statement.kind === 'assign') {
      const value = this.evalExpr(statement.value);
      this.assign(statement.name, value);
      return;
    }

    if (statement.kind === 'tuple') {
      const value = this.evalExpr(statement.value);
      if (Array.isArray(value)) {
        const tuple = value as unknown as PineValue[];
        statement.names.forEach((name, index) => {
          this.assign(name, tuple[index] ?? null);
        });
      } else {
        // Single-value builtins (MACD line, Bollinger basis, %K) fill the
        // first tuple slot; the remaining slots stay empty.
        statement.names.forEach((name, index) => {
          this.assign(name, index === 0 ? value : null);
        });
      }
      return;
    }

    if (statement.kind === 'if') {
      if (truthy(this.evalExpr(statement.test))) this.execBlock(statement.consequent);
      else if (statement.alternate) this.execBlock(statement.alternate);
      return;
    }

    this.evalExpr(statement.expr);
  }

  private assign(name: string, value: PineValue): void {
    let series = this.vars.get(name);
    if (!series) {
      series = new Array(this.bars.length);
      this.vars.set(name, series);
    }
    series[this.index] = value;
  }

  private read(name: string): PineValue {
    const series = this.vars.get(name);
    if (!series) return null;
    if (series[this.index] !== undefined) return series[this.index] ?? null;
    for (let index = this.index - 1; index >= 0; index -= 1) {
      if (series[index] !== undefined) return series[index] ?? null;
    }
    return null;
  }

  /* ---------------------------------------------------------------- */
  /* Expressions                                                       */
  /* ---------------------------------------------------------------- */

  private tick(): void {
    this.steps += 1;
    if (this.steps > this.maxSteps) {
      throw new PineError('Script exceeded the execution budget — reduce loop-free complexity or history depth.');
    }
  }

  private evalExpr(expr: Expr): PineValue {
    this.tick();

    switch (expr.kind) {
      case 'num':
        return expr.value;
      case 'str':
        return expr.value;
      case 'bool':
        return expr.value;
      case 'ident':
        return this.evalIdent(expr.name);
      case 'member':
        return memberValue(expr);
      case 'index':
        return this.evalIndex(expr);
      case 'unary': {
        const value = this.evalExpr(expr.operand);
        if (expr.op === 'not') return !truthy(value);
        if (expr.op === '-') return -num(value);
        return num(value);
      }
      case 'binary':
        return this.evalBinary(expr.op, expr.left, expr.right);
      case 'ternary':
        return truthy(this.evalExpr(expr.test))
          ? this.evalExpr(expr.consequent)
          : this.evalExpr(expr.alternate);
      case 'call':
        return this.evalCall(expr);
      default:
        return null;
    }
  }

  private evalIdent(name: string): PineValue {
    if (name in this.barSeries) return this.barSeries[name][this.index];
    if (name === 'na') return null;
    return this.read(name);
  }

  private evalIndex(expr: Extract<Expr, { kind: 'index' }>): PineValue {
    const offset = Math.max(0, Math.floor(num(this.evalExpr(expr.offset))));
    const series = this.seriesOf(expr.object);
    if (!series) return null;
    const at = this.index - offset;
    return at >= 0 ? (series[at] ?? null) : null;
  }

  private seriesOf(expr: Expr): Array<PineValue | undefined> | null {
    if (expr.kind === 'ident') {
      if (expr.name in this.barSeries) return this.barSeries[expr.name];
      return this.vars.get(expr.name) ?? null;
    }
    if (expr.kind === 'call') {
      this.evalCall(expr);
      return this.stateFor(expr).outputs;
    }
    return null;
  }

  private evalBinary(op: string, leftExpr: Expr, rightExpr: Expr): PineValue {
    if (op === 'and') return truthy(this.evalExpr(leftExpr)) && truthy(this.evalExpr(rightExpr));
    if (op === 'or') return truthy(this.evalExpr(leftExpr)) || truthy(this.evalExpr(rightExpr));

    const left = this.evalExpr(leftExpr);
    const right = this.evalExpr(rightExpr);

    if (op === '+') {
      if (typeof left === 'string' || typeof right === 'string') return `${left ?? ''}${right ?? ''}`;
      return num(left) + num(right);
    }
    if (op === '-') return num(left) - num(right);
    if (op === '*') return num(left) * num(right);
    if (op === '/') {
      const divisor = num(right);
      return divisor === 0 ? NaN : num(left) / divisor;
    }
    if (op === '%') {
      const divisor = num(right);
      return divisor === 0 ? NaN : num(left) % divisor;
    }
    if (op === '>') return num(left) > num(right);
    if (op === '<') return num(left) < num(right);
    if (op === '>=') return num(left) >= num(right);
    if (op === '<=') return num(left) <= num(right);
    if (op === '==') return left === right || num(left) === num(right);
    if (op === '!=') return !(left === right || num(left) === num(right));
    return null;
  }

  private stateFor(expr: Expr): ExprState {
    let state = this.states.get(expr);
    if (!state) {
      state = { outputs: [] };
      this.states.set(expr, state);
    }
    return state;
  }

  private evalCall(call: Extract<Expr, { kind: 'call' }>): PineValue {
    const path = calleePath(call.callee);
    if (!path) throw new PineError('Unsupported call expression');

    const state = this.stateFor(call);
    if (state.bar === this.index) return state.outputs[this.index] ?? null;
    state.bar = this.index;

    const positional: PineValue[] = [];
    const named = new Map<string, PineValue>();
    for (const arg of call.args) {
      const value = this.evalExpr(arg.value);
      if (arg.name) named.set(arg.name, value);
      else positional.push(value);
    }

    const value = this.callBuiltin(path, positional, named, call);
    record(state, this.index, value);
    return value;
  }

  private callBuiltin(
    path: string,
    positional: PineValue[],
    named: Map<string, PineValue>,
    call: Expr,
  ): PineValue {
    const state = this.stateFor(call);
    const bar = this.bars[this.index];

    switch (path) {
      case 'strategy':
      case 'indicator':
        return null;

      case 'ta.ema': {
        const source = num(positional[0] ?? null);
        const length = intArg(positional[1] ?? named.get('length'), 9);
        if (!Number.isFinite(source)) return null;
        const k = 2 / (length + 1);
        state.ema = state.ema == null ? source : source * k + state.ema * (1 - k);
        return state.ema;
      }

      case 'ta.sma': {
        const source = num(positional[0] ?? null);
        const length = intArg(positional[1] ?? named.get('length'), 9);
        if (!Number.isFinite(source)) return null;
        if (!state.buf) state.buf = [];
        state.buf.push(source);
        if (state.buf.length > length) state.buf.shift();
        if (state.buf.length < length) return null;
        return state.buf.reduce((total, item) => total + item, 0) / length;
      }

      case 'ta.rsi': {
        const source = num(positional[0] ?? null);
        const length = intArg(positional[1] ?? named.get('length'), 14);
        if (!Number.isFinite(source)) return null;
        if (state.count == null) {
          state.count = 0;
          state.avgGain = 0;
          state.avgLoss = 0;
          state.prevSrc = null;
        }
        const previous = state.prevSrc;
        state.prevSrc = source;
        if (previous == null || !Number.isFinite(previous)) return null;
        const diff = source - previous;
        const gain = Math.max(diff, 0);
        const loss = Math.max(-diff, 0);
        state.count += 1;
        if (state.count <= length) {
          state.avgGain = (state.avgGain ?? 0) + gain / length;
          state.avgLoss = (state.avgLoss ?? 0) + loss / length;
        } else {
          state.avgGain = ((state.avgGain ?? 0) * (length - 1) + gain) / length;
          state.avgLoss = ((state.avgLoss ?? 0) * (length - 1) + loss) / length;
        }
        if (state.count < length) return null;
        const avgLoss = state.avgLoss ?? 0;
        return avgLoss === 0 ? 100 : 100 - 100 / (1 + (state.avgGain ?? 0) / avgLoss);
      }

      case 'ta.atr': {
        const length = intArg(positional[0] ?? named.get('length'), 14);
        if (this.index === 0) {
          state.count = 1;
          state.atr = (bar.high - bar.low) / length;
          return null;
        }
        const prevClose = this.bars[this.index - 1].close;
        const tr = Math.max(
          bar.high - bar.low,
          Math.abs(bar.high - prevClose),
          Math.abs(bar.low - prevClose),
        );
        state.count = (state.count ?? 0) + 1;
        if (state.count <= length) state.atr = (state.atr ?? 0) + tr / length;
        else state.atr = ((state.atr ?? tr) * (length - 1) + tr) / length;
        return state.count < length ? null : (state.atr ?? null);
      }

      case 'ta.tr': {
        if (this.index === 0) return bar.high - bar.low;
        const prevClose = this.bars[this.index - 1].close;
        return Math.max(bar.high - bar.low, Math.abs(bar.high - prevClose), Math.abs(bar.low - prevClose));
      }

      case 'ta.crossover':
      case 'ta.crossunder': {
        const a = num(positional[0] ?? null);
        const b = num(positional[1] ?? null);
        const prevA = state.prevA;
        const prevB = state.prevB;
        state.prevA = a;
        state.prevB = b;
        if (prevA == null || prevB == null) return false;
        if (![a, b, prevA, prevB].every(Number.isFinite)) return false;
        return path === 'ta.crossover' ? prevA <= prevB && a > b : prevA >= prevB && a < b;
      }

      case 'ta.change': {
        const source = num(positional[0] ?? null);
        const length = intArg(positional[1] ?? named.get('length'), 1);
        if (!state.buf) state.buf = [];
        state.buf.push(source);
        if (state.buf.length > length + 1) state.buf.shift();
        if (state.buf.length <= length) return null;
        return source - state.buf[0];
      }

      case 'ta.highest':
      case 'ta.lowest': {
        const source = num(positional[0] ?? null);
        const length = intArg(positional[1] ?? named.get('length'), 14);
        if (!state.buf) state.buf = [];
        state.buf.push(source);
        if (state.buf.length > length) state.buf.shift();
        if (state.buf.length < length) return null;
        return path === 'ta.highest' ? Math.max(...state.buf) : Math.min(...state.buf);
      }

      case 'ta.macd': {
        const source = num(positional[0] ?? null);
        const fast = intArg(positional[1] ?? named.get('fastlength'), 12);
        const slow = intArg(positional[2] ?? named.get('slowlength'), 26);
        const signalLength = intArg(positional[3] ?? named.get('signallength'), 9);
        if (!Number.isFinite(source)) return null;
        const fastK = 2 / (fast + 1);
        const slowK = 2 / (slow + 1);
        const signalK = 2 / (signalLength + 1);
        state.ema = state.ema == null ? source : source * fastK + state.ema * (1 - fastK);
        state.ema2 = state.ema2 == null ? source : source * slowK + state.ema2 * (1 - slowK);
        const macd = (state.ema ?? 0) - (state.ema2 ?? 0);
        state.ema3 = state.ema3 == null ? macd : macd * signalK + state.ema3 * (1 - signalK);
        return macd;
      }

      case 'ta.bb': {
        const source = num(positional[0] ?? null);
        const length = intArg(positional[1] ?? named.get('length'), 20);
        if (!Number.isFinite(source)) return null;
        if (!state.buf) state.buf = [];
        state.buf.push(source);
        if (state.buf.length > length) state.buf.shift();
        if (state.buf.length < length) return null;
        return state.buf.reduce((total, item) => total + item, 0) / length;
      }

      case 'ta.stoch': {
        const close = num(positional[0] ?? null);
        const length = intArg(positional[3] ?? named.get('length'), 14);
        const window = this.bars.slice(Math.max(0, this.index - length + 1), this.index + 1);
        if (window.length < length || !Number.isFinite(close)) return null;
        const highest = Math.max(...window.map((item) => item.high));
        const lowest = Math.min(...window.map((item) => item.low));
        if (highest === lowest) return 50;
        return ((close - lowest) / (highest - lowest)) * 100;
      }

      case 'math.abs': return Math.abs(num(positional[0] ?? null));
      case 'math.max': return Math.max(...positional.map((value) => num(value)));
      case 'math.min': return Math.min(...positional.map((value) => num(value)));
      case 'math.round': return Math.round(num(positional[0] ?? null));
      case 'math.floor': return Math.floor(num(positional[0] ?? null));
      case 'math.ceil': return Math.ceil(num(positional[0] ?? null));
      case 'math.sqrt': return Math.sqrt(num(positional[0] ?? null));
      case 'math.pow': return Math.pow(num(positional[0] ?? null), num(positional[1] ?? null));
      case 'math.log': return Math.log(num(positional[0] ?? null));
      case 'math.sign': return Math.sign(num(positional[0] ?? null));
      case 'math.avg': {
        const values = positional.map((value) => num(value)).filter(Number.isFinite);
        return values.length ? values.reduce((total, item) => total + item, 0) / values.length : null;
      }

      case 'nz': {
        const value = positional[0] ?? null;
        return value == null || (typeof value === 'number' && !Number.isFinite(value))
          ? (positional[1] ?? 0)
          : value;
      }

      case 'na': {
        const value = positional[0] ?? null;
        return value == null || (typeof value === 'number' && !Number.isFinite(value));
      }

      case 'input.int':
      case 'input.float':
      case 'input.bool':
      case 'input.string':
      case 'input.source':
      case 'input.timeframe':
        return positional[0] ?? named.get('defval') ?? null;

      case 'color.new':
        return positional[0] ?? null;
      case 'color.rgb':
        return positional[0] != null ? `rgb(${positional.slice(0, 3).join(',')})` : null;

      case 'plot':
        return this.plot(call, positional, named);

      case 'plotshape':
      case 'plotchar':
        return this.plotShape(positional, named);

      case 'alertcondition':
        return positional[0] ?? null;

      case 'hline':
      case 'bgcolor':
      case 'barcolor':
      case 'fill':
        return null;

      case 'strategy.entry':
        return this.entry(positional, named);
      case 'strategy.exit':
        return this.exit(positional, named);
      case 'strategy.close':
      case 'strategy.close_all': {
        const when = named.get('when');
        if (when !== undefined && !truthy(when)) return null;
        return this.close('close');
      }
      case 'strategy.cancel':
      case 'strategy.cancel_all':
        return null;

      default:
        if (path.startsWith('request.')) {
          throw new PineError('request.security() is not supported — strategies run on the configured symbol only.');
        }
        throw new PineError(`Unsupported function "${path}".`);
    }
  }

  /* ---------------------------------------------------------------- */
  /* Plots, markers and orders                                         */
  /* ---------------------------------------------------------------- */

  private plot(call: Expr, positional: PineValue[], named: Map<string, PineValue>): PineValue {
    const value = positional[0] ?? null;
    let accumulator = this.plots.get(call);
    if (!accumulator) {
      const id = this.plotIds.get(call) ?? `plot-${++this.plotCounter}`;
      this.plotIds.set(call, id);
      accumulator = {
        spec: { ...plotSpec(call, this.plotCounter - 1), id },
        values: new Array(this.bars.length).fill(null),
      };
      this.plots.set(call, accumulator);
    }
    const numeric = num(value);
    accumulator.values[this.index] = Number.isFinite(numeric) ? numeric : null;
    void named;
    return value;
  }

  private plotShape(positional: PineValue[], named: Map<string, PineValue>): PineValue {
    const condition = positional[0] ?? null;
    if (!truthy(condition)) return condition;
    const style = String(named.get('style') ?? '').toLowerCase();
    const text = String(named.get('text') ?? '').toLowerCase();
    const location = String(named.get('location') ?? '').toLowerCase();
    const up =
      style.includes('triangleup') ||
      location.includes('below') ||
      text.includes('buy') ||
      text.includes('long');
    const shape = style.includes('circle') ? 'circle' : up ? 'arrowUp' : 'arrowDown';
    this.addMarker({
      time: this.bars[this.index].time,
      position: up ? 'belowBar' : 'aboveBar',
      shape,
      text: String(named.get('text') ?? (up ? 'BUY' : 'SELL')),
      color: typeof named.get('color') === 'string' ? String(named.get('color')) : undefined,
    });
    return condition;
  }

  private addMarker(marker: PineMarker): void {
    if (
      this.markers.some(
        (existing) =>
          existing.time === marker.time &&
          existing.shape === marker.shape &&
          existing.text === marker.text,
      )
    ) {
      return;
    }
    this.markers.push(marker);
  }

  private entry(positional: PineValue[], named: Map<string, PineValue>): PineValue {
    const when = named.get('when');
    if (when !== undefined && !truthy(when)) return null;
    if (this.open) return null;

    const direction = String(positional[1] ?? named.get('direction') ?? 'long').toLowerCase();
    const side: 'buy' | 'sell' = direction.includes('short') ? 'sell' : 'buy';
    const bar = this.bars[this.index];
    const entry = bar.close;
    const atr = this.atr[this.index];
    const risk = Number.isFinite(atr) && atr > 0 ? atr : Math.max(entry * 0.002, 0.00001);
    const dir = side === 'buy' ? 1 : -1;

    this.open = {
      side,
      entry,
      sl: entry - dir * risk * 1.5,
      tp: entry + dir * risk * 2.5,
      entryTime: bar.time,
    };
    this.lastEntryTicket = {
      side,
      entry,
      sl: this.open.sl,
      tp: this.open.tp,
      barTime: bar.time,
    };
    this.entryCount += 1;
    this.addMarker({
      time: bar.time,
      position: side === 'buy' ? 'belowBar' : 'aboveBar',
      shape: side === 'buy' ? 'arrowUp' : 'arrowDown',
      text: side === 'buy' ? 'BUY' : 'SELL',
    });
    return null;
  }

  private exit(positional: PineValue[], named: Map<string, PineValue>): PineValue {
    void positional;
    if (!this.open) return null;
    const when = named.get('when');
    if (when !== undefined && !truthy(when)) return null;
    const stop = named.get('stop');
    const limit = named.get('limit');
    const loss = named.get('loss');
    const profit = named.get('profit');
    const direction = this.open.side === 'buy' ? 1 : -1;

    if (stop != null && Number.isFinite(num(stop))) this.open.sl = num(stop);
    if (limit != null && Number.isFinite(num(limit))) this.open.tp = num(limit);
    if (loss != null && Number.isFinite(num(loss))) this.open.sl = this.open.entry - direction * Math.abs(num(loss));
    if (profit != null && Number.isFinite(num(profit))) this.open.tp = this.open.entry + direction * Math.abs(num(profit));

    if (this.lastEntryTicket && this.lastEntryTicket.barTime === this.open.entryTime) {
      this.lastEntryTicket.sl = this.open.sl;
      this.lastEntryTicket.tp = this.open.tp;
    }
    return null;
  }

  private close(reason: 'close' | 'stop' | 'target' | 'end'): PineValue {
    if (!this.open) return null;
    const price = this.bars[this.index]?.close ?? this.open.entry;
    this.closeTrade(price, reason);
    return null;
  }

  private closeTrade(price: number, reason: 'close' | 'stop' | 'target' | 'end'): void {
    if (!this.open) return;
    const trade = this.open;
    const risk = Math.abs(trade.entry - trade.sl) || Math.max(trade.entry * 0.002, 0.00001);
    const direction = trade.side === 'buy' ? 1 : -1;
    const r = ((price - trade.entry) * direction) / risk;
    this.trades.push({
      side: trade.side,
      entry: trade.entry,
      exit: price,
      entryTime: trade.entryTime,
      exitTime: this.bars[this.index]?.time ?? trade.entryTime,
      r: Number.isFinite(r) ? r : 0,
      reason,
    });
    this.addMarker({
      time: this.bars[this.index]?.time ?? trade.entryTime,
      position: trade.side === 'buy' ? 'aboveBar' : 'belowBar',
      shape: 'circle',
      text: reason === 'stop' ? 'SL' : reason === 'target' ? 'TP' : 'EXIT',
    });
    this.open = null;
  }

  private managePosition(): void {
    if (!this.open) return;
    const bar = this.bars[this.index];
    if (!bar || bar.time === this.open.entryTime) return;

    if (this.open.side === 'buy') {
      if (bar.low <= this.open.sl) this.closeTrade(this.open.sl, 'stop');
      else if (bar.high >= this.open.tp) this.closeTrade(this.open.tp, 'target');
    } else {
      if (bar.high >= this.open.sl) this.closeTrade(this.open.sl, 'stop');
      else if (bar.low <= this.open.tp) this.closeTrade(this.open.tp, 'target');
    }
  }

  private finish(): void {
    if (this.open) {
      const last = this.bars[this.bars.length - 1];
      this.closeTrade(last?.close ?? this.open.entry, 'end');
    }
  }

  private stats(): PineStats {
    const trades = this.trades.length;
    const wins = this.trades.filter((trade) => trade.r > 0).length;
    const avgR = trades ? this.trades.reduce((total, trade) => total + trade.r, 0) / trades : 0;
    let equity = 0;
    let peak = 0;
    let maxDrawdown = 0;
    for (const trade of this.trades) {
      equity += trade.r;
      peak = Math.max(peak, equity);
      maxDrawdown = Math.max(maxDrawdown, peak - equity);
    }
    return {
      trades,
      wins,
      winRate: trades ? wins / trades : 0,
      avgR,
      maxDrawdown,
    };
  }

  private buildAtr(length: number): number[] {
    const out = new Array(this.bars.length).fill(NaN);
    let atr = 0;
    for (let index = 0; index < this.bars.length; index += 1) {
      const bar = this.bars[index];
      const tr =
        index === 0
          ? bar.high - bar.low
          : Math.max(
              bar.high - bar.low,
              Math.abs(bar.high - this.bars[index - 1].close),
              Math.abs(bar.low - this.bars[index - 1].close),
            );
      if (index < length) {
        atr += tr / length;
        out[index] = index === length - 1 ? atr : NaN;
      } else {
        atr = (atr * (length - 1) + tr) / length;
        out[index] = atr;
      }
    }
    return out;
  }
}

export function runProgram(
  program: PineProgram,
  bars: PineBar[],
  options: PineRunOptions = {},
): PineRunResult {
  if (!Array.isArray(bars) || bars.length < 10) {
    throw new PineError('Not enough price history to evaluate the strategy.');
  }
  const clean = bars.filter(
    (bar) =>
      bar &&
      Number.isFinite(bar.time) &&
      Number.isFinite(bar.open) &&
      Number.isFinite(bar.high) &&
      Number.isFinite(bar.low) &&
      Number.isFinite(bar.close),
  );
  if (clean.length < 10) throw new PineError('Not enough valid price bars.');
  return new Runtime(program, clean, options).run();
}

/** Exposed for the compiler and tests. */
export { SUPPORTED as PINE_SUPPORTED_FUNCTIONS, plotSpec as pinePlotSpec };
