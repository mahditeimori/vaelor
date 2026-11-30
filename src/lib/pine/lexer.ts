/**
 * Pine subset lexer.
 *
 * Pine is indentation-sensitive, so we first collapse physical lines into
 * logical lines (joining continuations inside brackets) and keep the leading
 * indent. The parser then works on `LogicalLine[]` instead of raw text.
 */
import { PineError } from './types';

export type TokenType = 'ident' | 'number' | 'string' | 'op';

export interface Token {
  type: TokenType;
  value: string;
  line: number;
  col: number;
}

export interface LogicalLine {
  indent: number;
  line: number;
  tokens: Token[];
}

const TWO_CHAR_OPS = new Set(['==', '!=', '>=', '<=', ':=', '=>', '+=', '-=', '*=', '/=']);
const ONE_CHAR_OPS = new Set(['+', '-', '*', '/', '%', '>', '<', '=', '?', ':', ',', '.', '(', ')', '[', ']', '!']);

/** Remove `//` and block comments without touching string literals. */
function stripComments(line: string, inBlock: boolean): { text: string; inBlock: boolean } {
  let out = '';
  let quote: string | null = null;
  let i = 0;

  while (i < line.length) {
    if (inBlock) {
      const end = line.indexOf('*/', i);
      if (end === -1) return { text: out, inBlock: true };
      i = end + 2;
      inBlock = false;
      continue;
    }

    const ch = line[i];

    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < line.length) {
        out += line[i + 1];
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === '/' && line[i + 1] === '/') break;
    if (ch === '/' && line[i + 1] === '*') {
      inBlock = true;
      i += 2;
      continue;
    }

    out += ch;
    i += 1;
  }

  return { text: out, inBlock };
}

/** Count net bracket depth outside strings. */
function bracketDelta(text: string): number {
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '(' || ch === '[') depth += 1;
    else if (ch === ')' || ch === ']') depth -= 1;
  }
  return depth;
}

function indentOf(raw: string): number {
  let width = 0;
  for (const ch of raw) {
    if (ch === ' ') width += 1;
    else if (ch === '\t') width += 4;
    else break;
  }
  return width;
}

function isIdentStart(ch: string): boolean {
  return /[A-Za-z_]/.test(ch);
}

function isIdentPart(ch: string): boolean {
  return /[A-Za-z0-9_]/.test(ch);
}

function tokenize(text: string, line: number): Token[] {
  const tokens: Token[] = [];
  let i = 0;

  while (i < text.length) {
    const ch = text[i];

    if (ch === ' ' || ch === '\t') {
      i += 1;
      continue;
    }

    const col = i + 1;

    if (ch === '"' || ch === "'") {
      const quote = ch;
      let value = '';
      i += 1;
      let closed = false;
      while (i < text.length) {
        const c = text[i];
        if (c === '\\' && i + 1 < text.length) {
          const next = text[i + 1];
          value += next === 'n' ? '\n' : next === 't' ? '\t' : next;
          i += 2;
          continue;
        }
        if (c === quote) {
          i += 1;
          closed = true;
          break;
        }
        value += c;
        i += 1;
      }
      if (!closed) throw new PineError('Unterminated string literal', line);
      tokens.push({ type: 'string', value, line, col });
      continue;
    }

    if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(text[i + 1] ?? ''))) {
      let raw = '';
      let seenDot = false;
      while (i < text.length) {
        const c = text[i];
        if (/[0-9]/.test(c)) {
          raw += c;
          i += 1;
        } else if (c === '.' && !seenDot) {
          seenDot = true;
          raw += c;
          i += 1;
        } else if ((c === 'e' || c === 'E') && /[0-9+-]/.test(text[i + 1] ?? '')) {
          raw += c;
          i += 1;
          if (text[i] === '+' || text[i] === '-') {
            raw += text[i];
            i += 1;
          }
        } else {
          break;
        }
      }
      tokens.push({ type: 'number', value: raw, line, col });
      continue;
    }

    if (isIdentStart(ch)) {
      let raw = '';
      while (i < text.length && isIdentPart(text[i])) {
        raw += text[i];
        i += 1;
      }
      tokens.push({ type: 'ident', value: raw, line, col });
      continue;
    }

    const two = text.slice(i, i + 2);
    if (TWO_CHAR_OPS.has(two)) {
      tokens.push({ type: 'op', value: two, line, col });
      i += 2;
      continue;
    }

    if (ONE_CHAR_OPS.has(ch)) {
      tokens.push({ type: 'op', value: ch, line, col });
      i += 1;
      continue;
    }

    throw new PineError(`Unexpected character "${ch}"`, line);
  }

  return tokens;
}

export function lex(source: string): LogicalLine[] {
  const rawLines = source.replace(/\r\n?/g, '\n').split('\n');
  const result: LogicalLine[] = [];

  let pending = '';
  let pendingIndent = 0;
  let pendingLine = 0;
  let depth = 0;
  let inBlock = false;

  for (let index = 0; index < rawLines.length; index += 1) {
    const raw = rawLines[index];
    const lineNo = index + 1;
    const stripped = stripComments(raw, inBlock);
    inBlock = stripped.inBlock;
    const text = stripped.text;

    if (depth === 0) {
      if (!text.trim()) continue;
      pendingIndent = indentOf(raw);
      pendingLine = lineNo;
      pending = text.trimEnd();
    } else {
      pending += ` ${text.trim()}`;
    }

    depth += bracketDelta(text);
    if (depth < 0) throw new PineError('Unbalanced closing bracket', lineNo);

    if (depth === 0 && pending.trim()) {
      result.push({
        indent: pendingIndent,
        line: pendingLine,
        tokens: tokenize(pending, pendingLine),
      });
      pending = '';
    }
  }

  if (depth !== 0) throw new PineError('Unclosed bracket at end of script', rawLines.length);
  if (pending.trim()) {
    result.push({
      indent: pendingIndent,
      line: pendingLine,
      tokens: tokenize(pending, pendingLine),
    });
  }

  return result;
}
