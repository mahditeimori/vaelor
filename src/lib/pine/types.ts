/**
 * Pine-compatible strategy language — shared types.
 *
 * This is our own parser/runtime for a documented subset of Pine Script v5.
 * It never executes uploaded source: the owner's script is parsed once at
 * upload time and stored as a JSON AST in a private KV key. Members only ever
 * receive derived series, markers and signal tickets.
 */

export type PineValue = number | string | boolean | null;

export interface PineBar {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface CallArg {
  name?: string;
  value: Expr;
}

export type Expr =
  | { kind: 'num'; value: number }
  | { kind: 'str'; value: string }
  | { kind: 'bool'; value: boolean }
  | { kind: 'ident'; name: string }
  | { kind: 'member'; object: Expr; name: string }
  | { kind: 'call'; callee: Expr; args: CallArg[] }
  | { kind: 'index'; object: Expr; offset: Expr }
  | { kind: 'unary'; op: string; operand: Expr }
  | { kind: 'binary'; op: string; left: Expr; right: Expr }
  | { kind: 'ternary'; test: Expr; consequent: Expr; alternate: Expr };

export type Stmt =
  | { kind: 'assign'; name: string; op: '=' | ':='; value: Expr; declare: boolean }
  | { kind: 'expr'; expr: Expr }
  | { kind: 'if'; test: Expr; consequent: Stmt[]; alternate: Stmt[] | null }
  | { kind: 'tuple'; names: string[]; value: Expr };

export interface PlotSpec {
  id: string;
  title: string;
  pane: 'main' | 'separate';
  color?: string;
}

export interface PineProgram {
  version: number;
  title: string;
  overlay: boolean;
  body: Stmt[];
  plotSpecs: PlotSpec[];
  uses: string[];
  entryDirections: Array<'long' | 'short'>;
}

export interface PineCompileProgramResult {
  ok: boolean;
  program: PineProgram | null;
  summary: string;
  errors: string[];
}

export interface PinePlotPoint {
  time: number;
  value: number;
}

export interface PinePlotOutput {
  id: string;
  title: string;
  pane: 'main' | 'separate';
  color?: string;
  data: PinePlotPoint[];
}

export interface PineMarker {
  time: number;
  position: 'aboveBar' | 'belowBar';
  shape: 'arrowUp' | 'arrowDown' | 'circle';
  text: string;
  color?: string;
}

export interface PineTrade {
  side: 'buy' | 'sell';
  entry: number;
  exit: number;
  entryTime: number;
  exitTime: number;
  r: number;
  reason: 'stop' | 'target' | 'close' | 'end';
}

export interface PineTicket {
  side: 'buy' | 'sell';
  entry: number;
  sl: number;
  tp: number;
  barTime: number;
}

export interface PineStats {
  trades: number;
  wins: number;
  winRate: number;
  avgR: number;
  maxDrawdown: number;
}

export interface PinePosition {
  side: 'buy' | 'sell';
  entry: number;
  sl: number;
  tp: number;
  entryTime: number;
}

export interface PineRunResult {
  symbol: string;
  interval: string;
  lastBarTime: number;
  bars: PineBar[];
  plots: PinePlotOutput[];
  markers: PineMarker[];
  ticket: PineTicket | null;
  position: PinePosition | null;
  trades: PineTrade[];
  stats: PineStats;
}

export interface PineRunOptions {
  maxBars?: number;
  maxSteps?: number;
}

export class PineError extends Error {
  line?: number;

  constructor(message: string, line?: number) {
    super(line ? `${message} (line ${line})` : message);
    this.name = 'PineError';
    this.line = line;
  }
}

/** Colour names accepted by `color.*` and `plot(..., color=...)`. */
export const PINE_COLORS: Record<string, string> = {
  red: '#F0656F',
  green: '#3ED598',
  blue: '#5B9DFF',
  orange: '#F5A524',
  yellow: '#E8C547',
  white: '#E6E8EC',
  gray: '#8B93A1',
  grey: '#8B93A1',
  purple: '#A78BFA',
  aqua: '#2DD4BF',
  fuchsia: '#E879F9',
  lime: '#A3E635',
  navy: '#1E3A8A',
  teal: '#14B8A6',
  maroon: '#7F1D1D',
  olive: '#65A30D',
  silver: '#CBD5E1',
  black: '#000000',
};

export const PINE_PLOT_PALETTE = ['#A78BFA', '#3ED598', '#F5A524', '#5B9DFF', '#F0656F', '#2DD4BF'];
