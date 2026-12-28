import type { Database, Symbol } from './database.ts';
import { parentOf, shortOf } from './database.ts';
import type { Local, Meaning } from './infer.ts';
import { Inference, typeOf } from './infer.ts';
import type { Param } from './items.ts';
import { isOp, isWord, parseParams, parseItemTokens, skipGroup, startsItem } from './items.ts';
import type { Token } from './lexer.ts';
import { lex } from './lexer.ts';
import type { Ty } from './types.ts';
import { BUILTIN_TYPES, UNKNOWN, named, parseType, substitute, unify } from './types.ts';

/** LSP CompletionItemKind values. */
export const Kind = {
  Method: 2, Function: 3, Field: 5, Variable: 6, Class: 7, Interface: 8, Module: 9, Property: 10, Enum: 13, Keyword: 14, Snippet: 15,
  EnumMember: 20, Constant: 21, Struct: 22,
} as const;

export interface Suggestion {
  readonly label: string;
  readonly kind: number;
  /** Shown after the name: a signature, a type or a namespace. */
  readonly detail?: string;
  /** Snippet syntax; the label when absent. */
  readonly insert?: string;
  readonly doc?: string;
  /** Full name of the definition, to look its documentation up later. */
  readonly symbol?: string;
  /** Lower sorts first. */
  readonly rank: number;
}

export interface Completion {
  readonly items: Suggestion[];
  /** Start of the word being replaced. */
  readonly from: number;
  readonly incomplete: boolean;
}

const TOP_LEVEL: readonly [string, string][] = [
  ['fn', 'fn ${1:name}(${2}) {\n    $0\n}'],
  ['pub fn', 'pub fn ${1:name}(${2}) {\n    $0\n}'],
  ['main', 'pub fn main() needs { std.sys.Stdio } fails { std.sys.IoError } {\n    $0\n}'],
  ['struct', 'struct ${1:Name} {\n    $0\n}'],
  ['enum', 'enum ${1:Name} {\n    $0\n}'],
  ['trait', 'trait ${1:Name} {\n    $0\n}'],
  ['service', 'service ${1:Name} {\n    $0\n}'],
  ['layer', 'layer ${1:Name}: ${2:Service} {\n    $0\n}'],
  ['impl', 'impl ${1:Trait} for ${2:Type} {\n    $0\n}'],
  ['const', 'const ${1:NAME}: ${2:u64} = $0'],
  ['type', 'type ${1:Name} = $0'],
  ['test', 'test "${1:name}" {\n    $0\n}'],
  ['namespace', 'namespace $0'],
];
const STATEMENTS: readonly [string, string][] = [
  ['let', 'let ${1:name} = $0'],
  ['for', 'for ${1:item} in ${2:items} {\n    $0\n}'],
  ['while', 'while ${1:condition} {\n    $0\n}'],
  ['return', 'return $0'],
  ['defer', 'defer $0'],
  ['errdefer', 'errdefer $0'],
  ['assert', 'assert $0'],
  ['provide', 'provide { ${1:Layer} } {\n    $0\n}'],
];
const EXPRESSIONS: readonly [string, string][] = [
  ['if', 'if ${1:condition} {\n    $0\n}'],
  ['match', 'match ${1:value} {\n    $0\n}'],
  ['loop', 'loop (${1}) {\n    $0\n}'],
  ['try', 'try $0'],
  ['fail', 'fail $0'],
];
const PLAIN_WORDS = ['true', 'false', 'move', 'mut', 'else', 'catch', 'break', 'continue', 'is', 'in'];
const ATTRIBUTES = ['derive', 'inline', 'cold', 'overflow', 'budget', 'repr', 'target', 'align', 'export', 'intrinsic'];
const DERIVES = ['Copy', 'Eq', 'Ord', 'Hash', 'Show', 'Default', 'Clone', 'std.Json'];
const MANIFEST: Readonly<Record<string, readonly [string, string][]>> = {
  Package: [
    ['name', 'name: "$0"'], ['version', 'version: "${1:0.1.0}"'], ['entry', 'entry: "$0"'], ['deps', 'deps: [\n    $0\n]'],
    ['test_deps', 'test_deps: [$0]'], ['caps', 'caps: [$0]'], ['test_caps', 'test_caps: [$0]'], ['grants', 'grants: [$0]'],
    ['src', 'src: $0'], ['trust', 'trust: $0'], ['batches', 'batches: [$0]'], ['toolchain', 'toolchain: $0'], ['windows', 'windows: Windows { $0 }'],
  ],
  Dep: [['name', 'name: "$0"'], ['source', 'source: $0'], ['caps', 'caps: [$0]']],
  Grant: [['via', 'via: [$0]'], ['caps', 'caps: [$0]']],
  Workspace: [['members', 'members: [$0]'], ['grants', 'grants: [$0]'], ['toolchain', 'toolchain: $0'], ['default', 'default: $0']],
};
const CAPABILITIES = ['Fs', 'Net', 'Process', 'Env', 'Stdio', 'Tty', 'Clock', 'Random', 'Db', 'Scheduler'];
const PATTERN_LINKS = new Set(['.', '|', '(', ')', ',', '_', '{', '}']);

/** Short form of a type for display: `std.sys.IoError` reads as `IoError`. */
export function format(ty: Ty): string {
  switch (ty.kind) {
    case 'named': {
      const parts = ty.name.split('.');
      const at = parts.findIndex((part) => /^[A-Z]/.test(part));
      const name = at < 0 ? ty.name : parts.slice(at).join('.');
      return ty.args.length ? `${name}<${ty.args.map(format).join(', ')}>` : name;
    }
    case 'slice': return `[${format(ty.element)}]`;
    case 'array': return `[${format(ty.element)}; N]`;
    case 'tuple': return `(${ty.elements.map(format).join(', ')})`;
    case 'fn': return `|${ty.params.map(format).join(', ')}| -> ${format(ty.result)}`;
    case 'unknown': return '_';
  }
}

function escapeSnippet(text: string): string {
  return text.replace(/[\\$}]/g, '\\$&');
}

interface FunctionContext {
  readonly typeParams: readonly string[];
  readonly params: readonly Local[];
  readonly result: Ty;
  readonly fails: readonly Ty[];
}

class Completer {
  private readonly items = new Map<string, Suggestion>();
  private readonly tokens: readonly Token[];
  private readonly namespace: string;
  private readonly fn: FunctionContext | undefined;
  private readonly infer: Inference;
  private readonly locals: readonly Local[];
  private readonly subject: Ty | undefined;
  private readonly bodyStart: number;

  constructor(
    private readonly db: Database,
    tokens: readonly Token[],
    private readonly word: string,
    private readonly callFollows: boolean,
    /** The word being typed is the first on its line. */
    private readonly wordStartsLine: boolean,
  ) {
    let namespace = '';
    let itemStart = 0;
    tokens.forEach((token, i) => {
      if (startsItem(token) && token.kind !== 'doc') itemStart = i;
      if (isWord(token, 'namespace') && token.newline) {
        const path = parseType(tokens, i + 1).ty;
        if (path.kind === 'named') namespace = path.name;
      }
    });
    this.namespace = namespace;
    this.tokens = tokens.slice(itemStart).filter((token) => token.kind !== 'doc');

    let at = -1;
    this.tokens.forEach((token, i) => {
      if (isWord(token, 'fn') && this.tokens[i + 1]?.kind === 'id') at = i;
    });
    let body = -1;
    let context: FunctionContext | undefined;
    if (at >= 0) {
      const text = this.tokens.slice(at);
      const [item] = parseItemTokens('', text);
      let open = at + 1;
      while (open < this.tokens.length && !isOp(this.tokens[open], '(')) open++;
      const { params, next } = parseParams(this.tokens, open);
      const typeParams = item?.typeParams ?? [];
      const own = (ty: Ty): Ty => db.resolveType(ty, namespace, typeParams);
      body = this.bodyOf(next);
      context = {
        typeParams,
        params: params.map((param) => ({ name: param.name, ty: own(param.ty), param })),
        result: own(item?.result ?? UNKNOWN),
        fails: (item?.fails ?? []).map(own),
      };
    } else if (tokens.length && !['struct', 'enum', 'type', 'trait', 'service', 'impl', 'namespace'].some((word) => this.tokens.slice(0, 4).some((token) => isWord(token, word)))) {
      body = this.tokens.findIndex((token) => isOp(token, '{'));
    }
    this.fn = context;
    this.bodyStart = body;
    this.infer = new Inference(db, this.tokens, namespace, context?.typeParams ?? []);
    const scanned = body >= 0 ? this.infer.locals(body, context?.params ?? [], wordStartsLine) : { locals: context?.params ?? [], subject: undefined };
    this.locals = scanned.locals;
    this.subject = scanned.subject;
  }

  /** Index of the `{` that opens a function body, or -1 while still in the signature. */
  private bodyOf(from: number): number {
    for (let i = from; i < this.tokens.length; i++) {
      const token = this.tokens[i];
      if (isOp(token, '{')) {
        const before = this.tokens[i - 1];
        if (!['needs', 'fails', 'from', 'ensures'].some((word) => isWord(before, word))) return i;
        while (i < this.tokens.length && !isOp(this.tokens[i], '}')) i++;
      }
    }
    return -1;
  }

  private add(item: Suggestion): void {
    const known = this.items.get(item.label);
    if (!known || known.rank > item.rank) this.items.set(item.label, item);
  }

  private visible(symbol: Symbol): boolean {
    return symbol.std || symbol.item.visibility !== 'priv' || symbol.item.namespace === this.namespace;
  }

  /** Argument placeholders, spelling out `mut` and `move` where the call must repeat them. */
  private callSnippet(name: string, params: readonly Param[]): string {
    if (this.callFollows) return escapeSnippet(name);
    const required = params.filter((param) => !param.optional);
    if (params.length && !required.length) return `${escapeSnippet(name)}($0)`;
    const args = required.map((param, i) => `${param.mode ? `${param.mode} ` : ''}\${${i + 1}:${param.name}}`);
    return `${escapeSnippet(name)}(${args.join(', ')})`;
  }

  private fnSuggestion(symbol: Symbol, rank: number, receiver?: Ty): Suggestion {
    const params = symbol.item.params;
    const typeParams = new Set(this.db.typeParamsOf(symbol));
    const bindings = new Map<string, Ty>();
    if (receiver) unify(this.db.paramType(symbol, 0), receiver, typeParams, bindings);
    for (const [name, ty] of bindings) if (ty.kind === 'unknown') bindings.delete(name);
    const show = (ty: Ty): string => format(substitute(ty, bindings));
    const shown = params.map((param, i) => `${param.mode ? `${param.mode} ` : ''}${param.name}: ${show(this.db.paramType(symbol, i))}`).slice(receiver ? 1 : 0);
    const result = this.db.resultType(symbol);
    const unit = result.kind === 'tuple' && result.elements.length === 0;
    const fails = symbol.item.fails.map((ty) => show(this.db.resolveType(ty, this.db.scopeOf(symbol), [...typeParams])));
    return {
      label: symbol.short,
      kind: receiver ? Kind.Method : Kind.Function,
      detail: `(${shown.join(', ')})${unit ? '' : ` -> ${show(result)}`}${fails.length ? ` fails { ${fails.join(', ')} }` : ''}`,
      insert: this.callSnippet(symbol.short, receiver ? params.slice(1) : params),
      symbol: symbol.name,
      rank,
    };
  }

  private symbolSuggestion(symbol: Symbol, rank: number): Suggestion {
    const base = { label: symbol.short, symbol: symbol.name, rank };
    switch (symbol.item.kind) {
      case 'fn': return this.fnSuggestion(symbol, rank);
      case 'const': return { ...base, kind: Kind.Constant, detail: format(this.db.resultType(symbol)) };
      case 'enum': return { ...base, kind: Kind.Enum };
      case 'trait': return { ...base, kind: Kind.Interface };
      case 'service': case 'layer': case 'bundle': return { ...base, kind: Kind.Class, detail: symbol.item.kind };
      case 'struct': case 'type': return { ...base, kind: Kind.Struct };
    }
  }

  /** Everything directly below a namespace or type. */
  private addChildren(name: string, rank: number, accept: (symbol: Symbol) => boolean = () => true): void {
    for (const child of this.db.children(name)) {
      const symbol = this.db.get(child);
      if (!symbol) this.add({ label: shortOf(child), kind: Kind.Module, rank: rank + 1 });
      else if (this.visible(symbol) && accept(symbol)) this.add(this.symbolSuggestion(symbol, rank));
    }
  }

  private addVariants(ty: Ty, rank: number, prefix: '' | '.', pattern: boolean): boolean {
    const variants = this.db.variants(this.db.underlying(ty));
    for (const variant of variants) {
      let insert = variant.name;
      const names = variant.payload.map((part, i) => (/^\d+$/.test(part.name) ? `value${i || ''}` : part.name));
      const tuple = variant.payload.length === 1 || variant.payload.every((part) => /^\d+$/.test(part.name));
      if (this.callFollows || !names.length) insert = variant.name;
      else if (tuple) insert = `${variant.name}(${names.map((name, i) => `\${${i + 1}:${name}}`).join(', ')})`;
      else if (pattern) insert = `${variant.name} { ${names.join(', ')} }`;
      else insert = `${variant.name} { ${names.map((name, i) => `${name}: \${${i + 1}}`).join(', ')} }`;
      const detail = variant.payload.length ? variant.detail : '';
      this.add({ label: prefix + variant.name, kind: Kind.EnumMember, detail, insert: prefix + insert, doc: variant.doc, rank });
    }
    return variants.length > 0;
  }

  private addMembers(target: Meaning): void {
    if (target.kind === 'path') {
      const symbol = this.db.get(target.name);
      if (symbol?.item.kind === 'enum') this.addVariants(named(target.name, target.args), 0, '', this.inPattern());
      this.addChildren(target.name, 1);
      return;
    }
    const ty = this.db.underlying(target.ty);
    if (ty.kind === 'unknown') {
      this.addGuesses();
      return;
    }
    if (ty.kind === 'tuple') ty.elements.forEach((element, i) => this.add({ label: String(i), kind: Kind.Field, detail: format(element), rank: 0 }));
    // What a std type is made of is rarely what someone is looking for.
    const fieldRank = ty.kind === 'named' && this.db.get(ty.name)?.std ? 2 : 0;
    for (const field of this.db.fields(ty)) this.add({ label: field.name, kind: Kind.Field, detail: format(field.ty), doc: field.doc, rank: fieldRank });
    for (const method of this.db.methods(ty)) if (this.visible(method)) this.add(this.fnSuggestion(method, 1, ty));
    // Locks and services are shared or passed on, never cloned.
    const cloneable = ty.kind !== 'named' || !(ty.name.startsWith('std.sync.') || this.db.get(ty.name)?.item.kind === 'service');
    if (cloneable && !this.items.has('clone')) this.add({ label: 'clone', kind: Kind.Method, detail: `() -> ${format(ty)}`, insert: this.callFollows ? 'clone' : 'clone()', rank: 2 });
  }

  /** The receiver's type is not known: offer the project's fields and methods, then the common ones. */
  private addGuesses(): void {
    for (const symbol of this.db.workspaceSymbols()) {
      if (!this.visible(symbol)) continue;
      if (symbol.item.kind === 'struct') {
        for (const field of symbol.item.members) this.add({ label: field.name, kind: Kind.Field, detail: field.detail, doc: field.doc, rank: 3 });
      }
      const owner = parentOf(symbol.name);
      if (symbol.item.kind === 'fn' && symbol.item.params.length && this.db.get(owner)) {
        const receiver = named(owner);
        if (this.db.method(receiver, symbol.short)) this.add(this.fnSuggestion(symbol, 3, receiver));
      }
    }
    for (const ty of [named('std.Vec', [UNKNOWN]), named('str'), named('std.Option', [UNKNOWN]), named('std.Map', [UNKNOWN, UNKNOWN])]) {
      for (const method of this.db.methods(ty)) this.add(this.fnSuggestion(method, 4, ty));
    }
    if (!this.items.has('clone')) this.add({ label: 'clone', kind: Kind.Method, insert: this.callFollows ? 'clone' : 'clone()', rank: 4 });
  }

  private addTypes(): void {
    for (const name of BUILTIN_TYPES) this.add({ label: name, kind: Kind.Keyword, rank: 2 });
    for (const param of this.fn?.typeParams ?? []) this.add({ label: param, kind: Kind.Struct, rank: 0 });
    const isType = (symbol: Symbol): boolean => symbol.item.kind !== 'fn' && symbol.item.kind !== 'const';
    for (let scope = this.namespace; scope; scope = parentOf(scope)) this.addChildren(scope, 0, isType);
    this.addPrelude(1);
    this.addRoots();
    this.addQualified(true);
  }

  private addPrelude(rank: number): void {
    for (const name of this.db.preludeNames()) {
      const symbol = this.db.get(name);
      if (symbol) this.add(this.symbolSuggestion(symbol, rank));
    }
  }

  private addRoots(): void {
    for (const root of this.db.children('')) if (!this.db.get(root)) this.add({ label: root, kind: Kind.Module, rank: 2 });
  }

  /** Definitions of other namespaces that match the word, inserted with their full name. */
  private addQualified(typesOnly: boolean): void {
    if (this.word.length < 3) return;
    const word = this.word.toLowerCase();
    const visit = (parent: string, depth: number): void => {
      for (const child of this.db.children(parent)) {
        const symbol = this.db.get(child);
        if (!symbol) {
          if (depth < 4) visit(child, depth + 1);
          continue;
        }
        if (!symbol.short.toLowerCase().startsWith(word) || this.items.has(symbol.short) || !this.visible(symbol)) continue;
        if (typesOnly && (symbol.item.kind === 'fn' || symbol.item.kind === 'const')) continue;
        const base = this.symbolSuggestion(symbol, symbol.std ? 6 : 5);
        this.add({ ...base, insert: `${parentOf(child)}.${base.insert ?? base.label}` });
      }
    };
    visit('', 0);
  }

  private addSnippets(snippets: readonly [string, string][], rank: number): void {
    for (const [label, insert] of snippets) this.add({ label, kind: Kind.Keyword, insert, rank });
  }

  private addExpressions(statement: boolean): void {
    // Later locals shadow earlier ones and are the likelier choice.
    [...this.locals].reverse().forEach((local) => {
      if (!this.items.has(local.name)) this.add({ label: local.name, kind: Kind.Variable, detail: local.ty.kind === 'unknown' ? '' : format(local.ty), rank: 0 });
    });
    for (let scope = this.namespace; scope; scope = parentOf(scope)) this.addChildren(scope, 1);
    this.addPrelude(3);
    this.addRoots();
    if (statement) this.addSnippets(STATEMENTS, 2);
    this.addSnippets(EXPRESSIONS, statement ? 2 : 4);
    for (const word of PLAIN_WORDS) this.add({ label: word, kind: Kind.Keyword, rank: 4 });
    this.addQualified(false);
  }

  /** The unclosed bracket around the end of the tokens, and how many commas follow it. */
  private enclosing(): { open: number; index: number } | undefined {
    let depth = 0;
    let index = 0;
    for (let i = this.tokens.length - 1; i >= 0; i--) {
      const token = this.tokens[i];
      if (token?.kind !== 'op') continue;
      if (token.text === ')' || token.text === ']' || token.text === '}') depth++;
      else if (token.text === '(' || token.text === '[' || token.text === '{') {
        if (depth-- === 0) return { open: i, index };
      } else if (depth === 0 && token.text === ',') index++;
    }
    return undefined;
  }

  private callee(open: number): { symbol: Symbol; offset: number } | undefined {
    let end = open;
    if (isOp(this.tokens[end - 1], '>')) {
      while (end > 0 && !isOp(this.tokens[end], '<')) end--;
    }
    const name = this.tokens[end - 1];
    if (name?.kind !== 'id') return undefined;
    if (isOp(this.tokens[end - 2], '.')) {
      const target = this.infer.before(end - 2, this.locals);
      if (target.kind === 'path') {
        const symbol = this.db.get(`${target.name}.${name.text}`);
        return symbol && { symbol, offset: 0 };
      }
      const symbol = this.db.method(this.db.underlying(target.ty), name.text);
      return symbol && { symbol, offset: 1 };
    }
    const full = this.db.resolve(name.text, this.namespace);
    const symbol = full ? this.db.get(full) : undefined;
    return symbol && { symbol, offset: 0 };
  }

  /** The struct whose literal the enclosing `{` opens. */
  private literalAt(open: number): Ty | undefined {
    if (!isOp(this.tokens[open], '{')) return undefined;
    if (isOp(this.tokens[open - 1], '.')) return undefined;
    const before = this.infer.before(open, this.locals);
    if (before.kind !== 'path' || this.tokens[open - 1]?.kind === 'op' && !isOp(this.tokens[open - 1], '>')) return undefined;
    // `if x is Foo {` and `for x in Foo {` open a body instead.
    const start = this.tokens[this.infer.startOfOperand(open) - 1];
    if (['if', 'while', 'in', 'match', 'is', 'provide', 'needs', 'fails', '->'].includes(start?.text ?? '')) return undefined;
    const ty = named(before.name, before.args);
    return this.db.fields(ty).length ? ty : undefined;
  }

  /** The type wanted at the end of the first `end` tokens. */
  private expected(end: number): readonly Ty[] {
    const previous = this.tokens[end - 1];
    const from = (index: number): readonly Ty[] => [typeOf(this.infer.before(index, this.locals))];
    if (!previous) return [];
    if (isWord(previous, 'fail')) return this.fn?.fails ?? [];
    if (isWord(previous, 'return')) return this.fn ? [this.fn.result] : [];
    if (isWord(previous, 'is') || isOp(previous, '==') || isOp(previous, '!=')) return from(end - 1);
    if (isOp(previous, '??')) return from(end - 1).map((ty) => (ty.kind === 'named' && ty.name === 'std.Option' ? ty.args[0] ?? UNKNOWN : ty));
    if (isOp(previous, '|')) {
      for (let i = end - 1; i > 0 && i > end - 40; i--) {
        const token = this.tokens[i];
        if (isWord(token, 'is')) return from(i);
        if (token?.kind !== 'id' && !PATTERN_LINKS.has(token?.text ?? '')) break;
      }
      return this.subject ? [this.subject] : [];
    }
    if (isOp(previous, '=')) {
      let i = end - 2;
      while (i > 0 && !this.tokens[i]?.newline) i--;
      if (!isWord(this.tokens[i], 'let')) return from(end - 1);
      const colon = this.tokens.findIndex((token, at) => at > i && at < end && isOp(token, ':'));
      return colon < 0 ? [] : [this.db.resolveType(parseType(this.tokens, colon + 1).ty, this.namespace, this.fn?.typeParams)];
    }
    const around = this.enclosing();
    if (around && isOp(this.tokens[around.open], '(') && (isOp(previous, '(') || isOp(previous, ',') || isWord(previous, 'move') || isWord(previous, 'mut'))) {
      const callee = this.callee(around.open);
      return callee ? [this.db.paramType(callee.symbol, around.index + callee.offset)] : [];
    }
    if (around && isOp(previous, ':')) {
      const literal = this.literalAt(around.open);
      const name = this.tokens[end - 2]?.text;
      const field = literal && this.db.fields(literal).find((candidate) => candidate.name === name);
      if (field) return [field.ty];
    }
    if (this.subject && !isOp(previous, '=>')) return [this.subject];
    return this.fn ? [this.fn.result] : [];
  }

  private inPattern(): boolean {
    for (let i = this.tokens.length - 1; i >= 0; i--) {
      if (isWord(this.tokens[i], 'is') || isWord(this.tokens[i], 'let')) return true;
      if (this.tokens[i]?.newline) break;
    }
    return this.subject !== undefined;
  }

  private isTypePosition(): boolean {
    const previous = this.tokens.at(-1);
    const end = this.tokens.length;
    if (isOp(previous, '->')) return true;
    const inSignature = this.fn !== undefined && this.bodyStart < 0;
    const declares = this.tokens.slice(0, 5).some((token) => ['struct', 'enum', 'type', 'trait', 'service', 'impl', 'layer'].includes(token.text));
    if (inSignature && !isOp(previous, '=')) {
      if (isOp(previous, '(')) return false;
      return !isOp(previous, ',') || !isOp(this.tokens[this.enclosing()?.open ?? -1], '(');
    }
    if (declares && this.bodyStart < 0) return isOp(previous, ':') || isOp(previous, '<') || isOp(previous, '=') || isOp(previous, '(') || isOp(previous, '[') || isWord(previous, 'for') || isWord(previous, 'impl');
    if (isOp(previous, ':')) {
      const around = this.enclosing();
      return !(around && this.literalAt(around.open));
    }
    if (isOp(previous, '<') || isOp(previous, ',')) {
      // `Vec<`, `Map<str, `: the angle bracket follows a type without a space.
      let i = end - 1;
      while (i > 0 && (this.tokens[i]?.kind === 'id' || ['.', ',', '[', ']'].includes(this.tokens[i]?.text ?? ''))) i--;
      const angle = this.tokens[i];
      const owner = this.tokens[i - 1];
      return isOp(angle, '<') && owner?.kind === 'id' && owner.end === angle?.start;
    }
    // `let x: [` and `let x: (`.
    return isOp(previous, '[') && isOp(this.tokens[end - 2], ':');
  }

  run(): void {
    const previous = this.tokens.at(-1);
    const end = this.tokens.length;

    if (isOp(previous, '@')) {
      for (const name of ATTRIBUTES) this.add({ label: name, kind: Kind.Keyword, insert: name === 'derive' && !this.callFollows ? 'derive($0)' : name, rank: 0 });
      return;
    }
    const around = this.enclosing();
    if (around && isWord(this.tokens[around.open - 1], 'derive') && isOp(this.tokens[around.open - 2], '@')) {
      for (const name of DERIVES) this.add({ label: name, kind: Kind.Interface, rank: 0 });
      return;
    }
    if (isOp(previous, '.')) {
      const start = this.infer.startOfOperand(end - 1);
      const armStart = previous?.newline && this.subject !== undefined && !this.continuesChain(end - 1);
      if (start < end - 1 && !armStart) {
        this.addMembers(this.infer.before(end - 1, this.locals));
        return;
      }
      const pattern = this.inPattern();
      const known = this.expected(end - 1).map((ty) => this.addVariants(ty, 0, '', pattern));
      if (!known.some(Boolean)) {
        for (const symbol of this.db.workspaceSymbols()) if (symbol.item.kind === 'enum' && this.visible(symbol)) this.addVariants(named(symbol.name), 1, '', pattern);
        for (const name of ['std.Option', 'std.Result']) this.addVariants(named(name), 1, '', pattern);
      }
      return;
    }
    if (isWord(previous, 'namespace')) {
      this.addRoots();
      return;
    }
    // A name is being invented here; suggestions would only get in the way.
    if (previous && ['let', 'struct', 'enum', 'trait', 'service', 'layer', 'const', 'type', 'for'].some((word) => isWord(previous, word)) && !(isWord(previous, 'for') && this.bodyStart < 0)) return;
    if (isWord(previous, 'fn')) {
      this.addChildren(this.namespace, 0, (symbol) => ['struct', 'enum', 'type'].includes(symbol.item.kind));
      return;
    }
    if (!previous || (end === 1 && ['pub', 'priv'].includes(previous.text)) || (this.atTopLevel(around) && !this.inUnfinishedItem())) {
      this.addSnippets(TOP_LEVEL, 0);
      for (const word of ['pub', 'priv', 'extern', 'linear']) this.add({ label: word, kind: Kind.Keyword, rank: 1 });
      return;
    }
    if (this.isTypePosition()) {
      this.addTypes();
      return;
    }
    if (around && (isOp(previous, '{') || isOp(previous, ',') || (this.wordStartsLine && !isOp(previous, ':')))) {
      const literal = this.literalAt(around.open);
      if (literal) {
        const used = this.namesIn(around.open);
        for (const field of this.db.fields(literal)) {
          if (!used.has(field.name)) this.add({ label: field.name, kind: Kind.Field, detail: format(field.ty), insert: `${field.name}: $0`, doc: field.doc, rank: field.optional ? 1 : 0 });
        }
        return;
      }
    }
    if (this.fn && this.bodyStart < 0) {
      for (const word of ['mut', 'move', 'needs', 'fails']) this.add({ label: word, kind: Kind.Keyword, rank: 0 });
      return;
    }
    const onlyExpression = previous.kind === 'op' && !['{', '}', ')', ']', ';', '?', '=>'].includes(previous.text);
    if (this.subject && !isOp(previous, '=>') && !onlyExpression) this.addVariants(this.subject, 0, '.', true);
    else for (const ty of this.expected(end)) if (onlyExpression || isWord(previous, 'is') || isWord(previous, 'fail')) this.addVariants(ty, 0, '.', this.inPattern());
    this.addExpressions(!onlyExpression && previous.kind === 'op' || this.wordStartsLine);
  }

  /** The fields already given in an unfinished struct literal, one per line or separated by commas. */
  private namesIn(open: number): Set<string> {
    const names = new Set<string>();
    for (let i = open + 1; i < this.tokens.length; i++) {
      const token = this.tokens[i];
      if (isOp(token, '(') || isOp(token, '[') || isOp(token, '{')) i = Math.max(i, skipGroup(this.tokens, i) - 1);
      else if (token?.kind === 'id' && (i === open + 1 || token.newline || isOp(this.tokens[i - 1], ','))) names.add(token.text);
    }
    return names;
  }

  private atTopLevel(around: { open: number } | undefined): boolean {
    return !around && this.wordStartsLine;
  }

  private inUnfinishedItem(): boolean {
    const last = this.tokens.at(-1);
    return isOp(last, '=') || isOp(last, ',') || isOp(last, '->');
  }

  /** A `.name` that starts a line continues the expression above unless a match arm ended there. */
  private continuesChain(dot: number): boolean {
    const before = this.tokens[dot - 1];
    return !(isOp(before, '{') || isOp(before, ',') || isOp(before, '}'));
  }

  results(): Suggestion[] {
    return [...this.items.values()];
  }

  onlyLocals(): void {
    for (const local of this.locals) this.add({ label: local.name, kind: Kind.Variable, detail: local.ty.kind === 'unknown' ? '' : format(local.ty), rank: 0 });
  }
}

function manifest(tokens: readonly Token[]): Suggestion[] {
  if (isOp(tokens.at(-1), '.')) return CAPABILITIES.map((label) => ({ label, kind: Kind.EnumMember, rank: 0 }));
  let depth = 0;
  for (let i = tokens.length - 1; i >= 0; i--) {
    const token = tokens[i];
    if (isOp(token, '}')) depth++;
    else if (isOp(token, '{') && depth-- === 0) {
      const fields = MANIFEST[tokens[i - 1]?.text ?? ''] ?? [];
      return fields.map(([label, insert]) => ({ label, insert, kind: Kind.Field, rank: 0 }));
    }
  }
  return [
    { label: 'Package', insert: 'Package {\n    name: "${1:app}"\n    $0\n}', kind: Kind.Struct, rank: 0 },
    { label: 'Workspace', insert: 'Workspace { members: [$0] }', kind: Kind.Struct, rank: 0 },
  ];
}

/** Suggestions for the cursor at `offset`. */
export function complete(db: Database, text: string, offset: number, file: string): Completion {
  const none: Completion = { items: [], from: offset, incomplete: false };
  let { tokens, inComment } = lex(text.slice(0, offset));
  if (inComment) return none;

  let localsOnly = false;
  const last = tokens.at(-1);
  if (last && (last.kind === 'str' || last.kind === 'chr') && !last.closed) {
    if (last.kind === 'chr' || last.text.startsWith('r')) return none;
    const hole = last.text.lastIndexOf('${');
    const inside = hole >= 0 && !last.text.slice(hole).includes('}');
    if (inside) {
      const shift = last.start + hole + 2;
      const inner = lex(last.text.slice(hole + 2)).tokens.map((token) => ({ ...token, start: token.start + shift, end: token.end + shift, column0: false, newline: false }));
      // An opening parenthesis makes the hole an expression of its own.
      tokens = [...tokens.slice(0, -1), { ...last, kind: 'op', text: '(', closed: true }, ...inner];
    } else {
      const name = /\$([\p{L}_][\p{L}\p{N}_]*)?$/u.exec(last.text);
      if (!name || last.text.endsWith('$$')) return none;
      localsOnly = true;
      const start = offset - (name[1]?.length ?? 0);
      tokens = [...tokens.slice(0, -1), { ...last, kind: 'id', text: name[1] ?? '', start, end: offset }];
      if (!name[1]) tokens.pop();
    }
  }

  let word = '';
  let from = offset;
  let wordStartsLine = /(^|\n)[ \t]*$/.test(text.slice(Math.max(0, offset - 400), offset));
  const current = tokens.at(-1);
  if (current?.kind === 'num' && current.end === offset) return none;
  if (current?.kind === 'id' && current.end === offset) {
    word = current.text;
    from = current.start;
    wordStartsLine = current.newline;
    tokens = tokens.slice(0, -1);
  }
  if (/(^|[\\/])(package|workspace)\.blood$/.test(file)) return { items: manifest(tokens), from, incomplete: false };

  const callFollows = /^[\p{L}\p{N}_]*\(/u.test(text.slice(offset, offset + 80));
  // A word at column zero starts a new item, whatever is unbalanced above it.
  if (wordStartsLine && (from === 0 || text[from - 1] === '\n') && !localsOnly) {
    if (!isOp(tokens.at(-1), '.')) tokens = [];
  }
  const completer = new Completer(db, tokens, word, callFollows, wordStartsLine);
  if (localsOnly) completer.onlyLocals();
  else completer.run();
  return { items: completer.results(), from, incomplete: word.length < 3 };
}
