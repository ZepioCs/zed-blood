export type TokenKind = 'id' | 'num' | 'str' | 'chr' | 'op' | 'doc' | 'eof';

export interface Token {
  readonly kind: TokenKind;
  readonly text: string;
  readonly start: number;
  readonly end: number;
  /** First token on its line. */
  readonly newline: boolean;
  /** Starts at column zero, where only items start in formatted code. */
  readonly column0: boolean;
  /** False for a string or char that runs to the end of the text without its closing quote. */
  readonly closed: boolean;
}

const OPERATORS = [
  '<<=', '>>=', '..=', '...',
  '->', '=>', '==', '!=', '<=', '>=', '&&', '||', '??', '..', '::',
  '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '<<',
];

const ID_START = /[\p{L}_]/u;
const ID_PART = /[\p{L}\p{N}_]/u;

export function isIdentifierPart(char: string): boolean {
  return ID_PART.test(char);
}

/** End offset of a quoted literal, and whether its closing quote was found. */
function scanQuoted(text: string, open: number, quote: string): { end: number; closed: boolean } {
  let i = open + 1;
  while (i < text.length) {
    const c = text[i];
    if (c === '\\') {
      i += 2;
    } else if (quote === '"' && c === '$' && text[i + 1] === '{') {
      i = skipInterpolation(text, i + 2);
    } else if (c === quote) {
      return { end: i + 1, closed: true };
    } else {
      i++;
    }
  }
  return { end: text.length, closed: false };
}

/** Offset just past the `}` that closes an interpolation whose body starts at `from`. */
function skipInterpolation(text: string, from: number): number {
  let depth = 1;
  let i = from;
  while (i < text.length) {
    const c = text[i];
    if (c === '"') {
      i = scanQuoted(text, i, '"').end;
      continue;
    }
    if (c === '\n') return i;
    if (c === '{') depth++;
    if (c === '}' && --depth === 0) return i + 1;
    i++;
  }
  return text.length;
}

export interface LexResult {
  readonly tokens: Token[];
  /** The text ends inside a line comment. */
  readonly inComment: boolean;
}

export function lex(text: string): LexResult {
  const tokens: Token[] = [];
  let i = 0;
  let newline = true;
  let lineStart = 0;
  let inComment = false;

  const push = (kind: TokenKind, start: number, end: number, closed = true): void => {
    tokens.push({ kind, text: text.slice(start, end), start, end, newline, column0: start === lineStart, closed });
    newline = false;
    i = end;
  };

  while (i < text.length) {
    const c = text.charAt(i);
    if (c === '\n') {
      i++;
      newline = true;
      lineStart = i;
      continue;
    }
    if (c === ' ' || c === '\t' || c === '\r' || c === '\uFEFF') {
      i++;
      if (c === '\uFEFF') lineStart = i;
      continue;
    }
    if (c === '/' && text[i + 1] === '/') {
      const at = text.indexOf('\n', i);
      const end = at < 0 ? text.length : at;
      inComment = at < 0;
      if (text[i + 2] === '/' && text[i + 3] !== '/') push('doc', i, end);
      i = end;
      continue;
    }
    if (c === '"' || ((c === 'b' || c === 'c') && text[i + 1] === '"')) {
      const quote = c === '"' ? i : i + 1;
      if (text.startsWith('"""', quote)) {
        const close = text.indexOf('"""', quote + 3);
        push('str', i, close < 0 ? text.length : close + 3, close >= 0);
      } else {
        const { end, closed } = scanQuoted(text, quote, '"');
        push('str', i, end, closed);
      }
      continue;
    }
    if (c === 'r' && (text[i + 1] === '"' || text[i + 1] === '#')) {
      const raw = /^r(#*)"/.exec(text.slice(i, i + 16));
      if (raw) {
        const fence = `"${raw[1] ?? ''}`;
        const close = text.indexOf(fence, i + raw[0].length);
        push('str', i, close < 0 ? text.length : close + fence.length, close >= 0);
        continue;
      }
      // `r#test` names an item that is also a keyword.
      let end = i + 2;
      while (end < text.length && ID_PART.test(text.charAt(end))) end++;
      push('id', i, end);
      continue;
    }
    if (c === "'") {
      const { end, closed } = scanQuoted(text, i, "'");
      push('chr', i, end, closed);
      continue;
    }
    if (c >= '0' && c <= '9') {
      const number = /^(0[xob][0-9a-fA-F_]+(?:[iu]\d+)?|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?(?:[iuf]\d+)?)/.exec(text.slice(i, i + 160));
      push('num', i, i + (number?.[0].length ?? 1));
      continue;
    }
    if (ID_START.test(c)) {
      let end = i + 1;
      while (end < text.length && ID_PART.test(text.charAt(end))) end++;
      push('id', i, end);
      continue;
    }
    const op = OPERATORS.find((candidate) => text.startsWith(candidate, i));
    push('op', i, i + (op?.length ?? 1));
  }
  return { tokens, inComment };
}
