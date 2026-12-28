import type { Item, ItemKind } from './items.ts';
import { parseItems } from './items.ts';
import type { Ty } from './types.ts';
import { UNKNOWN, isBuiltin, mapNames, named, substitute, unify } from './types.ts';

export interface StdIndex {
  readonly version: string;
  readonly prelude: string[];
  /** Full name, kind, declaration, documentation. */
  readonly entries: [string, ItemKind, string, string][];
}

/** A definition whose types are resolved to full names. */
export interface Symbol {
  readonly name: string;
  readonly short: string;
  readonly item: Item;
  readonly std: boolean;
  readonly file: string;
}

function parentOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot < 0 ? '' : name.slice(0, dot);
}

function shortOf(name: string): string {
  return name.slice(name.lastIndexOf('.') + 1);
}

class Table {
  readonly symbols = new Map<string, Symbol>();
  readonly children = new Map<string, Set<string>>();

  add(name: string, symbol: Symbol | undefined): void {
    if (symbol) this.symbols.set(name, symbol);
    let child = name;
    while (child) {
      const parent = parentOf(child);
      const siblings = this.children.get(parent);
      if (siblings?.has(child)) return;
      if (siblings) siblings.add(child);
      else this.children.set(parent, new Set([child]));
      child = parent;
    }
  }
}

/** Slice functions the compiler also accepts on a `Vec`, found by asking `blood check` (0.0.25). */
const VEC_BORROWS = new Set([
  'all', 'any', 'cmp', 'copy_within', 'eq', 'find_index', 'for_each', 'hash', 'is_empty', 'len',
  'sort', 'sort_by', 'sort_by_key', 'sort_unstable', 'sort_unstable_by', 'swap',
].map((name) => `std.slice.${name}`));
const VEC_U64_BORROWS = new Set(['std.slice.sort_u64']);
const VEC_U8_BORROWS = new Set(['cmp', 'eq', 'find', 'to_str', 'to_str_ascii'].map((name) => `std.bytes.${name}`));
const BYTES_BORROWS = new Set([
  'std.slice.copy_within', 'std.slice.is_empty', 'std.slice.len',
  'std.bytes.cmp', 'std.bytes.eq', 'std.bytes.to_str', 'std.bytes.to_str_ascii',
]);


export class Database {
  private std = new Table();
  private workspace = new Table();
  private readonly files = new Map<string, readonly Item[]>();
  private stale = false;
  private readonly prelude = new Map<string, string>();

  constructor(index?: StdIndex) {
    if (index) this.setStd(index);
  }

  setStd(index: StdIndex): void {
    this.std = new Table();
    this.prelude.clear();
    for (const [name, kind, declaration, doc] of index.entries) {
      this.std.add(name, lazySymbol(name, kind, declaration, doc));
    }
    for (const name of index.prelude) this.prelude.set(shortOf(name), name);
  }

  setFile(file: string, items: readonly Item[]): void {
    this.files.set(file, items);
    this.stale = true;
  }

  removeFile(file: string): void {
    this.stale = this.files.delete(file) || this.stale;
  }

  private current(): Table {
    if (this.stale) {
      this.stale = false;
      this.workspace = new Table();
      for (const [file, items] of this.files) {
        for (const item of items) {
          const name = item.namespace ? `${item.namespace}.${item.path}` : item.path;
          this.workspace.add(name, { name, short: shortOf(name), item, std: false, file });
        }
      }
    }
    return this.workspace;
  }

  get(name: string): Symbol | undefined {
    return this.current().symbols.get(name) ?? this.std.symbols.get(name);
  }

  exists(name: string): boolean {
    return this.get(name) !== undefined || this.current().children.has(name) || this.std.children.has(name);
  }

  /** Full names directly below a namespace or type; `''` lists the roots. */
  children(name: string): string[] {
    return [...new Set([...(this.current().children.get(name) ?? []), ...(this.std.children.get(name) ?? [])])];
  }

  preludeNames(): readonly string[] {
    return [...this.prelude.values()];
  }

  /** Every workspace symbol. */
  workspaceSymbols(): Iterable<Symbol> {
    return this.current().symbols.values();
  }

  /** Full name of `path` as seen from `namespace`: its own and enclosing namespaces, then the prelude. */
  resolve(path: string, namespace: string): string | undefined {
    // First, because std has namespaces named after them: `std.u8` is not a type.
    if (isBuiltin(path)) return path;
    for (let scope = namespace; scope; scope = parentOf(scope)) {
      const candidate = `${scope}.${path}`;
      if (this.exists(candidate)) return candidate;
    }
    const dot = path.indexOf('.');
    const head = dot < 0 ? path : path.slice(0, dot);
    const known = this.prelude.get(head);
    if (known) {
      const full = dot < 0 ? known : known + path.slice(dot);
      if (this.exists(full)) return full;
    }
    if (this.exists(path)) return path;
    if (dot > 0 && isBuiltin(head)) return head === 'str' ? `std.text${path.slice(dot)}` : `std.${path}`;
    return undefined;
  }

  /** Rewrites the names in a type to full names, leaving type parameters alone. */
  resolveType(ty: Ty, namespace: string, typeParams: readonly string[] = []): Ty {
    return mapNames(ty, (name, args) => {
      if (typeParams.includes(name)) return named(name);
      if (name === 'Self') return named(name);
      return named(this.resolve(name, namespace) ?? name, args);
    });
  }

  /** Follows `type X = Y` to a type with members. */
  underlying(ty: Ty): Ty {
    let current = ty;
    for (let i = 0; i < 8 && current.kind === 'named'; i++) {
      const symbol = this.get(current.name);
      if (symbol?.item.kind !== 'type') return current;
      current = this.resolveType(symbol.item.result, parentOf(symbol.name), symbol.item.typeParams);
    }
    return current;
  }

  scopeOf(symbol: Symbol): string {
    return symbol.std ? parentOf(symbol.name) : symbol.item.namespace;
  }

  /** The type parameters visible in a symbol, including those of the type it belongs to. */
  typeParamsOf(symbol: Symbol): readonly string[] {
    const owner = this.get(parentOf(symbol.name));
    return owner ? [...symbol.item.typeParams, ...owner.item.typeParams] : symbol.item.typeParams;
  }

  paramType(symbol: Symbol, at: number): Ty {
    const param = symbol.item.params[at];
    return param ? this.resolveType(param.ty, this.scopeOf(symbol), this.typeParamsOf(symbol)) : UNKNOWN;
  }

  resultType(symbol: Symbol): Ty {
    return this.resolveType(symbol.item.result, this.scopeOf(symbol), this.typeParamsOf(symbol));
  }

  /** The namespaces whose functions can be called with a dot on a value of this type. */
  private methodOwners(ty: Ty): { owner: string; only?: ReadonlySet<string> }[] {
    if (ty.kind === 'slice' || ty.kind === 'array') {
      // An array gets the `std.slice` functions but not the `std.bytes` ones.
      const bytes = ty.kind === 'slice' && ty.element.kind === 'named' && ty.element.name === 'u8';
      return bytes ? [{ owner: 'std.slice' }, { owner: 'std.bytes' }] : [{ owner: 'std.slice' }];
    }
    if (ty.kind !== 'named') return [];
    if (ty.name === 'str') return [{ owner: 'std.text' }];
    if (isBuiltin(ty.name)) return [{ owner: `std.${ty.name}` }];
    if (ty.name === 'std.Vec') {
      const element = ty.args[0];
      const bytes = element?.kind === 'named' && element.name === 'u8';
      const numbers = element?.kind === 'named' && element.name === 'u64';
      if (numbers) return [{ owner: ty.name }, { owner: 'std.slice', only: VEC_BORROWS }, { owner: 'std.slice', only: VEC_U64_BORROWS }];
      const slices = [{ owner: ty.name }, { owner: 'std.slice', only: VEC_BORROWS }];
      return bytes ? [...slices, { owner: 'std.bytes', only: VEC_U8_BORROWS }] : slices;
    }
    if (ty.name === 'std.bytes.Bytes') {
      return [{ owner: ty.name }, { owner: 'std.slice', only: BYTES_BORROWS }, { owner: 'std.bytes', only: BYTES_BORROWS }];
    }
    return [{ owner: ty.name }];
  }

  /** Functions callable as `value.name(..)`. */
  methods(ty: Ty): Symbol[] {
    const found = new Map<string, Symbol>();
    for (const { owner, only } of this.methodOwners(ty)) {
      for (const child of this.children(owner)) {
        const symbol = this.get(child);
        if (symbol?.item.kind !== 'fn' || found.has(symbol.short) || (only && !only.has(child))) continue;
        if (this.accepts(symbol, ty, only !== undefined)) found.set(symbol.short, symbol);
      }
    }
    return [...found.values()];
  }

  method(ty: Ty, name: string): Symbol | undefined {
    for (const { owner, only } of this.methodOwners(ty)) {
      const symbol = this.get(`${owner}.${name}`);
      if (symbol?.item.kind === 'fn' && (!only || only.has(symbol.name)) && this.accepts(symbol, ty, only !== undefined)) return symbol;
    }
    return undefined;
  }

  private accepts(symbol: Symbol, receiver: Ty, borrowed: boolean): boolean {
    const declared = this.paramType(symbol, 0);
    if (declared.kind === 'unknown') return false;
    // A bare `T` first parameter makes a constructor such as `Shared.new(value)`, not a method.
    if (declared.kind === 'named' && this.typeParamsOf(symbol).includes(declared.name)) return false;
    return borrowed || unify(declared, receiver, new Set(this.typeParamsOf(symbol)), new Map());
  }

  /** The fields of a struct, with its type arguments filled in. */
  fields(ty: Ty): { name: string; ty: Ty; detail: string; doc: string; optional: boolean }[] {
    if (ty.kind !== 'named') return [];
    const symbol = this.get(ty.name);
    if (symbol?.item.kind !== 'struct') return [];
    const { bindings, scope, params } = this.instantiate(symbol, ty.args);
    return symbol.item.members.map((member) => ({
      name: member.name,
      detail: member.detail,
      doc: member.doc,
      optional: member.optional,
      ty: substitute(this.resolveType(member.payload[0]?.ty ?? UNKNOWN, scope, params), bindings),
    }));
  }

  /** The variants of an enum, with its type arguments filled in. */
  variants(ty: Ty): { name: string; payload: { name: string; ty: Ty }[]; detail: string; doc: string }[] {
    if (ty.kind !== 'named') return [];
    const symbol = this.get(ty.name);
    if (symbol?.item.kind !== 'enum') return [];
    const { bindings, scope, params } = this.instantiate(symbol, ty.args);
    return symbol.item.members.map((member) => ({
      name: member.name,
      detail: member.detail,
      doc: member.doc,
      payload: member.payload.map((part) => ({ name: part.name, ty: substitute(this.resolveType(part.ty, scope, params), bindings) })),
    }));
  }

  private instantiate(symbol: Symbol, args: readonly Ty[]): { bindings: Map<string, Ty>; scope: string; params: readonly string[] } {
    const params = symbol.item.typeParams;
    // A type's own fields may name types nested in it.
    const scope = symbol.std ? symbol.name : symbol.item.namespace;
    return { bindings: new Map(params.map((param, i) => [param, args[i] ?? UNKNOWN])), scope, params };
  }

  /** The type a call returns, given its receiver and arguments. */
  callResult(symbol: Symbol, args: readonly Ty[], explicit: readonly Ty[]): Ty {
    const params = this.typeParamsOf(symbol);
    const bindings = new Map<string, Ty>();
    symbol.item.typeParams.forEach((param, i) => {
      const given = explicit[i];
      if (given) bindings.set(param, given);
    });
    const names = new Set(params);
    args.forEach((arg, i) => unify(this.paramType(symbol, i), arg, names, bindings));
    for (const param of params) if (!bindings.has(param)) bindings.set(param, UNKNOWN);
    return substitute(this.resultType(symbol), bindings);
  }
}


/** Parses a std declaration only when something looks at it: the library has thousands. */
function lazySymbol(name: string, kind: ItemKind, declaration: string, doc: string): Symbol {
  let parsed: Item | undefined;
  return {
    name,
    short: shortOf(name),
    std: true,
    file: '',
    get item(): Item {
      if (!parsed) {
        const [first] = parseItems(declaration);
        parsed = {
          kind, doc,
          path: name, namespace: '', visibility: 'pub', signature: first?.signature ?? declaration,
          typeParams: first?.typeParams ?? [], params: first?.params ?? [], result: first?.result ?? UNKNOWN,
          fails: first?.fails ?? [], members: first?.members ?? [],
        };
      }
      return parsed;
    },
  };
}

export { parentOf, shortOf };
