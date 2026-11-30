/**
 * Recursive-descent parser for the supported Pine subset.
 *
 * Grammar (informal):
 *   program   := statement*
 *   statement := 'if' expr block ('else' (if | block))?
 *              | 'var' ident '=' expr
 *              | ident (':=' | '=') expr
 *              | '[' ident (',' ident)* ']' '=' expr
 *              | expr
 *   expr      := ternary
 *   ternary   := or ('?' expr ':' expr)?
 *   or        := and ('or' and)*
 *   and       := equality ('and' equality)*
 *   equality  := comparison (('==' | '!=') comparison)*
 *   comparison:= additive (('>' | '<' | '>=' | '<=') additive)*
 *   additive  := multiplicative (('+' | '-') multiplicative)*
 *   multiplicative := unary (('*' | '/' | '%') unary)*
 *   unary     := ('not' | '-' | '+') unary | postfix
 *   postfix   := primary (call | index | member)*
 */
import { lex, type LogicalLine, type Token } from './lexer';
import { PineError, type CallArg, type Expr, type Stmt } from './types';

class TokenStream {
  private pos = 0;

  constructor(private readonly tokens: Token[], readonly line: number) {}

  peek(offset = 0): Token | null {
    return this.tokens[this.pos + offset] ?? null;
  }

  next(): Token {
    const token = this.tokens[this.pos];
    if (!token) throw new PineError('Unexpected end of line', this.line);
    this.pos += 1;
    return token;
  }

  atEnd(): boolean {
    return this.pos >= this.tokens.length;
  }

  match(value: string): boolean {
    const token = this.peek();
    if (token && token.type === 'op' && token.value === value) {
      this.pos += 1;
      return true;
    }
    return false;
  }

  matchIdent(value: string): boolean {
    const token = this.peek();
    if (token && token.type === 'ident' && token.value === value) {
      this.pos += 1;
      return true;
    }
    return false;
  }

  expect(value: string): Token {
    const token = this.peek();
    if (!token || token.type !== 'op' || token.value !== value) {
      throw new PineError(`Expected "${value}"`, this.line);
    }
    this.pos += 1;
    return token;
  }

  expectIdent(message = 'Expected a name'): Token {
    const token = this.peek();
    if (!token || token.type !== 'ident') throw new PineError(message, this.line);
    this.pos += 1;
    return token;
  }
}

export interface ParsedProgram {
  version: number;
  body: Stmt[];
}

const TYPE_NAMES = new Set(['float', 'int', 'bool', 'string', 'color']);

class Parser {
  private pos = 0;

  constructor(private readonly lines: LogicalLine[], private readonly version: number) {}

  parse(): ParsedProgram {
    if (!this.lines.length) throw new PineError('The script is empty');
    const body = this.parseBlock(this.lines[0].indent);
    if (this.pos < this.lines.length) {
      throw new PineError('Unexpected indentation', this.lines[this.pos].line);
    }
    return { version: this.version, body };
  }

  private parseBlock(indent: number): Stmt[] {
    const out: Stmt[] = [];
    while (this.pos < this.lines.length) {
      const line = this.lines[this.pos];
      if (line.indent < indent) break;
      if (line.indent > indent) throw new PineError('Unexpected indentation', line.line);
      this.pos += 1;
      out.push(this.parseStatement(line));
    }
    return out;
  }

  private parseStatement(line: LogicalLine): Stmt {
    const tokens = line.tokens;
    const first = tokens[0];
    if (!first) throw new PineError('Empty statement', line.line);

    if (first.type === 'ident' && first.value === 'if') {
      return this.parseIf(line, 0);
    }

    if (first.type === 'ident' && first.value === 'var') {
      let index = 1;
      const typeToken = tokens[index];
      if (typeToken?.type === 'ident' && TYPE_NAMES.has(typeToken.value)) index += 1;
      const name = tokens[index];
      if (!name || name.type !== 'ident') throw new PineError('Expected a variable name after var', line.line);
      const eq = tokens[index + 1];
      if (!eq || eq.type !== 'op' || eq.value !== '=') {
        throw new PineError('Expected "=" after the var name', line.line);
      }
      const stream = new TokenStream(tokens.slice(index + 2), line.line);
      const value = this.parseExpr(stream);
      this.ensureEnd(stream);
      return { kind: 'assign', name: name.value, op: '=', value, declare: true };
    }

    if (
      first.type === 'ident' &&
      TYPE_NAMES.has(first.value) &&
      tokens[1]?.type === 'ident' &&
      tokens[2]?.type === 'op' &&
      tokens[2].value === '='
    ) {
      const stream = new TokenStream(tokens.slice(3), line.line);
      const value = this.parseExpr(stream);
      this.ensureEnd(stream);
      return { kind: 'assign', name: tokens[1].value, op: '=', value, declare: true };
    }

    if (first.type === 'op' && first.value === '[') {
      const names: string[] = [];
      let i = 1;
      while (i < tokens.length) {
        const token = tokens[i];
        if (token.type === 'op' && token.value === ']') break;
        if (token.type === 'ident') names.push(token.value);
        else if (!(token.type === 'op' && token.value === ',')) {
          throw new PineError('Expected a tuple name list', line.line);
        }
        i += 1;
      }
      if (!names.length) throw new PineError('Empty tuple assignment', line.line);
      if (!(tokens[i]?.type === 'op' && tokens[i].value === ']')) {
        throw new PineError('Unclosed tuple assignment', line.line);
      }
      if (!(tokens[i + 1]?.type === 'op' && tokens[i + 1].value === '=')) {
        throw new PineError('Expected "=" after the tuple', line.line);
      }
      const stream = new TokenStream(tokens.slice(i + 2), line.line);
      const value = this.parseExpr(stream);
      this.ensureEnd(stream);
      return { kind: 'tuple', names, value };
    }

    if (first.type === 'ident') {
      const second = tokens[1];
      if (second && second.type === 'op' && (second.value === '=' || second.value === ':=')) {
        const stream = new TokenStream(tokens.slice(2), line.line);
        const value = this.parseExpr(stream);
        this.ensureEnd(stream);
        return {
          kind: 'assign',
          name: first.value,
          op: second.value as '=' | ':=',
          value,
          declare: second.value === '=',
        };
      }
    }

    const stream = new TokenStream(tokens, line.line);
    const expr = this.parseExpr(stream);
    this.ensureEnd(stream);
    return { kind: 'expr', expr };
  }

  private parseIf(line: LogicalLine, startIndex: number): Stmt {
    const header = new TokenStream(line.tokens.slice(startIndex + 1), line.line);
    const test = this.parseExpr(header);
    this.ensureEnd(header);

    const next = this.lines[this.pos];
    if (!next || next.indent <= line.indent) {
      throw new PineError('Expected an indented block after "if"', line.line);
    }

    const consequent = this.parseBlock(next.indent);
    let alternate: Stmt[] | null = null;

    const elseLine = this.lines[this.pos];
    if (elseLine && elseLine.indent === line.indent) {
      const first = elseLine.tokens[0];
      if (first?.type === 'ident' && first.value === 'else') {
        this.pos += 1;
        if (elseLine.tokens.length > 1) {
          const second = elseLine.tokens[1];
          if (!(second.type === 'ident' && second.value === 'if')) {
            throw new PineError('Expected "if" after "else"', elseLine.line);
          }
          alternate = [this.parseIf(elseLine, 1)];
        } else {
          const altNext = this.lines[this.pos];
          if (!altNext || altNext.indent <= line.indent) {
            throw new PineError('Expected an indented block after "else"', elseLine.line);
          }
          alternate = this.parseBlock(altNext.indent);
        }
      }
    }

    return { kind: 'if', test, consequent, alternate };
  }

  private ensureEnd(stream: TokenStream): void {
    if (!stream.atEnd()) {
      const token = stream.peek();
      throw new PineError(`Unexpected token "${token?.value ?? '?'}"`, stream.line);
    }
  }

  private parseExpr(stream: TokenStream): Expr {
    return this.parseTernary(stream);
  }

  private parseTernary(stream: TokenStream): Expr {
    const test = this.parseOr(stream);
    if (stream.match('?')) {
      const consequent = this.parseExpr(stream);
      stream.expect(':');
      const alternate = this.parseExpr(stream);
      return { kind: 'ternary', test, consequent, alternate };
    }
    return test;
  }

  private parseOr(stream: TokenStream): Expr {
    let left = this.parseAnd(stream);
    while (stream.matchIdent('or')) {
      left = { kind: 'binary', op: 'or', left, right: this.parseAnd(stream) };
    }
    return left;
  }

  private parseAnd(stream: TokenStream): Expr {
    let left = this.parseEquality(stream);
    while (stream.matchIdent('and')) {
      left = { kind: 'binary', op: 'and', left, right: this.parseEquality(stream) };
    }
    return left;
  }

  private parseEquality(stream: TokenStream): Expr {
    let left = this.parseComparison(stream);
    for (;;) {
      const token = stream.peek();
      if (!token || token.type !== 'op' || (token.value !== '==' && token.value !== '!=')) break;
      stream.next();
      left = { kind: 'binary', op: token.value, left, right: this.parseComparison(stream) };
    }
    return left;
  }

  private parseComparison(stream: TokenStream): Expr {
    let left = this.parseAdditive(stream);
    for (;;) {
      const token = stream.peek();
      if (!token || token.type !== 'op' || !['>', '<', '>=', '<='].includes(token.value)) break;
      stream.next();
      left = { kind: 'binary', op: token.value, left, right: this.parseAdditive(stream) };
    }
    return left;
  }

  private parseAdditive(stream: TokenStream): Expr {
    let left = this.parseMultiplicative(stream);
    for (;;) {
      const token = stream.peek();
      if (!token || token.type !== 'op' || (token.value !== '+' && token.value !== '-')) break;
      stream.next();
      left = { kind: 'binary', op: token.value, left, right: this.parseMultiplicative(stream) };
    }
    return left;
  }

  private parseMultiplicative(stream: TokenStream): Expr {
    let left = this.parseUnary(stream);
    for (;;) {
      const token = stream.peek();
      if (!token || token.type !== 'op' || !['*', '/', '%'].includes(token.value)) break;
      stream.next();
      left = { kind: 'binary', op: token.value, left, right: this.parseUnary(stream) };
    }
    return left;
  }

  private parseUnary(stream: TokenStream): Expr {
    if (stream.matchIdent('not')) {
      return { kind: 'unary', op: 'not', operand: this.parseUnary(stream) };
    }
    const token = stream.peek();
    if (token && token.type === 'op' && (token.value === '-' || token.value === '+')) {
      stream.next();
      return { kind: 'unary', op: token.value, operand: this.parseUnary(stream) };
    }
    return this.parsePostfix(stream);
  }

  private parsePostfix(stream: TokenStream): Expr {
    let expr = this.parsePrimary(stream);
    for (;;) {
      if (stream.match('(')) {
        expr = { kind: 'call', callee: expr, args: this.parseArgs(stream) };
        continue;
      }
      if (stream.match('[')) {
        const offset = this.parseExpr(stream);
        stream.expect(']');
        expr = { kind: 'index', object: expr, offset };
        continue;
      }
      if (stream.match('.')) {
        const name = stream.expectIdent('Expected a property name after "."');
        expr = { kind: 'member', object: expr, name: name.value };
        continue;
      }
      break;
    }
    return expr;
  }

  private parseArgs(stream: TokenStream): CallArg[] {
    const args: CallArg[] = [];
    if (stream.match(')')) return args;

    for (;;) {
      let name: string | undefined;
      const first = stream.peek();
      const second = stream.peek(1);
      if (first?.type === 'ident' && second?.type === 'op' && second.value === '=') {
        name = first.value;
        stream.next();
        stream.next();
      }
      args.push({ name, value: this.parseExpr(stream) });
      if (stream.match(',')) continue;
      stream.expect(')');
      break;
    }

    return args;
  }

  private parsePrimary(stream: TokenStream): Expr {
    const token = stream.next();

    if (token.type === 'number') {
      const value = Number(token.value);
      if (!Number.isFinite(value)) throw new PineError(`Invalid number "${token.value}"`, token.line);
      return { kind: 'num', value };
    }

    if (token.type === 'string') {
      return { kind: 'str', value: token.value };
    }

    if (token.type === 'ident') {
      if (token.value === 'true' || token.value === 'false') {
        return { kind: 'bool', value: token.value === 'true' };
      }
      return { kind: 'ident', name: token.value };
    }

    if (token.type === 'op' && token.value === '(') {
      const expr = this.parseExpr(stream);
      stream.expect(')');
      return expr;
    }

    throw new PineError(`Unexpected token "${token.value}"`, token.line);
  }
}

export function parse(source: string): ParsedProgram {
  const versionMatch = /\/\/\s*@version\s*=\s*(\d+)/i.exec(source);
  const version = versionMatch ? Number(versionMatch[1]) : 5;
  const lines = lex(source);
  return new Parser(lines, version).parse();
}
