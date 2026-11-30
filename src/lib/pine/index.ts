/**
 * Pine-compatible compiler facade.
 *
 * `compileProgram` parses the uploaded script once and returns a JSON-safe AST.
 * The AST is stored in a private KV key and interpreted server-side; it is
 * never sent to a member's browser.
 */
import { lex } from './lexer';
import { parse } from './parser';
import { PINE_SUPPORTED_FUNCTIONS, calleePath, pinePlotSpec, runProgram } from './runtime';
import {
  PineError,
  type Expr,
  type PineCompileProgramResult,
  type PineProgram,
  type PlotSpec,
  type Stmt,
} from './types';

export { runProgram, calleePath } from './runtime';
export * from './types';

const UNSUPPORTED_STATEMENTS = new Set(['for', 'while', 'switch', 'import', 'type', 'method', 'library']);

function collectCalls(statements: Stmt[], calls: Expr[]): void {
  const visitExpr = (expr: Expr): void => {
    if (expr.kind === 'call') {
      calls.push(expr);
      visitExpr(expr.callee);
      for (const arg of expr.args) visitExpr(arg.value);
      return;
    }
    if (expr.kind === 'member') {
      visitExpr(expr.object);
      return;
    }
    if (expr.kind === 'index') {
      visitExpr(expr.object);
      visitExpr(expr.offset);
      return;
    }
    if (expr.kind === 'unary') {
      visitExpr(expr.operand);
      return;
    }
    if (expr.kind === 'binary') {
      visitExpr(expr.left);
      visitExpr(expr.right);
      return;
    }
    if (expr.kind === 'ternary') {
      visitExpr(expr.test);
      visitExpr(expr.consequent);
      visitExpr(expr.alternate);
    }
  };

  const visitStatements = (list: Stmt[]): void => {
    for (const statement of list) {
      if (statement.kind === 'assign' || statement.kind === 'tuple') visitExpr(statement.value);
      else if (statement.kind === 'expr') visitExpr(statement.expr);
      else if (statement.kind === 'if') {
        visitExpr(statement.test);
        visitStatements(statement.consequent);
        if (statement.alternate) visitStatements(statement.alternate);
      }
    }
  };

  visitStatements(statements);
}

function scanUnsupported(source: string): string[] {
  const errors: string[] = [];
  let lines;
  try {
    lines = lex(source);
  } catch {
    return errors;
  }

  for (const line of lines) {
    const first = line.tokens[0];
    if (first?.type === 'ident' && UNSUPPORTED_STATEMENTS.has(first.value)) {
      errors.push(`"${first.value}" is not supported in this Pine subset (line ${line.line}).`);
    }
    for (let index = 0; index < line.tokens.length; index += 1) {
      const token = line.tokens[index];
      const next = line.tokens[index + 1];
      if (token.type === 'op' && token.value === '=>') {
        errors.push(`User-defined functions are not supported (line ${line.line}).`);
      }
      if (
        token.type === 'ident' &&
        ['request', 'array', 'matrix', 'map', 'table', 'label', 'line', 'box'].includes(token.value) &&
        next?.type === 'op' &&
        next.value === '.'
      ) {
        errors.push(`"${token.value}.*" is not supported (line ${line.line}).`);
      }
    }
  }

  return [...new Set(errors)];
}

function titleFromCall(call: Expr): string | null {
  if (call.kind !== 'call') return null;
  const first = call.args[0];
  if (first?.value.kind === 'str') return first.value.value;
  const title = call.args.find((arg) => arg.name === 'title');
  return title?.value.kind === 'str' ? title.value.value : null;
}

function overlayFromCall(call: Expr): boolean | null {
  if (call.kind !== 'call') return null;
  const overlay = call.args.find((arg) => arg.name === 'overlay');
  return overlay?.value.kind === 'bool' ? overlay.value.value : null;
}

function entryDirection(call: Expr): 'long' | 'short' | null {
  if (call.kind !== 'call') return null;
  const direction = call.args.find((arg) => arg.name === 'direction') ?? call.args[1];
  if (!direction) return null;
  const path = calleePath(direction.value);
  if (path === 'strategy.long') return 'long';
  if (path === 'strategy.short') return 'short';
  return null;
}

function summarize(
  plotCount: number,
  directions: Array<'long' | 'short'>,
  uses: string[],
): string {
  const parts = ['Pine strategy'];
  parts.push(plotCount ? `${plotCount} plot${plotCount === 1 ? '' : 's'}` : 'signals only');
  if (directions.length) {
    const unique = [...new Set(directions)];
    parts.push(`${unique.join('/')} entries`);
  }
  const indicators = uses
    .filter((path) => path.startsWith('ta.'))
    .map((path) => path.slice(3).toUpperCase())
    .filter((name) => name !== 'CROSSOVER' && name !== 'CROSSUNDER');
  const crosses = uses.some((path) => path === 'ta.crossover' || path === 'ta.crossunder');
  const labels = [...new Set(indicators)].slice(0, 4);
  if (crosses) labels.push('Cross');
  if (labels.length) parts.push(labels.join(', '));
  return `${parts.join(' · ')}.`;
}

export function compileProgram(source: string): PineCompileProgramResult {
  const errors = scanUnsupported(source);
  if (errors.length) {
    return { ok: false, program: null, summary: '', errors: [...new Set(errors)] };
  }

  let parsed;
  try {
    parsed = parse(source);
  } catch (error) {
    const message = error instanceof PineError ? error.message : 'Pine script could not be parsed.';
    return { ok: false, program: null, summary: '', errors: [...errors, message] };
  }

  const calls: Expr[] = [];
  collectCalls(parsed.body, calls);

  let title = 'Pine strategy';
  let overlay = true;
  let hasDeclaration = false;
  const uses: string[] = [];
  const directions: Array<'long' | 'short'> = [];
  const plotSpecs: PlotSpec[] = [];
  let actionable = 0;

  for (const call of calls) {
    if (call.kind !== 'call') continue;
    const path = calleePath(call.callee);
    if (!path) continue;
    uses.push(path);

    if (path === 'strategy' || path === 'indicator') {
      hasDeclaration = true;
      const callTitle = titleFromCall(call);
      if (callTitle) title = callTitle;
      const callOverlay = overlayFromCall(call);
      if (callOverlay != null) overlay = callOverlay;
      continue;
    }

    if (path === 'plot') {
      plotSpecs.push(pinePlotSpec(call, plotSpecs.length));
      actionable += 1;
      continue;
    }

    if (path === 'plotshape' || path === 'plotchar' || path === 'alertcondition') {
      actionable += 1;
      continue;
    }

    if (path === 'strategy.entry') {
      const direction = entryDirection(call);
      if (direction) directions.push(direction);
      actionable += 1;
      continue;
    }

    if (!PINE_SUPPORTED_FUNCTIONS.has(path)) {
      if (path.includes('.')) {
        errors.push(`Unsupported function "${path}".`);
      } else {
        errors.push(`User-defined function "${path}" is not supported.`);
      }
    }
  }

  if (!hasDeclaration) {
    errors.push('Add a strategy(...) or indicator(...) declaration.');
  }
  if (!actionable) {
    errors.push('Add at least one plot(), plotshape() or strategy.entry() call.');
  }

  if (errors.length) {
    return { ok: false, program: null, summary: '', errors: [...new Set(errors)] };
  }

  const program: PineProgram = {
    version: parsed.version,
    title,
    overlay,
    body: parsed.body,
    plotSpecs,
    uses: [...new Set(uses)],
    entryDirections: [...new Set(directions)],
  };

  return {
    ok: true,
    program,
    summary: summarize(plotSpecs.length, directions, uses),
    errors: [],
  };
}
