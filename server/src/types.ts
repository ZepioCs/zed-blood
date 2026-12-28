import type { Token } from './lexer.ts';

export type Ty =
  | { readonly kind: 'named'; readonly name: string; readonly args: readonly Ty[] }
  | { readonly kind: 'slice'; readonly element: Ty }
  | { readonly kind: 'array'; readonly element: Ty }
  | { readonly kind: 'tuple'; readonly elements: readonly Ty[] }
  | { readonly kind: 'fn'; readonly params: readonly Ty[]; readonly result: Ty }
  | { readonly kind: 'unknown' };

export const UNKNOWN: Ty = { kind: 'unknown' };
export const UNIT: Ty = { kind: 'tuple', elements: [] };

export function named(name: string, args: readonly Ty[] = []): Ty {
  return { kind: 'named', name, args };
}

export const BUILTIN_TYPES = [
  'u8', 'u16', 'u32', 'u64', 'i8', 'i16', 'i32', 'i64', 'f32', 'f64', 'bool', 'str', 'buf',
] as const;

const BUILTINS = new Set<string>(BUILTIN_TYPES);

export function isBuiltin(name: string): boolean {
  return BUILTINS.has(name);
}

export function mapNames(ty: Ty, rename: (name: string, args: readonly Ty[]) => Ty): Ty {
  const go = (inner: Ty): Ty => mapNames(inner, rename);
  switch (ty.kind) {
    case 'named':
      return rename(ty.name, ty.args.map(go));
    case 'slice':
    case 'array':
      return { kind: ty.kind, element: go(ty.element) };
    case 'tuple':
      return { kind: 'tuple', elements: ty.elements.map(go) };
    case 'fn':
      return { kind: 'fn', params: ty.params.map(go), result: go(ty.result) };
    case 'unknown':
      return ty;
  }
}

/** Replaces type parameters with what `unify` bound them to. */
export function substitute(ty: Ty, bindings: ReadonlyMap<string, Ty>): Ty {
  return mapNames(ty, (name, args) => bindings.get(name) ?? named(name, args));
}

/** Matches a declared type against an actual one, binding the names in `params`. */
export function unify(declared: Ty, actual: Ty, params: ReadonlySet<string>, bindings: Map<string, Ty>): boolean {
  if (actual.kind === 'unknown' || declared.kind === 'unknown') return true;
  if (declared.kind === 'named') {
    if (params.has(declared.name)) {
      const bound = bindings.get(declared.name);
      if (!bound || bound.kind === 'unknown') bindings.set(declared.name, actual);
      return true;
    }
    if (actual.kind !== 'named' || actual.name !== declared.name) return false;
    return declared.args.every((arg, i) => unify(arg, actual.args[i] ?? UNKNOWN, params, bindings));
  }
  if (declared.kind === 'slice') {
    if (actual.kind === 'slice' || actual.kind === 'array') return unify(declared.element, actual.element, params, bindings);
    if (actual.kind === 'named' && actual.name === 'std.Vec') return unify(declared.element, actual.args[0] ?? UNKNOWN, params, bindings);
    return false;
  }
  if (declared.kind === 'array') return actual.kind === 'array' && unify(declared.element, actual.element, params, bindings);
  if (declared.kind === 'tuple') {
    return actual.kind === 'tuple'
      && actual.elements.length === declared.elements.length
      && declared.elements.every((element, i) => unify(element, actual.elements[i] ?? UNKNOWN, params, bindings));
  }
  if (actual.kind !== 'fn') return false;
  declared.params.forEach((param, i) => unify(param, actual.params[i] ?? UNKNOWN, params, bindings));
  return unify(declared.result, actual.result, params, bindings);
}

export interface Parsed {
  readonly ty: Ty;
  readonly next: number;
}

const PREFIXES = new Set(['mut', 'move', 'view', 'linear', 'dyn']);

function isOp(token: Token | undefined, text: string): boolean {
  return token?.kind === 'op' && token.text === text;
}

/** Parses a comma separated type list that ends with `close`. */
function parseList(tokens: readonly Token[], from: number, close: string): { items: Ty[]; next: number } {
  const items: Ty[] = [];
  let i = from;
  while (i < tokens.length && !isOp(tokens[i], close)) {
    const item = parseType(tokens, i);
    if (item.next === i) break;
    items.push(item.ty);
    i = item.next;
    if (!isOp(tokens[i], ',')) break;
    i++;
  }
  return { items, next: isOp(tokens[i], close) ? i + 1 : i };
}

/** Parses the type at `from`; `next === from` when there is none. Names stay as written. */
export function parseType(tokens: readonly Token[], from: number): Parsed {
  let i = from;
  while (tokens[i]?.kind === 'id' && PREFIXES.has(tokens[i]?.text ?? '')) i++;
  const token = tokens[i];
  if (!token) return { ty: UNKNOWN, next: from };

  let result: Parsed;
  if (isOp(token, '[')) {
    const element = parseType(tokens, i + 1);
    let end = element.next;
    const sized = isOp(tokens[end], ';');
    while (end < tokens.length && !isOp(tokens[end], ']')) end++;
    result = { ty: { kind: sized ? 'array' : 'slice', element: element.ty }, next: end + 1 };
  } else if (isOp(token, '(')) {
    const { items, next } = parseList(tokens, i + 1, ')');
    const only = items.length === 1 ? items[0] : undefined;
    result = { ty: only ?? { kind: 'tuple', elements: items }, next };
  } else if (isOp(token, '|') || isOp(token, '||')) {
    const list = isOp(token, '||') ? { items: [], next: i + 1 } : parseList(tokens, i + 1, '|');
    if (!isOp(tokens[list.next], '->')) return { ty: { kind: 'fn', params: list.items, result: UNIT }, next: list.next };
    const output = parseType(tokens, list.next + 1);
    return { ty: { kind: 'fn', params: list.items, result: output.ty }, next: output.next };
  } else if (token.kind === 'id') {
    let name = token.text;
    i++;
    while (isOp(tokens[i], '.') && tokens[i + 1]?.kind === 'id') {
      name += `.${tokens[i + 1]?.text ?? ''}`;
      i += 2;
    }
    let args: Ty[] = [];
    if (isOp(tokens[i], '<')) {
      const list = parseList(tokens, i + 1, '>');
      args = list.items;
      i = list.next;
    }
    result = { ty: named(name, args), next: i };
  } else {
    return { ty: UNKNOWN, next: from };
  }
  if (isOp(tokens[result.next], '->')) {
    const output = parseType(tokens, result.next + 1);
    const params = result.ty.kind === 'tuple' ? result.ty.elements : [result.ty];
    return { ty: { kind: 'fn', params, result: output.ty }, next: output.next };
  }
  return result;
}
