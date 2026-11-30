/**
 * Pine interpreter self-test.
 *
 * Run with the local esbuild binary (no test framework is installed):
 *   .\node_modules\.bin\esbuild.cmd scripts/pine-selftest.ts --bundle --platform=node --format=esm --outfile=%TEMP%\pine-selftest.mjs
 *   node %TEMP%\pine-selftest.mjs
 */
import { compileProgram, runProgram } from '../src/lib/pine/index.ts';
import type { PineBar, PineProgram } from '../src/lib/pine/types.ts';

function fail(message: string): never {
  throw new Error(`Pine self-test failed: ${message}`);
}

function ok(value: unknown, message: string): asserts value {
  if (!value) fail(message);
}

function equal<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) {
    fail(`${message} (expected ${String(expected)}, got ${String(actual)})`);
  }
}

function match(value: string, pattern: RegExp, message: string): void {
  if (!pattern.test(value)) fail(`${message} (got "${value}")`);
}

function requireProgram(program: PineProgram | null, errors: string[]): PineProgram {
  if (!program) fail(errors.join(' ') || 'no program');
  return program;
}

function bars(count: number): PineBar[] {
  const out: PineBar[] = [];
  let price = 2000;
  for (let i = 0; i < count; i += 1) {
    const drift = i < 70 ? 1.6 : i < 110 ? -1.8 : 1.2;
    const open = price;
    const close = price + drift + Math.sin(i / 2.7) * 0.9;
    out.push({
      time: 1_700_000_000 + i * 900,
      open,
      high: Math.max(open, close) + 1.4,
      low: Math.min(open, close) - 1.3,
      close,
      volume: 1000 + i,
    });
    price = close;
  }
  return out;
}

const sample = `//@version=5
strategy("Gold EMA Cross", overlay=true)
fast = ta.ema(close, 9)
slow = ta.ema(close, 21)
longSignal = ta.crossover(fast, slow)
shortSignal = ta.crossunder(fast, slow)
rsiValue = ta.rsi(close, 14)
if longSignal and rsiValue > 40
    strategy.entry("Long", strategy.long)
if shortSignal
    strategy.entry("Short", strategy.short)
plot(fast, title="EMA 9", color=color.purple)
plot(slow, title="EMA 21", color=color.orange)
plot(rsiValue, title="RSI 14", color=color.aqua)
`;

const compiled = compileProgram(sample);
equal(compiled.ok, true, compiled.errors.join(' '));
const program = requireProgram(compiled.program, compiled.errors);
equal(program.plotSpecs.length, 3, 'sample plot count');
equal(program.plotSpecs[2].pane, 'separate', 'RSI pane');
match(compiled.summary, /Pine strategy/, 'summary text');

const result = runProgram(program, bars(160));
equal(result.bars.length, 160, 'result bars');
equal(result.plots.length, 3, 'result plots');
ok(result.markers.length > 0, 'expected markers');
ok(result.trades.length > 0, 'expected trades');
ok(Number.isFinite(result.stats.avgR), 'expected finite average R');
equal(result.plots.find((plot) => plot.title === 'RSI 14')?.pane, 'separate', 'RSI result pane');

const advanced = `//@version=5
strategy("Runtime coverage", overlay=true)
var float tracker = na
atrValue = ta.atr(14)
fast = ta.ema(close, 5)
slow = ta.ema(close, 13)
[macdLine, signalLine, histLine] = ta.macd(close, 12, 26, 9)
prevFast = fast[1]
emaHistory = ta.ema(close, 9)[1]
up = ta.crossover(fast, slow)
down = ta.crossunder(fast, slow)
if up and close > slow and nz(prevFast, close) > 0
    strategy.entry("Long", strategy.long)
    strategy.exit("Exit", stop=close - atrValue * 1.5, limit=close + atrValue * 3)
else if down
    strategy.close_all(when=close < slow)
plot(fast, title="Fast EMA")
plot(slow, title="Slow EMA")
plot(macdLine, title="MACD line")
plot(emaHistory, title="EMA history")
plotshape(up, style=shape.triangleup, location=location.belowbar, text="BUY")
`;

const advancedCompiled = compileProgram(advanced);
equal(advancedCompiled.ok, true, advancedCompiled.errors.join(' '));
const advancedProgram = requireProgram(advancedCompiled.program, advancedCompiled.errors);
const advancedResult = runProgram(advancedProgram, bars(240));
equal(advancedResult.plots.length, 4, 'advanced plot count');
ok(
  advancedResult.plots.every((plot) => plot.data.length > 0),
  'every advanced plot has points',
);
equal(
  advancedResult.plots.find((plot) => plot.title === 'MACD line')?.pane,
  'separate',
  'MACD pane',
);
ok(advancedResult.trades.length > 0, 'expected advanced trades');

const unsupportedLoop = compileProgram(`//@version=5
strategy("Bad", overlay=true)
for i = 0 to 10
    strategy.entry("Long", strategy.long)
`);
equal(unsupportedLoop.ok, false, 'loop script must fail');
ok(
  unsupportedLoop.errors.some((error) => error.includes('"for"') && error.includes('line 3')),
  'loop error should name "for" and line 3',
);

const unsupportedFunction = compileProgram(`//@version=5
strategy("Bad", overlay=true)
x = ta.stdev(close, 20)
plot(x)
`);
equal(unsupportedFunction.ok, false, 'ta.stdev script must fail');
ok(
  unsupportedFunction.errors.some((error) => error.includes('ta.stdev')),
  'error should name ta.stdev',
);

const missingDeclaration = compileProgram(`x = close
plot(x)
`);
equal(missingDeclaration.ok, false, 'missing declaration must fail');
ok(
  missingDeclaration.errors.some((error) => error.includes('strategy(')),
  'error should ask for a strategy/indicator declaration',
);

console.log('Pine interpreter self-test passed.');
