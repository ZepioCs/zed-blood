/** Reads the public definitions of the standard library from an installed Blood toolchain. */
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { StdIndex } from './database.ts';
import type { Item } from './items.ts';
import { parseItems } from './items.ts';

/** The runtime's own support code; programs never call it. */
const INTERNAL = /^(std\.rt|cli\.internal|bind\.derive)(\.|$)/;
const DOC_LIMIT = 700;
const WORKERS = 6;
const BATCH = 400;

export class StdIndexError extends Error {
  constructor(readonly code: 'toolchain-failed' | 'unexpected-output', message: string) {
    super(message);
    this.name = 'StdIndexError';
  }
}

export function runBlood(blood: string, args: readonly string[], cwd: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(blood, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => err.push(chunk));
    child.on('error', (error) => reject(new StdIndexError('toolchain-failed', `could not run ${blood}: ${error.message}`)));
    child.on('close', (code) => {
      const text = Buffer.concat(out).toString('utf8');
      if (code !== 0 && !text) reject(new StdIndexError('toolchain-failed', `blood ${args[0] ?? ''} failed (${code}): ${Buffer.concat(err).toString('utf8').slice(0, 400)}`));
      else resolve(text);
    });
  });
}

/** Identifies the toolchain build, so that an index is reused only for the Blood it came from. */
export async function bloodVersion(blood: string): Promise<string> {
  return (await runBlood(blood, ['--version'], tmpdir())).trim();
}

function shorten(doc: string): string {
  if (doc.length <= DOC_LIMIT) return doc;
  const cut = doc.lastIndexOf('\n\n', DOC_LIMIT);
  return `${doc.slice(0, cut > 80 ? cut : DOC_LIMIT).trimEnd()} …`;
}

/** The declaration without function bodies, which is all that completion needs. */
function declaration(item: Item): string {
  if (item.kind !== 'struct' && item.kind !== 'enum') return item.signature;
  const members = item.members.map((member) => {
    const doc = member.doc ? member.doc.split('\n').map((line) => `/// ${line}\n`).join('') : '';
    return member.kind === 'field'
      ? `${doc}${member.name}: ${member.detail}${member.optional ? ' = 0' : ''},`
      : `${doc}${member.name} ${member.detail},`;
  });
  return `${item.signature} {\n${members.join('\n')}\n}`;
}

/** The source of every std definition, in batches, as `blood show` prints it. */
export async function readStdSources(blood: string): Promise<string[]> {
  // `blood map` and `blood show` only answer inside a package.
  const home = await mkdtemp(join(tmpdir(), 'blood-index-'));
  try {
    await writeFile(join(home, 'package.blood'), 'Package {\n    name: "index"\n}\n');
    await writeFile(join(home, 'lib.blood'), 'namespace index\n');
    const listing = await runBlood(blood, ['map', 'std', '--names', '--all', '--limit', '1000000'], home);
    const names = [...new Set(listing.split('\n').map((line) => line.trim()).filter((line) => /^[\w#]+(\.[\w#]+)+$/.test(line)))]
      .filter((name) => !INTERNAL.test(name) && !/\.\w+_for_\w+$/.test(name));
    if (names.length < 1000) throw new StdIndexError('unexpected-output', `\`blood map\` listed only ${names.length} std names`);

    const batches: string[][] = [];
    for (let i = 0; i < names.length; i += BATCH) batches.push(names.slice(i, i + BATCH));
    const sources = batches.map(() => '');
    let cursor = 0;
    await Promise.all(Array.from({ length: WORKERS }, async () => {
      while (cursor < batches.length) {
        const at = cursor++;
        // Drop the line-number gutter.
        sources[at] = (await runBlood(blood, ['show', ...(batches[at] ?? [])], home)).replace(/\r\n/g, '\n').replace(/^ *\d+ \| ?/gm, '');
      }
    }));
    return sources;
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

export function indexSources(version: string, sources: readonly string[]): StdIndex {
  const entries: StdIndex['entries'] = [];
  const prelude: string[] = [];
  const seen = new Set<string>();
  for (const source of sources) {
    for (const chunk of source.split(/^(?=\/\/ [\w.#]+ {2}std\/)/m)) {
      const name = /^\/\/ ([\w.#]+) {2}std\//.exec(chunk)?.[1];
      if (!name) continue;
      const [main, ...nested] = parseItems(chunk);
      if (!main || main.visibility !== 'pub' || seen.has(name)) continue;
      seen.add(name);
      if (/^@prelude\b/m.test(chunk)) prelude.push(name);
      entries.push([name, main.kind, declaration(main), shorten(main.doc)]);
      for (const op of nested) {
        const short = op.path.slice(op.path.lastIndexOf('.') + 1);
        if (op.visibility === 'priv' || seen.has(`${name}.${short}`)) continue;
        seen.add(`${name}.${short}`);
        entries.push([`${name}.${short}`, op.kind, op.signature, shorten(op.doc)]);
      }
    }
  }
  if (!prelude.includes('std.Vec')) throw new StdIndexError('unexpected-output', '`blood show` printed no prelude markers');
  entries.sort((a, b) => (a[0] < b[0] ? -1 : 1));
  return { version, prelude: prelude.sort(), entries };
}

export async function buildStdIndex(blood: string): Promise<StdIndex> {
  const [version, sources] = await Promise.all([bloodVersion(blood), readStdSources(blood)]);
  return indexSources(version, sources);
}
