import type { Token } from './lexer.ts';
import { lex } from './lexer.ts';
import type { Ty } from './types.ts';
import { UNIT, UNKNOWN, parseType } from './types.ts';

export type ItemKind = 'fn' | 'const' | 'struct' | 'enum' | 'trait' | 'service' | 'layer' | 'type' | 'bundle';

export interface Param {
  readonly name: string;
  readonly mode: '' | 'mut' | 'move';
  readonly ty: Ty;
  readonly optional: boolean;
}

export interface Member {
  readonly name: string;
  readonly kind: 'field' | 'variant';
  /** The type of a field, or what a variant holds, as written. */
  readonly detail: string;
  readonly doc: string;
  /** One entry for a field; a variant's payload in order. */
  readonly payload: readonly { readonly name: string; readonly ty: Ty }[];
  readonly optional: boolean;
}

export interface Item {
  readonly kind: ItemKind;
  /** Name as written, without the namespace. */
  readonly path: string;
  readonly namespace: string;
  readonly visibility: 'pub' | 'priv' | '';
  readonly signature: string;
  readonly doc: string;
  readonly typeParams: readonly string[];
  readonly params: readonly Param[];
  readonly result: Ty;
  readonly fails: readonly Ty[];
  readonly members: readonly Member[];
}

const KINDS: Readonly<Record<string, ItemKind>> = {
  fn: 'fn', const: 'const', struct: 'struct', enum: 'enum', trait: 'trait', service: 'service', layer: 'layer', type: 'type', bundle: 'bundle',
};
const MODIFIERS = new Set(['extern', 'linear', 'shareable', 'priv', 'pub']);
const ITEM_START = new Set([...Object.keys(KINDS), ...MODIFIERS, 'impl', 'test', 'namespace']);
const CLOSERS: Readonly<Record<string, string>> = { '(': ')', '[': ']', '{': '}' };

export function isOp(token: Token | undefined, text: string): boolean {
  return token?.kind === 'op' && token.text === text;
}

export function isWord(token: Token | undefined, text: string): boolean {
  return token?.kind === 'id' && token.text === text;
}

/** Whether a new item starts here no matter which brackets are open: code being typed is often unbalanced. */
export function startsItem(token: Token | undefined): boolean {
  if (!token?.column0) return false;
  return token.kind === 'doc' || isOp(token, '@') || (token.kind === 'id' && ITEM_START.has(token.text));
}

/** Index past the bracket that closes the one at `open`, or where the next item starts. */
export function skipGroup(tokens: readonly Token[], open: number): number {
  let depth = 0;
  for (let i = open; i < tokens.length; i++) {
    const token = tokens[i];
    if (i > open && startsItem(token)) return i;
    if (token?.kind !== 'op') continue;
    if (token.text in CLOSERS) depth++;
    else if ((token.text === ')' || token.text === ']' || token.text === '}') && --depth === 0) return i + 1;
  }
  return tokens.length;
}

/** Parses `<T: Bound, U>`; returns the names and the index past `>`. */
function parseTypeParams(tokens: readonly Token[], from: number): { names: string[]; next: number } {
  const names: string[] = [];
  if (!isOp(tokens[from], '<')) return { names, next: from };
  let depth = 0;
  for (let i = from; i < tokens.length; i++) {
    const token = tokens[i];
    if (startsItem(token)) return { names, next: i };
    if (isOp(token, '<')) depth++;
    else if (isOp(token, '>') && --depth === 0) return { names, next: i + 1 };
    if (depth === 1 && token?.kind === 'id' && (isOp(tokens[i - 1], ',') || i === from + 1)) names.push(token.text);
  }
  return { names, next: tokens.length };
}

/** Index of the next `,` or closing bracket at this nesting level. */
function endOfEntry(tokens: readonly Token[], from: number): number {
  let i = from;
  while (i < tokens.length) {
    const token = tokens[i];
    if (startsItem(token)) return i;
    if (token?.kind === 'op') {
      if (token.text === ',' || token.text === ';' || token.text === ')' || token.text === ']' || token.text === '}') return i;
      if (token.text in CLOSERS) {
        i = skipGroup(tokens, i);
        continue;
      }
    }
    i++;
  }
  return i;
}

export function parseParams(tokens: readonly Token[], open: number): { params: Param[]; next: number } {
  const params: Param[] = [];
  const next = skipGroup(tokens, open);
  let i = open + 1;
  while (i < next - 1) {
    let mode: Param['mode'] = '';
    if (isWord(tokens[i], 'mut')) mode = 'mut';
    else if (isWord(tokens[i], 'move')) mode = 'move';
    if (mode) i++;
    while (isOp(tokens[i], '...')) i++;
    const name = tokens[i];
    const end = endOfEntry(tokens, i);
    if (name?.kind === 'id') {
      const typed = isOp(tokens[i + 1], ':') ? parseType(tokens, i + 2) : { ty: UNKNOWN, next: i + 1 };
      const optional = isOp(tokens[typed.next], '=');
      params.push({ name: name.text, mode, ty: typed.ty, optional });
    }
    i = Math.max(end, i) + 1;
  }
  return { params, next };
}

/** End of a field or variant and where the next one starts: after a comma, or on a new line. */
function memberEnd(tokens: readonly Token[], from: number, close: number): { end: number; next: number } {
  let i = from;
  while (i < close - 1) {
    const token = tokens[i];
    if (isOp(token, ',')) return { end: i, next: i + 1 };
    if (token?.newline) return { end: i, next: i };
    i = isOp(token, '(') || isOp(token, '[') || isOp(token, '{') ? Math.max(skipGroup(tokens, i), i + 1) : i + 1;
  }
  return { end: i, next: Math.max(i, from) };
}

function parseMembers(text: string, tokens: readonly Token[], open: number, kind: 'field' | 'variant'): Member[] {
  const members: Member[] = [];
  const next = skipGroup(tokens, open);
  let i = open + 1;
  let doc: string[] = [];
  while (i < next) {
    const token = tokens[i];
    if (token?.kind === 'doc') {
      doc.push(token.text.slice(3).trim());
      i++;
      continue;
    }
    if (isOp(token, '@')) {
      i += 2;
      while (isOp(tokens[i], '.')) i += 2;
      if (isOp(tokens[i], '(')) i = skipGroup(tokens, i);
      continue;
    }
    if (isWord(token, 'pub') || isWord(token, 'priv') || isWord(token, 'linear')) {
      i++;
      continue;
    }
    if (token?.kind !== 'id') {
      i++;
      continue;
    }
    const after = tokens[i + 1];
    let ending = memberEnd(tokens, i + 1, next);
    const end = ending.end;
    if (kind === 'field') {
      if (isOp(after, ':')) {
        const typed = parseType(tokens, i + 2);
        ending = memberEnd(tokens, typed.next, next);
        const last = tokens[typed.next - 1];
        const first = tokens[i + 2];
        members.push({
          name: token.text, kind, doc: doc.join('\n'),
          detail: first && last ? text.slice(first.start, last.end) : '',
          payload: [{ name: token.text, ty: typed.ty }],
          optional: isOp(tokens[typed.next], '='),
        });
      }
    } else {
      let payload: Member['payload'] = [];
      if (isOp(after, '{')) payload = parseMembers(text, tokens, i + 1, 'field').flatMap((field) => field.payload);
      if (isOp(after, '(')) {
        const tuple = parseType(tokens, i + 1).ty;
        payload = (tuple.kind === 'tuple' ? tuple.elements : [tuple]).map((ty, at) => ({ name: String(at), ty }));
      }
      const last = tokens[end - 1];
      members.push({
        name: token.text, kind, payload, doc: doc.join('\n'), optional: false,
        detail: after && last && end > i + 1 ? text.slice(after.start, last.end).replace(/\s+/g, ' ') : '',
      });
    }
    doc = [];
    i = ending.next;
  }
  return members;
}

/** Index where an item's signature ends: its body `{`, its `=`, or the next item. */
function endOfSignature(tokens: readonly Token[], from: number): { next: number; fails: Ty[] } {
  const fails: Ty[] = [];
  let i = from;
  let first = true;
  while (i < tokens.length) {
    const token = tokens[i];
    if (startsItem(token) && !first) break;
    first = false;
    if (isWord(token, 'needs') || isWord(token, 'fails') || isWord(token, 'from') || isWord(token, 'ensures')) {
      if (isOp(tokens[i + 1], '{')) {
        const end = skipGroup(tokens, i + 1);
        if (isWord(token, 'fails')) {
          let at = i + 2;
          while (at < end - 1) {
            const failure = parseType(tokens, at);
            if (failure.next > at) fails.push(failure.ty);
            at = Math.max(failure.next, at) + 1;
          }
        }
        i = end;
      } else {
        i++;
      }
      continue;
    }
    if (isOp(token, '{') || isOp(token, ';') || isOp(token, '}') || isOp(token, '=')) break;
    // A bodiless declaration ends at its line unless a clause continues it.
    if (token?.newline && i > from && !isWord(token, 'requires') && !isWord(token, 'where') && !isOp(token, '&&') && !isOp(token, '||')) break;
    i = isOp(token, '(') || isOp(token, '[') ? skipGroup(tokens, i) : i + 1;
  }
  return { next: i, fails };
}

/** Parses every item in a source text, including the operations of services and traits. */
export function parseItems(text: string, startNamespace = ''): Item[] {
  return parseItemTokens(text, lex(text).tokens, startNamespace);
}

export function parseItemTokens(text: string, tokens: readonly Token[], startNamespace = ''): Item[] {
  const items: Item[] = [];
  let namespace = startNamespace;

  const scan = (from: number, to: number, owner: string): void => {
    let i = from;
    let doc: string[] = [];
    let visibility: Item['visibility'] = '';
    let start = -1;
    const reset = (): void => {
      doc = [];
      visibility = '';
      start = -1;
    };
    while (i < to) {
      const token = tokens[i];
      if (!token) return;
      if (token.kind === 'doc') {
        doc.push(token.text.slice(3).replace(/^ /, ''));
        i++;
        continue;
      }
      if (isOp(token, '@')) {
        i += 2;
        while (isOp(tokens[i], '.')) i += 2;
        if (isOp(tokens[i], '(')) i = skipGroup(tokens, i);
        continue;
      }
      if (token.kind !== 'id') {
        i = isOp(token, '{') || isOp(token, '(') || isOp(token, '[') ? skipGroup(tokens, i) : i + 1;
        reset();
        continue;
      }
      if (token.text === 'namespace') {
        const path = parseType(tokens, i + 1);
        if (path.ty.kind === 'named') namespace = path.ty.name;
        i = Math.max(path.next, i + 1);
        reset();
        continue;
      }
      if (MODIFIERS.has(token.text)) {
        if (token.text === 'pub' || token.text === 'priv') visibility = token.text;
        if (start < 0) start = token.start;
        i++;
        continue;
      }
      const kind = Object.hasOwn(KINDS, token.text) ? KINDS[token.text] : undefined;
      const nameToken = tokens[i + 1];
      if (!kind || nameToken?.kind !== 'id') {
        i++;
        reset();
        continue;
      }
      if (start < 0) start = token.start;
      let path = nameToken.text;
      let at = i + 2;
      while (isOp(tokens[at], '.') && tokens[at + 1]?.kind === 'id') {
        path += `.${tokens[at + 1]?.text ?? ''}`;
        at += 2;
      }
      const generics = parseTypeParams(tokens, at);
      at = generics.next;
      let params: Param[] = [];
      let result: Ty = kind === 'fn' ? UNIT : UNKNOWN;
      if (kind === 'fn' && isOp(tokens[at], '(')) {
        const list = parseParams(tokens, at);
        params = list.params;
        at = list.next;
        if (isOp(tokens[at], '->')) {
          const output = parseType(tokens, at + 1);
          result = output.ty;
          at = output.next;
        }
      } else if ((kind === 'const' && isOp(tokens[at], ':')) || (kind === 'type' && isOp(tokens[at], '='))) {
        const typed = parseType(tokens, at + 1);
        result = typed.ty;
        at = typed.next;
      }
      const { next, fails } = endOfSignature(tokens, at);
      const last = tokens[next - 1];
      let members: Member[] = [];
      let end = next;
      if (isOp(tokens[next], '{')) {
        end = skipGroup(tokens, next);
        if (kind === 'struct') members = parseMembers(text, tokens, next, 'field');
        if (kind === 'enum') members = parseMembers(text, tokens, next, 'variant');
      }
      const fullPath = owner ? `${owner}.${path}` : path;
      items.push({
        kind, namespace, visibility, members, params, result, fails,
        path: fullPath,
        typeParams: generics.names,
        doc: doc.join('\n').trim(),
        signature: last ? text.slice(start, last.end).replace(/\s+/g, ' ') : '',
      });
      if (isOp(tokens[next], '{') && (kind === 'service' || kind === 'trait')) scan(next + 1, end - 1, fullPath);
      if (isOp(tokens[next], '=')) {
        // `= expr` or `= @intrinsic(..)`: skip to the next line.
        end = next + 1;
        while (end < to && !tokens[end]?.newline) end++;
      }
      i = Math.max(end, i + 1);
      reset();
    }
  };
  scan(0, tokens.length, '');
  return items;
}
