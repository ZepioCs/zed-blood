import type { Database, Symbol } from './database.ts';
import type { Token } from './lexer.ts';
import { isOp, isWord, parseParams, skipGroup, startsItem } from './items.ts';
import type { Param } from './items.ts';
import type { Ty } from './types.ts';
import { UNKNOWN, named, parseType, unify } from './types.ts';

export interface Local {
  readonly name: string;
  readonly ty: Ty;
  readonly param?: Param;
}

/** What an expression denotes: a value, or a path such as `std.sys` or `Vec`. */
export type Meaning =
  | { readonly kind: 'value'; readonly ty: Ty }
  | { readonly kind: 'path'; readonly name: string; readonly args: readonly Ty[] };

export interface Evaluated {
  readonly meaning: Meaning;
  readonly next: number;
}

const NOTHING: Meaning = { kind: 'value', ty: UNKNOWN };
const BOOL = named('bool');
const STATEMENT_WORDS = new Set(['return', 'break', 'continue', 'fail', 'let', 'while', 'for', 'defer', 'errdefer', 'assert']);
const COMPARISONS = new Set(['==', '!=', '<', '>', '<=', '>=', '&&', '||']);
const ARITHMETIC = new Set(['+', '-', '*', '/', '%', '&', '^', '<<', '|']);

export function valueOf(ty: Ty): Meaning {
  return { kind: 'value', ty };
}

export function typeOf(meaning: Meaning): Ty {
  return meaning.kind === 'value' ? meaning.ty : UNKNOWN;
}

function unwrap(ty: Ty): Ty {
  return ty.kind === 'named' && (ty.name === 'std.Option' || ty.name === 'std.Result') ? ty.args[0] ?? UNKNOWN : ty;
}

function elementOf(ty: Ty): Ty {
  if (ty.kind === 'slice' || ty.kind === 'array') return ty.element;
  if (ty.kind === 'named' && ty.args[0] && ['std.Vec', 'std.Range', 'std.Set', 'std.VecDeque', 'std.Iter'].includes(ty.name)) return ty.args[0];
  return UNKNOWN;
}

/** Reads types out of the tokens of one function, up to the cursor. */
export class Inference {
  constructor(
    private readonly db: Database,
    private readonly tokens: readonly Token[],
    private readonly namespace: string,
    private readonly typeParams: readonly string[],
  ) {}

  private resolveType(ty: Ty): Ty {
    return this.db.resolveType(ty, this.namespace, this.typeParams);
  }

  /** What `name` followed by `.next` denotes for a path or value. */
  member(target: Meaning, name: string): Meaning {
    if (target.kind === 'path') {
      const full = `${target.name}.${name}`;
      const symbol = this.db.get(full);
      if (symbol?.item.kind === 'const') return valueOf(this.db.resultType(symbol));
      if (this.db.exists(full)) return { kind: 'path', name: full, args: [] };
      const owner = named(target.name, target.args);
      const variant = this.db.variants(owner).find((candidate) => candidate.name === name);
      return variant ? valueOf(owner) : NOTHING;
    }
    const base = this.db.underlying(target.ty);
    if (base.kind === 'tuple' && /^\d+$/.test(name)) return valueOf(base.elements[Number(name)] ?? UNKNOWN);
    const field = this.db.fields(base).find((candidate) => candidate.name === name);
    return field ? valueOf(field.ty) : NOTHING;
  }

  private lookup(name: string, locals: readonly Local[]): Meaning {
    for (let i = locals.length - 1; i >= 0; i--) {
      const local = locals[i];
      if (local?.name === name) return valueOf(local.ty);
    }
    const full = this.db.resolve(name, this.namespace);
    if (!full) return NOTHING;
    const symbol = this.db.get(full);
    if (symbol?.item.kind === 'const') return valueOf(this.db.resultType(symbol));
    if (full === 'str') return { kind: 'path', name: 'std.text', args: [] };
    if (/^([iuf]\d+|bool|buf)$/.test(full)) return { kind: 'path', name: `std.${full}`, args: [] };
    return { kind: 'path', name: full, args: [] };
  }

  /** Evaluates arguments between brackets. */
  private args(open: number, locals: readonly Local[]): { types: Ty[]; next: number } {
    const next = skipGroup(this.tokens, open);
    const types: Ty[] = [];
    let i = open + 1;
    while (i < next - 1) {
      types.push(typeOf(this.expression(i, locals).meaning));
      while (i < next - 1 && !isOp(this.tokens[i], ',')) {
        const token = this.tokens[i];
        i = isOp(token, '(') || isOp(token, '[') || isOp(token, '{') ? skipGroup(this.tokens, i) : i + 1;
      }
      i++;
    }
    return { types, next };
  }

  private literal(token: Token): Ty {
    if (token.kind === 'num') {
      const suffix = /[iuf](8|16|32|64)$/.exec(token.text);
      if (suffix && !token.text.startsWith('0x')) return named(suffix[0]);
      return named(/^\d[\d_]*(\.|[eE])/.test(token.text) ? 'f64' : 'i64');
    }
    if (token.kind === 'chr') return named('u32');
    if (token.text.startsWith('b"')) return { kind: 'array', element: named('u8') };
    if (token.text.startsWith('c"')) return named('std.ffi.CStr');
    return named('str');
  }

  /** The type of a block's last expression. */
  private block(open: number, locals: readonly Local[]): Evaluated {
    const next = skipGroup(this.tokens, open);
    let last = open + 1;
    for (let i = open + 1; i < next - 1;) {
      const token = this.tokens[i];
      if (token?.newline || isOp(this.tokens[i - 1], ';')) last = i;
      i = isOp(token, '(') || isOp(token, '[') || isOp(token, '{') ? skipGroup(this.tokens, i) : i + 1;
    }
    const first = this.tokens[last];
    if (last >= next - 1 || (first?.kind === 'id' && STATEMENT_WORDS.has(first.text))) return { meaning: NOTHING, next };
    return { meaning: this.expression(last, locals).meaning, next };
  }

  private branch(from: number, locals: readonly Local[]): Evaluated {
    // Find the `{` that starts the body: conditions hold no bare braces.
    let open = from;
    while (open < this.tokens.length && !isOp(this.tokens[open], '{')) {
      if (startsItem(this.tokens[open])) return { meaning: NOTHING, next: open };
      open = isOp(this.tokens[open], '(') || isOp(this.tokens[open], '[') ? skipGroup(this.tokens, open) : open + 1;
    }
    const body = this.block(open, locals);
    if (!isWord(this.tokens[body.next], 'else')) return body;
    const other = isWord(this.tokens[body.next + 1], 'if')
      ? this.branch(body.next + 2, locals)
      : this.block(body.next + 1, locals);
    return { meaning: typeOf(body.meaning).kind === 'unknown' ? other.meaning : body.meaning, next: other.next };
  }

  private match(from: number, locals: readonly Local[]): Evaluated {
    let open = from;
    while (open < this.tokens.length && !isOp(this.tokens[open], '{')) {
      open = isOp(this.tokens[open], '(') || isOp(this.tokens[open], '[') ? skipGroup(this.tokens, open) : open + 1;
    }
    const next = skipGroup(this.tokens, open);
    for (let i = open + 1; i < next - 1;) {
      const token = this.tokens[i];
      if (isOp(token, '=>')) {
        const first = this.tokens[i + 1];
        if (isOp(first, '{')) {
          const arm = this.block(i + 1, locals);
          if (typeOf(arm.meaning).kind !== 'unknown') return { meaning: arm.meaning, next };
          i = arm.next;
          continue;
        }
        if (!(first?.kind === 'id' && STATEMENT_WORDS.has(first.text))) {
          const arm = this.expression(i + 1, locals).meaning;
          if (typeOf(arm).kind !== 'unknown') return { meaning: arm, next };
        }
      }
      i = isOp(token, '(') || isOp(token, '[') || isOp(token, '{') ? skipGroup(this.tokens, i) : i + 1;
    }
    return { meaning: NOTHING, next };
  }

  /** Evaluates the operand at `from` with everything chained onto it. */
  operand(from: number, locals: readonly Local[], header = false): Evaluated {
    const token = this.tokens[from];
    if (!token) return { meaning: NOTHING, next: from };
    let meaning: Meaning = NOTHING;
    let i = from + 1;

    if (token.kind === 'num' || token.kind === 'str' || token.kind === 'chr') {
      meaning = valueOf(this.literal(token));
    } else if (isOp(token, '-') || isOp(token, '~')) {
      return this.operand(i, locals, header);
    } else if (isOp(token, '!')) {
      return { meaning: valueOf(BOOL), next: this.operand(i, locals, header).next };
    } else if (isOp(token, '(')) {
      const { types, next } = this.args(from, locals);
      meaning = valueOf(types.length === 1 ? types[0] ?? UNKNOWN : { kind: 'tuple', elements: types });
      i = next;
    } else if (isOp(token, '[')) {
      const first = this.expression(i, locals).meaning;
      meaning = valueOf({ kind: 'array', element: typeOf(first) });
      i = skipGroup(this.tokens, from);
    } else if (isOp(token, '{')) {
      return this.block(from, locals);
    } else if (token.kind !== 'id') {
      return { meaning: NOTHING, next: i };
    } else if (token.text === 'mut' || token.text === 'move' || token.text === 'view') {
      return this.operand(i, locals, header);
    } else if (token.text === 'true' || token.text === 'false') {
      meaning = valueOf(BOOL);
    } else if (token.text === 'if') {
      return this.branch(i, locals);
    } else if (token.text === 'match') {
      return this.match(i, locals);
    } else if (token.text === 'try') {
      if (isOp(this.tokens[i], '{')) return this.block(i, locals);
      const inner = this.operand(i, locals, header);
      return { meaning: valueOf(named('std.Result', [typeOf(inner.meaning), UNKNOWN])), next: inner.next };
    } else {
      meaning = this.lookup(token.text, locals);
    }
    return this.chain(meaning, i, locals, header);
  }

  private chain(start: Meaning, from: number, locals: readonly Local[], header: boolean): Evaluated {
    let meaning = start;
    /** The receiver of the method named last, waiting for its call. */
    let receiver: Ty | undefined;
    let method: Symbol | undefined;
    let explicit: readonly Ty[] = [];
    let i = from;
    while (i < this.tokens.length) {
      const token = this.tokens[i];
      const next = this.tokens[i + 1];
      if (isOp(token, '.') && (next?.kind === 'id' || next?.kind === 'num')) {
        receiver = undefined;
        method = undefined;
        // `t.0.1` lexes its tail as one number.
        if (next.kind === 'num') {
          for (const part of next.text.split('.')) meaning = this.member(meaning, part);
        } else {
          const base = meaning.kind === 'value' ? this.db.underlying(meaning.ty) : undefined;
          const field = this.member(meaning, next.text);
          if (base && typeOf(field).kind === 'unknown') {
            receiver = base;
            method = this.db.method(base, next.text);
          }
          meaning = field;
        }
        i += 2;
        continue;
      }
      if (token?.newline) break;
      if (isOp(token, '<') && (meaning.kind === 'path' || method)) {
        const args = this.typeArgs(i);
        if (!args) break;
        if (meaning.kind === 'path') meaning = { ...meaning, args: args.types };
        explicit = args.types;
        i = args.next;
        continue;
      }
      if (isOp(token, '(')) {
        const { types, next: end } = this.args(i, locals);
        if (method && receiver) {
          meaning = valueOf(method.short === 'clone' ? receiver : this.db.callResult(method, [receiver, ...types], explicit));
        } else if (receiver) {
          meaning = valueOf(this.anyValueMethod(receiver, this.tokens[i - 1]?.text ?? ''));
        } else if (meaning.kind === 'path') {
          meaning = valueOf(this.call(meaning, types, explicit));
        } else if (meaning.ty.kind === 'fn') {
          meaning = valueOf(meaning.ty.result);
        } else {
          meaning = NOTHING;
        }
        receiver = undefined;
        method = undefined;
        explicit = [];
        i = end;
        continue;
      }
      if (isOp(token, '{') && !header && meaning.kind === 'path') {
        const owner = this.ownerType(meaning.name, meaning.args);
        if (!owner) break;
        meaning = valueOf(owner);
        i = skipGroup(this.tokens, i);
        continue;
      }
      if (isOp(token, '[')) {
        const ty = this.db.underlying(typeOf(meaning));
        const end = skipGroup(this.tokens, i);
        const ranged = this.tokens.slice(i + 1, end - 1).some((inner) => isOp(inner, '..') || isOp(inner, '..='));
        if (!ranged) meaning = valueOf(elementOf(ty));
        else if (ty.kind === 'named' && ty.name === 'str') meaning = valueOf(ty);
        else meaning = valueOf({ kind: 'slice', element: elementOf(ty) });
        i = end;
        continue;
      }
      if (isOp(token, '?')) {
        meaning = valueOf(unwrap(typeOf(meaning)));
        i++;
        continue;
      }
      break;
    }
    return { meaning, next: i };
  }

  /** Methods the compiler gives every value. */
  private anyValueMethod(receiver: Ty, name: string): Ty {
    return name === 'clone' ? receiver : UNKNOWN;
  }

  /** The struct, or the enum of the variant, that `name` spells. */
  private ownerType(name: string, args: readonly Ty[]): Ty | undefined {
    const symbol = this.db.get(name);
    return symbol && (symbol.item.kind === 'struct' || symbol.item.kind === 'type') ? named(name, args) : undefined;
  }

  private call(path: { readonly name: string; readonly args: readonly Ty[] }, args: readonly Ty[], explicit: readonly Ty[]): Ty {
    const symbol = this.db.get(path.name);
    if (symbol?.item.kind === 'fn') return this.db.callResult(symbol, args, explicit);
    return UNKNOWN;
  }

  /** Type arguments, unless the `<` turns out to be a comparison. */
  private typeArgs(open: number): { types: Ty[]; next: number } | undefined {
    const types: Ty[] = [];
    let i = open + 1;
    while (i < this.tokens.length) {
      const parsed = parseType(this.tokens, i);
      if (parsed.next === i) return undefined;
      types.push(this.resolveType(parsed.ty));
      i = parsed.next;
      if (isOp(this.tokens[i], ',')) {
        i++;
        continue;
      }
      if (!isOp(this.tokens[i], '>')) return undefined;
      const after = this.tokens[i + 1];
      return !after || isOp(after, '(') || isOp(after, '.') || isOp(after, '{') ? { types, next: i + 1 } : undefined;
    }
    return undefined;
  }

  expression(from: number, locals: readonly Local[], header = false): Evaluated {
    let { meaning, next } = this.operand(from, locals, header);
    while (next < this.tokens.length) {
      const token = this.tokens[next];
      if (!token || token.newline || token.kind === 'eof') break;
      if (isWord(token, 'is')) {
        meaning = valueOf(BOOL);
        break;
      }
      if (token.kind !== 'op') break;
      if (isOp(token, '??')) {
        meaning = valueOf(unwrap(typeOf(meaning)));
        next = this.operand(next + 1, locals, header).next;
      } else if (isOp(token, '>') && isOp(this.tokens[next + 1], '>') && this.tokens[next + 1]?.start === token.end) {
        // `>>` lexes as two tokens because it also closes nested type arguments.
        next = this.operand(next + 2, locals, header).next;
      } else if (COMPARISONS.has(token.text)) {
        // Skipping the rest is enough: whatever follows, the result is a bool.
        return { meaning: valueOf(BOOL), next: this.operand(next + 1, locals, header).next };
      } else if (isOp(token, '..') || isOp(token, '..=')) {
        const end = this.operand(next + 1, locals, header);
        const start = this.tokens[from];
        const element = start?.kind === 'num' && !/[iuf]\d+$/.test(start.text) ? typeOf(end.meaning) : typeOf(meaning);
        return { meaning: valueOf(named('std.Range', [element])), next: end.next };
      } else if (ARITHMETIC.has(token.text)) {
        const right = this.operand(next + 1, locals, header);
        const left = this.tokens[from];
        if (left?.kind === 'num' && !/[iuf]\d+$/.test(left.text)) meaning = right.meaning;
        next = right.next;
      } else {
        break;
      }
    }
    return { meaning, next };
  }

  /** Names a pattern binds when matched against `subject`. */
  pattern(from: number, to: number, subject: Ty): Local[] {
    const locals: Local[] = [];
    const ty = this.db.underlying(subject);
    let i = from;
    while (i < to && (isWord(this.tokens[i], 'mut') || isWord(this.tokens[i], 'move') || isWord(this.tokens[i], 'view'))) i++;
    const token = this.tokens[i];
    if (!token || i >= to) return locals;

    if (isOp(token, '(')) {
      const elements = ty.kind === 'tuple' ? ty.elements : [];
      this.entries(i, to).forEach(([start, end], at) => locals.push(...this.pattern(start, end, elements[at] ?? UNKNOWN)));
      return locals;
    }
    let variant: string | undefined;
    let fields: { name: string; ty: Ty }[] = [];
    if (isOp(token, '.') && this.tokens[i + 1]?.kind === 'id') {
      variant = this.tokens[i + 1]?.text;
      i += 2;
      fields = this.db.variants(ty).find((candidate) => candidate.name === variant)?.payload ?? [];
    } else if (token.kind === 'id') {
      const parsed = parseType(this.tokens, i);
      const after = this.tokens[parsed.next];
      const plain = parsed.next === i + 1 && !(parsed.next < to && (isOp(after, '{') || isOp(after, '(')));
      if (plain) {
        if (token.text !== '_' && !/^[A-Z]/.test(token.text)) locals.push({ name: token.text, ty: subject });
        return locals;
      }
      if (parsed.ty.kind === 'named') {
        const name = parsed.ty.name;
        const full = this.db.resolve(name, this.namespace);
        const symbol = full ? this.db.get(full) : undefined;
        if (full && symbol?.item.kind === 'struct') {
          fields = this.db.fields(ty.kind === 'named' && ty.name === full ? ty : named(full)).map((field) => ({ name: field.name, ty: field.ty }));
        } else {
          const dot = name.lastIndexOf('.');
          const owner = dot > 0 ? this.db.resolve(name.slice(0, dot), this.namespace) : undefined;
          const type = owner && !(ty.kind === 'named' && ty.name === owner) ? named(owner) : ty;
          fields = this.db.variants(type).find((candidate) => candidate.name === name.slice(dot + 1))?.payload ?? [];
        }
      }
      i = parsed.next;
    }
    if (i >= to) return locals;
    if (isOp(this.tokens[i], '(')) {
      this.entries(i, to).forEach(([start, end], at) => locals.push(...this.pattern(start, end, fields[at]?.ty ?? UNKNOWN)));
    } else if (isOp(this.tokens[i], '{')) {
      for (const [start, end] of this.entries(i, to)) {
        const name = this.tokens[start];
        if (name?.kind !== 'id') continue;
        const field = fields.find((candidate) => candidate.name === name.text)?.ty ?? UNKNOWN;
        if (isOp(this.tokens[start + 1], ':')) locals.push(...this.pattern(start + 2, end, field));
        else locals.push({ name: name.text, ty: field });
      }
    }
    return locals;
  }

  /** Token ranges of the comma separated entries inside the bracket at `open`. */
  entries(open: number, limit: number): [number, number][] {
    const end = Math.min(skipGroup(this.tokens, open), limit);
    const closed = isOp(this.tokens[end - 1], ')') || isOp(this.tokens[end - 1], '}') ? end - 1 : end;
    const found: [number, number][] = [];
    let start = open + 1;
    for (let i = open + 1; i < closed;) {
      const token = this.tokens[i];
      if (isOp(token, ',')) {
        found.push([start, i]);
        start = i + 1;
      }
      i = isOp(token, '(') || isOp(token, '[') || isOp(token, '{') ? skipGroup(this.tokens, i) : i + 1;
    }
    if (start < closed) found.push([start, closed]);
    return found;
  }

  params(open: number): Local[] {
    return parseParams(this.tokens, open).params.map((param) => ({ name: param.name, ty: this.resolveType(param.ty), param }));
  }

  /** The locals visible at the end of the tokens, for a body that starts at `from`. */
  locals(from: number, initial: readonly Local[], settled = false): { locals: Local[]; subject: Ty | undefined } {
    interface Scope {
      readonly base: number;
      /** The matched value's type when this scope holds match arms. */
      readonly subject: Ty | undefined;
      readonly bracket: string;
      /** Locals up to here survive from one arm to the next. */
      armBase: number;
    }
    const locals: Local[] = [...initial];
    const scopes: Scope[] = [];
    let pending: Local[] = [];
    let pendingSubject: Ty | undefined;
    let pendingMatch = false;
    /** A `let` takes effect after its initializer. */
    let deferred: { at: number; locals: Local[] } | undefined;

    for (let i = from; i < this.tokens.length; i++) {
      const token = this.tokens[i];
      if (!token) break;
      if (deferred && i >= deferred.at) {
        locals.push(...deferred.locals);
        deferred = undefined;
      }
      if (token.kind === 'op') {
        if (token.text === '(' || token.text === '[' || token.text === '{') {
          const base = locals.length;
          const match = token.text === '{' && pendingMatch;
          if (token.text === '{') {
            locals.push(...pending, ...this.closureHead(i));
            pending = [];
          }
          scopes.push({ base, subject: match ? pendingSubject ?? UNKNOWN : undefined, bracket: token.text, armBase: locals.length });
          if (token.text === '{') {
            pendingMatch = false;
            pendingSubject = undefined;
          }
        } else if (token.text === ')' || token.text === ']' || token.text === '}') {
          const scope = scopes.pop();
          if (scope) locals.length = scope.base;
        } else if (token.text === '=>') {
          const scope = scopes.at(-1);
          if (scope?.subject) {
            locals.length = scope.armBase;
            locals.push(...this.arm(i, scope.subject));
          }
        } else if (token.text === '|' && this.opensClosure(i)) {
          let end = i + 1;
          while (end < this.tokens.length && !isOp(this.tokens[end], '|')) end++;
          for (let at = i + 1; at < end; at++) {
            const name = this.tokens[at];
            if (name?.kind !== 'id' || !(isOp(this.tokens[at - 1], '|') || isOp(this.tokens[at - 1], ',') || isWord(this.tokens[at - 1], 'mut') || isWord(this.tokens[at - 1], 'move'))) continue;
            if (name.text === 'mut' || name.text === 'move') continue;
            const typed = isOp(this.tokens[at + 1], ':') ? this.resolveType(parseType(this.tokens, at + 2).ty) : UNKNOWN;
            locals.push({ name: name.text, ty: typed });
          }
          i = end;
        }
        continue;
      }
      if (token.kind !== 'id') continue;
      if (token.text === 'let') {
        const end = this.find(i + 1, ['=', ':']);
        if (end < 0) continue;
        const annotated = isOp(this.tokens[end], ':') ? parseType(this.tokens, end + 1) : undefined;
        const equals = annotated ? annotated.next : end;
        const value = isOp(this.tokens[equals], '=') ? this.expression(equals + 1, locals) : undefined;
        const ty = annotated ? this.resolveType(annotated.ty) : value ? typeOf(value.meaning) : UNKNOWN;
        const bound = this.pattern(i + 1, end, ty);
        // The cursor can sit inside the initializer, where the new name is not yet visible.
        deferred = { at: Math.max(value?.next ?? equals, equals), locals: bound };
      } else if (token.text === 'for') {
        const at = this.findWord(i + 1, 'in');
        if (at < 0) continue;
        const source = this.expression(at + 1, locals, true).meaning;
        pending = this.pattern(i + 1, at, elementOf(this.iterated(typeOf(source))));
      } else if (token.text === 'is') {
        const subject = typeOf(this.before(i, locals));
        const end = this.endOfPattern(i + 1);
        const bound = this.pattern(i + 1, end, subject);
        pending.push(...bound);
        // A guard after `&&` already sees the bound names.
        locals.push(...bound);
        i = end - 1;
      } else if (token.text === 'match') {
        pendingMatch = true;
        pendingSubject = typeOf(this.expression(i + 1, locals, true).meaning);
      } else if (token.text === 'catch') {
        pendingMatch = true;
      } else if (token.text === 'loop' && isOp(this.tokens[i + 1], '(')) {
        pending = this.params(i + 1).map(({ name, ty }) => ({ name, ty }));
        i = Math.min(skipGroup(this.tokens, i + 1), this.tokens.length) - 1;
      }
    }
    if (deferred && (settled || deferred.at < this.tokens.length)) locals.push(...deferred.locals);
    return { locals, subject: scopes.at(-1)?.subject };
  }

  private iterated(ty: Ty): Ty {
    const base = this.db.underlying(ty);
    const next = this.db.method(base, 'next');
    // A `std.Iter` yields what its `next` wraps in an Option.
    return next && elementOf(base).kind === 'unknown'
      ? { kind: 'slice', element: unwrap(this.db.callResult(next, [base], [])) }
      : base;
  }

  /** Parameters of a `{ a, b => .. }` closure. */
  private closureHead(open: number): Local[] {
    const names: Local[] = [];
    let i = open + 1;
    while (this.tokens[i]?.kind === 'id') {
      const name = this.tokens[i]?.text ?? '';
      if (name !== 'mut' && name !== 'move') names.push({ name, ty: UNKNOWN });
      i++;
      if (isOp(this.tokens[i], ',')) i++;
    }
    return isOp(this.tokens[i], '=>') && !/^[A-Z]/.test(names[0]?.name ?? 'A') ? names : [];
  }

  private opensClosure(at: number): boolean {
    const before = this.tokens[at - 1];
    return !before || (before.kind === 'op' && !['.', ')', ']', '}', '?'].includes(before.text)) || isWord(before, 'move') || isWord(before, 'return');
  }

  private arm(arrow: number, subject: Ty): Local[] {
    let start = arrow - 1;
    let depth = 0;
    let end = arrow;
    while (start > 0) {
      const token = this.tokens[start];
      if (isOp(token, ')') || isOp(token, '}') || isOp(token, ']')) depth++;
      else if (isOp(token, '(') || isOp(token, '{') || isOp(token, '[')) {
        if (depth === 0) {
          start++;
          break;
        }
        depth--;
      } else if (depth === 0 && isOp(token, ',')) {
        start++;
        break;
      } else if (depth === 0 && isWord(token, 'if')) {
        end = start;
      }
      if (depth === 0 && token?.newline) break;
      start--;
    }
    return this.pattern(start, end, subject);
  }

  private endOfPattern(from: number): number {
    let i = from;
    while (i < this.tokens.length) {
      const token = this.tokens[i];
      if (isOp(token, '&&') || isOp(token, '||') || isOp(token, ')') || isOp(token, ',') || isOp(token, '=>') || (token?.newline && i > from)) return i;
      if (isOp(token, '(')) i = skipGroup(this.tokens, i);
      else if (isOp(token, '{')) {
        // `is .A { x } {`: a brace right after a name belongs to the pattern only if another one follows it.
        const end = skipGroup(this.tokens, i);
        if (!(isOp(this.tokens[end], '{') || isOp(this.tokens[end], '&&') || isOp(this.tokens[end], '||'))) return i;
        i = end;
      } else i++;
    }
    return i;
  }

  private find(from: number, ops: readonly string[]): number {
    for (let i = from; i < this.tokens.length && i < from + 60;) {
      const token = this.tokens[i];
      if (token?.kind === 'op' && ops.includes(token.text)) return i;
      if (token?.newline && i > from && !isOp(token, '}') && !isOp(token, ')')) return -1;
      i = isOp(token, '(') || isOp(token, '{') ? skipGroup(this.tokens, i) : i + 1;
    }
    return -1;
  }

  private findWord(from: number, word: string): number {
    for (let i = from; i < this.tokens.length && i < from + 40; i++) if (isWord(this.tokens[i], word)) return i;
    return -1;
  }

  /** Start of the operand that ends right before `end`. */
  startOfOperand(end: number): number {
    let i = end - 1;
    while (i >= 0) {
      const token = this.tokens[i];
      if (isOp(token, '?')) {
        i--;
        continue;
      }
      if (isOp(token, ')') || isOp(token, ']') || isOp(token, '}') || isOp(token, '>')) {
        const open = this.openerOf(i);
        if (open < 0) return i + 1;
        const before = this.tokens[open - 1];
        const attached = before && !this.tokens[open]?.newline
          && ((before.kind === 'id' && !KEYWORDS_BEFORE_OPERAND.has(before.text)) || isOp(before, '>') || isOp(before, ')') || isOp(before, ']') || isOp(before, '?'));
        if (isOp(token, '>') && !(before?.kind === 'id')) return i + 1;
        if (!attached) return open;
        i = open - 1;
        continue;
      }
      if (token?.kind === 'id' || token?.kind === 'num' || token?.kind === 'str' || token?.kind === 'chr') {
        if (token.kind === 'id' && KEYWORDS_BEFORE_OPERAND.has(token.text)) return i + 1;
        if (isOp(this.tokens[i - 1], '.')) {
          const previous = this.tokens[i - 2];
          const chained = previous && (previous.kind !== 'op' || [')', ']', '}', '?', '>'].includes(previous.text))
            && !(previous.kind === 'id' && KEYWORDS_BEFORE_OPERAND.has(previous.text));
          if (!chained) return i - 1;
          i -= 2;
          continue;
        }
        return i;
      }
      return i + 1;
    }
    return 0;
  }

  private openerOf(close: number): number {
    const angle = isOp(this.tokens[close], '>');
    let depth = 0;
    for (let i = close; i >= 0 && i > close - 4000; i--) {
      const token = this.tokens[i];
      if (token?.kind !== 'op') continue;
      if (angle ? token.text === '>' : token.text === ')' || token.text === ']' || token.text === '}') depth++;
      else if (angle ? token.text === '<' : token.text === '(' || token.text === '[' || token.text === '{') {
        if (--depth === 0) return i;
      } else if (angle && !['.', ',', '[', ']', ';'].includes(token.text)) return -1;
    }
    return -1;
  }

  /** What the operand that ends right before `end` denotes. */
  before(end: number, locals: readonly Local[]): Meaning {
    const start = this.startOfOperand(end);
    if (start >= end) return NOTHING;
    const clipped = new Inference(this.db, this.tokens.slice(0, end), this.namespace, this.typeParams);
    return clipped.operand(start, locals).meaning;
  }

  /** Whether the types can be the same, ignoring what is not known. */
  static compatible(a: Ty, b: Ty): boolean {
    return unify(a, b, new Set(), new Map());
  }
}

const KEYWORDS_BEFORE_OPERAND = new Set([
  'return', 'if', 'while', 'for', 'in', 'match', 'is', 'let', 'mut', 'move', 'view', 'else', 'fail', 'break', 'try', 'assert', 'defer', 'errdefer', 'catch', 'provide', 'needs', 'fails',
]);
