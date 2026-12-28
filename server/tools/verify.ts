/**
 * Run after a Blood update. Checks everything here that depends on the toolchain:
 * the grammar parses the standard library's declarations and fits the queries in
 * `languages/`, the methods offered for common types exist according to `blood check`, and none that exist are left out.
 * Usage: bun run verify [GRAMMAR_FOLDER]
 */
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Kind, complete } from '../src/complete.ts';
import { Database } from '../src/database.ts';
import { bloodVersion, indexSources, readStdSources } from '../src/std.ts';
import { findBlood } from './toolchain.ts';

const RECEIVERS = [
  'str', 'Vec<u8>', 'Vec<u64>', 'Vec<str>', '[u8]', '[i32]', '[u8; 4]', 'std.bytes.Bytes', 'Option<str>', 'Result<u8, NotFound>',
  'Map<str, u32>', 'Set<u32>', 'u8', 'u32', 'u64', 'i64', 'f64', 'bool', 'Box<u32>', 'Ordering', 'Mutex<u32>', 'Shared<u32>', 'Atomic<u32>',
];
/** Where the methods of slices, vectors and byte buffers live. */
const SHARED_OWNERS = ['std.slice', 'std.bytes'];
/** Found by name, but refused for another reason: `Bytes` has no `Hash`. */
const KNOWN = new Set(['std.bytes.Bytes.hash']);
const CONTROL = 'zz_no_such_method';

const blood = findBlood();
const [version, sources] = await Promise.all([bloodVersion(blood), readStdSources(blood)]);
const index = indexSources(version, sources);
const db = new Database(index);
console.log(`${version}: ${index.entries.length} public std names`);

/** `[i32].sort_u64` resolves by name and then fails on the element type, so it is rightly left out. */
function fitsElement(ty: string, name: string): boolean {
  const element = /^(?:Vec<|\[)(\w+)/.exec(ty)?.[1] ?? 'u8';
  return SHARED_OWNERS.some((owner) => {
    const wanted = /\(\s*(?:mut |move )?\w+: (?:\[|(?:std\.)?Vec<)(\w+)[\]>]/.exec(db.get(`${owner}.${name}`)?.item.signature ?? '')?.[1];
    return wanted !== undefined && (!/^([ui]\d+|f\d+|bool|str|char)$/.test(wanted) || wanted === element);
  });
}

async function grammar(): Promise<string[]> {
  const root = join(import.meta.dir, '..', '..');
  const folder = resolve(process.argv[2] ?? join(root, 'grammars', 'blood'));
  const cli = join(import.meta.dir, '..', 'node_modules', 'tree-sitter-cli', process.platform === 'win32' ? 'tree-sitter.exe' : 'tree-sitter');
  if (!existsSync(cli)) return [`grammar: not checked, ${cli} is missing (run \`bun install\`)`];
  if (!existsSync(join(folder, 'src', 'parser.c'))) return [`grammar: not checked, clone the grammar from extension.toml to ${folder}`];
  const corpus = await mkdtemp(join(tmpdir(), 'blood-corpus-'));
  try {
    const files = await Promise.all(sources.map(async (source, i) => {
      const file = join(corpus, `${i}.blood`);
      await writeFile(file, source);
      return file;
    }));
    const child = Bun.spawn([cli, 'parse', '--quiet', '--stat', ...files], { cwd: folder, stdout: 'pipe', stderr: 'pipe' });
    const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    const summary = /Total parses: (\d+); successful parses: (\d+)/.exec(out);
    if (!summary) return [`grammar: tree-sitter gave no summary: ${err.slice(0, 300)}`];
    console.log(`grammar: ${summary[2]} of ${summary[1]} std batches parse`);
    // Zed drops the whole language if one query names a node the grammar does not have.
    const queries = join(root, 'languages', 'blood');
    const broken: string[] = [];
    for (const name of (await readdir(queries)).filter((file) => file.endsWith('.scm'))) {
      const query = Bun.spawn([cli, 'query', '--quiet', join(queries, name), join(corpus, '0.blood')], { cwd: folder, stdout: 'ignore', stderr: 'pipe' });
      const [message, code] = await Promise.all([new Response(query.stderr).text(), query.exited]);
      if (code !== 0) broken.push(`grammar: ${name} does not fit: ${message.trim().split('\n').slice(-6).join(' ').slice(0, 300)}`);
    }
    return [...broken, ...[...out.matchAll(/^.*?(\d+)\.blood.*\((?:ERROR|MISSING)[^[]*\[(\d+), \d+\].*$/gm)].map((match) => {
      const lines = sources[Number(match[1])]?.split('\n') ?? [];
      return `grammar: cannot parse \`${lines[Number(match[2])]?.trim() ?? '?'}\``;
    })];
  } finally {
    await rm(corpus, { recursive: true, force: true });
  }
}

async function methods(): Promise<string[]> {
  const probes: { ty: string; name: string; offered: boolean }[] = [];
  for (const ty of RECEIVERS) {
    const text = `namespace probe\npub fn f(mut x: ${ty}) {\n    x.`;
    const offered = new Set(complete(db, text, text.length, 'probe.blood').items.filter((item) => item.kind === Kind.Method).map((item) => item.label));
    const shared = /^(\[|Vec|std\.bytes)/.test(ty) ? SHARED_OWNERS.flatMap((owner) => db.children(owner)).filter((name) => db.get(name)?.item.kind === 'fn').map((name) => name.slice(name.lastIndexOf('.') + 1)) : [];
    for (const name of new Set([...offered, ...shared, CONTROL])) probes.push({ ty, name, offered: offered.has(name) });
  }
  const home = await mkdtemp(join(tmpdir(), 'blood-probe-'));
  try {
    await mkdir(home, { recursive: true });
    await writeFile(join(home, 'package.blood'), 'Package {\n    name: "probe"\n}\n');
    // One function per line, so that a line number in the output names the probe.
    await writeFile(join(home, 'lib.blood'), `namespace probe\n${probes.map(({ ty, name }, i) => `pub fn f${i}(mut x: ${ty}) { let r = x.${name}() }`).join('\n')}\n`);
    const child = Bun.spawn([blood, 'check', '--all-errors'], { cwd: home, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
    const out = (await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])).join('\n');
    const rejected = new Set([...out.matchAll(/rejected dot_call: .*? at lib\.blood:(\d+):/g)].map((match) => Number(match[1]) - 2));
    // The invented method must be refused everywhere, or the check did not really run.
    const blind = probes.filter(({ name }, i) => name === CONTROL && !rejected.has(i));
    if (blind.length) return blind.map(({ ty }) => `methods: \`blood check\` did not judge ${ty}`);
    console.log(`methods: ${probes.filter(({ offered }) => offered).length} offered for ${RECEIVERS.length} types, checked by the compiler`);
    return probes.flatMap(({ ty, name, offered }, i) => {
      if (name === CONTROL || offered !== rejected.has(i)) return [];
      if (!offered && (KNOWN.has(`${ty}.${name}`) || !fitsElement(ty, name))) return [];
      return [offered ? `methods: ${ty}.${name} is offered but does not exist` : `methods: ${ty}.${name} exists but is not offered`];
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

const problems = (await Promise.all([grammar(), methods()])).flat();
for (const problem of problems) console.log(`  ${problem}`);
console.log(problems.length ? `${problems.length} to look at` : 'nothing to fix');
process.exitCode = problems.length ? 1 : 0;
