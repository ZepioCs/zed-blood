/**
 * Measures completion against real code: at each `.name` in the given folders, is
 * `name` offered when the cursor sits right after the dot?
 * With `words`, the same for names that do not follow a dot.
 * Usage: bun run tools/recall.ts FOLDER [MAX_POSITIONS] [words]
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { complete } from '../src/complete.ts';
import type { StdIndex } from '../src/database.ts';
import { Database } from '../src/database.ts';
import { parseItems } from '../src/items.ts';
import { lex } from '../src/lexer.ts';

const folder = process.argv[2] ?? '.';
const limit = Number(process.argv[3] ?? 4000);
const words = process.argv[4] === 'words';
const index: StdIndex = await Bun.file(join(import.meta.dir, '..', 'dist', 'std.json')).json();
const db = new Database(index);
const files = readdirSync(folder, { recursive: true, encoding: 'utf8' }).filter((name) => name.endsWith('.blood') && !/(package|workspace)\.blood$/.test(name));
const sources = files.map((name) => ({ name, text: readFileSync(join(folder, name), 'utf8') }));
for (const { name, text } of sources) db.setFile(name, parseItems(text));

const positions = sources.flatMap(({ name, text }) => {
  const { tokens } = lex(text);
  return tokens.flatMap((token, i) => (token.kind === 'id' && (tokens[i - 1]?.text === '.' && tokens[i - 1]?.end === token.start) !== words ? [{ name, text, token }] : []));
});
const step = Math.max(1, positions.length / limit);
const misses = new Map<string, { count: number; at: string }>();
let tried = 0;
let hit = 0;
let sizes = 0;
let slowest = 0;
const begin = performance.now();
for (let at = 0; at < positions.length; at += step) {
  const position = positions[Math.floor(at)];
  if (!position) break;
  const { name, text, token } = position;
  tried++;
  const before = performance.now();
  // Cut the rest of the line, as it is when someone is typing.
  const lineEnd = text.indexOf('\n', token.start);
  const typed = text.slice(0, token.start) + text.slice(lineEnd < 0 ? text.length : lineEnd);
  const { items } = complete(db, typed, token.start, name);
  slowest = Math.max(slowest, performance.now() - before);
  sizes += items.length;
  if (items.some((item) => item.label === token.text)) {
    hit++;
    continue;
  }
  const line = text.slice(0, token.start).split('\n').length;
  const known = misses.get(token.text);
  misses.set(token.text, { count: (known?.count ?? 0) + 1, at: known?.at ?? `${name}:${line} ${text.slice(text.lastIndexOf('\n', token.start) + 1, token.end).trim().slice(-70)} [${items.length}]` });
}
console.log(`${hit}/${tried} offered (${((hit / tried) * 100).toFixed(1)}%), ${(sizes / tried).toFixed(0)} items on average, ${((performance.now() - begin) / tried).toFixed(1)} ms each, slowest ${slowest.toFixed(0)} ms`);
for (const [name, { count, at }] of [...misses].sort((a, b) => b[1].count - a[1].count).slice(0, 25)) console.log(`${count}x ${name}  ${at}`);
