import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import type { Suggestion } from '../src/complete.ts';
import { complete } from '../src/complete.ts';
import type { StdIndex } from '../src/database.ts';
import { Database } from '../src/database.ts';
import { parseItems } from '../src/items.ts';

const index: StdIndex = await Bun.file(join(import.meta.dir, '..', 'dist', 'std.json')).json();

/** Completes at `|` in `source`. */
function at(source: string): readonly Suggestion[] {
  const offset = source.indexOf('|');
  const text = source.slice(0, offset) + source.slice(offset + 1);
  const db = new Database(index);
  db.setFile('test.blood', parseItems(text));
  return complete(db, text, offset, 'test.blood').items;
}

function labels(source: string): string[] {
  return at(source).map((item) => item.label);
}

function body(code: string, params = ''): string {
  return `namespace demo\n\nstruct Point {\n    x: u32\n    name: str\n}\n\nenum Shape {\n    Dot\n    Circle { radius: u32 }\n}\n\npub fn helper(count: u32) -> Point {\n    return Point { x: count, name: "" }\n}\n\npub fn main(${params}) {\n    ${code}\n}\n`;
}

describe('a bare word', () => {
  test('at the top of a file offers declarations', () => {
    expect(labels('namespace demo\n\nf|')).toContain('fn');
    expect(labels('namespace demo\n\np|')).toContain('pub');
    expect(labels('namespace demo\n\n|')).toContain('struct');
  });

  test('in an empty file still offers something', () => {
    expect(labels('|').length).toBeGreaterThan(0);
  });

  test('in a function offers keywords, locals and functions', () => {
    const found = labels(body('let total = 1\n    |', 'width: u32'));
    for (const name of ['let', 'for', 'if', 'match', 'total', 'width', 'helper', 'Point', 'Vec', 'std']) expect(found).toContain(name);
  });

  test('a name is not offered inside its own initializer', () => {
    expect(labels(body('let total = |'))).not.toContain('total');
    expect(labels(body('let total = 1\n    let next = |'))).toContain('total');
  });

  test('a struct literal offers the fields still missing', () => {
    const found = labels(body('let p = Point {\n        x: 1\n        |\n    }'));
    expect(found).toContain('name');
    expect(found).not.toContain('x');
  });

  test('as a type offers types', () => {
    const found = labels('namespace demo\nstruct Point { x: u32 }\nfn f(a: |) {}');
    for (const name of ['u32', 'str', 'Vec', 'Option', 'Point']) expect(found).toContain(name);
  });
});

describe('after a dot', () => {
  test('a struct offers its fields', () => {
    expect(labels(body('let p = helper(1)\n    p.|'))).toEqual(expect.arrayContaining(['x', 'name']));
  });

  test('std types offer their methods', () => {
    expect(labels(body('v.|', 'mut v: Vec<u32>'))).toEqual(expect.arrayContaining(['push', 'len']));
    expect(labels(body('s.|', 's: str'))).toContain('len');
    expect(labels(body('(b - 0x30).|', 'b: u8'))).toContain('to_u32');
  });

  test('an array does not offer the byte slice functions', () => {
    expect(labels(body('a.|', 'a: [u8; 4]'))).not.toContain('find_byte');
    expect(labels(body('a.|', 'a: [u8]'))).toContain('find_byte');
  });

  test('a shift is not a comparison', () => {
    expect(labels(body('(n >> 6).|', 'n: u32'))).toContain('to_u8');
  });

  test('a namespace offers what is in it', () => {
    expect(labels(body('std.|'))).toEqual(expect.arrayContaining(['io', 'text']));
  });

  test('a match arm offers the variants', () => {
    expect(labels(body('match s {\n        .|\n    }', 's: Shape'))).toEqual(expect.arrayContaining(['Dot', 'Circle']));
  });
});

test('a byte order mark does not hide the namespace', () => {
  expect(labels('\uFEFFnamespace demo\nstruct Point { x: u32 }\nfn f(p: Point) {\n    p.|\n}')).toContain('x');
});

test('nothing is offered in comments and strings', () => {
  expect(labels(body('// f|'))).toEqual([]);
  expect(labels(body('let a = "f|"'))).toEqual([]);
});
