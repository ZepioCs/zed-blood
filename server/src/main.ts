import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Suggestion } from './complete.ts';
import { complete } from './complete.ts';
import type { StdIndex } from './database.ts';
import { Database } from './database.ts';
import { parseItems } from './items.ts';
import { bloodVersion, buildStdIndex } from './std.ts';

type Json = Readonly<Record<string, unknown>>;

const SKIPPED = new Set(['.git', '.blood', 'node_modules', 'target', 'build', 'out', 'dist']);
/** Raise when the shape of the kept index changes. */
const INDEX_FORMAT = 1;
const MAX_FILES = 5000;
const MAX_FILE_BYTES = 4 * 1024 * 1024;

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function object(value: unknown, key: string): Json {
  const inner = isObject(value) ? value[key] : undefined;
  return isObject(inner) ? inner : {};
}

function text(value: unknown, key: string): string {
  const inner = isObject(value) ? value[key] : undefined;
  return typeof inner === 'string' ? inner : '';
}

function list(value: unknown, key: string): readonly unknown[] {
  const inner = isObject(value) ? value[key] : undefined;
  return Array.isArray(inner) ? inner : [];
}

function count(value: unknown, key: string): number {
  const inner = isObject(value) ? value[key] : undefined;
  return typeof inner === 'number' ? inner : 0;
}

function isStdIndex(value: unknown): value is StdIndex {
  return isObject(value) && Array.isArray(value['entries']) && Array.isArray(value['prelude']);
}

/** The value after `--blood`, or whatever `PATH` has. */
function bloodCommand(): string {
  const at = process.argv.indexOf('--blood');
  return (at > 0 ? process.argv[at + 1] : undefined) ?? 'blood';
}

/** The index kept from an earlier run with the same toolchain, if it is readable. */
function readCache(path: string): StdIndex | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    return isStdIndex(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Keeps the index next to the server; without it the next start only takes longer. */
function writeCache(path: string, index: StdIndex): void {
  try {
    const partial = `${path}.${process.pid}.tmp`;
    writeFileSync(partial, JSON.stringify(index));
    renameSync(partial, path);
    for (const name of readdirSync(dirname(path))) {
      if (/^std-[0-9a-f]+\.json$/.test(name) && name !== basename(path)) rmSync(join(dirname(path), name), { force: true });
    }
  } catch (error) {
    process.stderr.write(`could not keep the std index: ${String(error)}\n`);
  }
}

/** One spelling per file, so an open document replaces what the scan of the disk found. */
function key(uri: string): string {
  try {
    const path = fileURLToPath(uri);
    return process.platform === 'win32' ? path.toLowerCase() : path;
  } catch {
    return uri;
  }
}

class Server {
  private readonly db = new Database();
  private readonly documents = new Map<string, { uri: string; text: string; stale: boolean }>();
  private snippets = false;
  private watches = false;
  private progress = false;
  private stopping = false;
  private roots: string[] = [];

  send(message: Json): void {
    const body = JSON.stringify({ jsonrpc: '2.0', ...message });
    process.stdout.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
  }

  handle(message: Json): void {
    const id = message['id'];
    const method = text(message, 'method');
    if (!method) return;
    const params = message['params'];
    if (id === undefined || id === null) {
      this.notify(method, params);
      return;
    }
    try {
      const result = this.request(method, params);
      if (result === undefined) this.send({ id, error: { code: -32601, message: `method not found: ${method}` } });
      else this.send({ id, result });
    } catch (error) {
      const reason = error instanceof Error ? error.stack ?? error.message : String(error);
      process.stderr.write(`${method} failed: ${reason}\n`);
      this.send({ id, error: { code: -32603, message: `${method} failed` } });
    }
  }

  /** `undefined` means the method is not supported. */
  private request(method: string, params: unknown): unknown {
    switch (method) {
      case 'initialize': return this.initialize(params);
      case 'shutdown':
        this.stopping = true;
        return null;
      case 'textDocument/completion': return this.completion(params);
      case 'completionItem/resolve': return this.resolve(params);
      default: return undefined;
    }
  }

  private notify(method: string, params: unknown): void {
    const uri = text(object(params, 'textDocument'), 'uri');
    switch (method) {
      case 'initialized':
        if (this.watches) {
          this.send({
            id: 'watch', method: 'client/registerCapability',
            params: { registrations: [{ id: 'blood-files', method: 'workspace/didChangeWatchedFiles', registerOptions: { watchers: [{ globPattern: '**/*.blood' }] } }] },
          });
        }
        for (const root of this.roots) this.scan(root);
        void this.loadStd();
        break;
      case 'textDocument/didOpen':
        this.documents.set(key(uri), { uri, text: text(object(params, 'textDocument'), 'text'), stale: true });
        break;
      case 'textDocument/didChange': {
        const change = list(params, 'contentChanges').at(-1);
        this.documents.set(key(uri), { uri, text: text(change, 'text'), stale: true });
        break;
      }
      case 'textDocument/didClose':
        this.documents.delete(key(uri));
        this.load(key(uri), fileURLToPath(uri));
        break;
      case 'workspace/didChangeWatchedFiles':
        for (const change of list(params, 'changes')) {
          const changed = text(change, 'uri');
          if (!changed.startsWith('file:') || this.documents.has(key(changed))) continue;
          this.load(key(changed), fileURLToPath(changed));
        }
        break;
      case 'exit':
        process.exit(this.stopping ? 0 : 1);
    }
  }

  private initialize(params: unknown): Json {
    const capabilities = object(params, 'capabilities');
    const item = object(object(object(capabilities, 'textDocument'), 'completion'), 'completionItem');
    this.snippets = item['snippetSupport'] === true;
    this.progress = object(capabilities, 'window')['workDoneProgress'] === true;
    this.watches = object(object(capabilities, 'workspace'), 'didChangeWatchedFiles')['dynamicRegistration'] === true;
    const folders = list(params, 'workspaceFolders').map((folder) => text(folder, 'uri'));
    const uris = folders.length ? folders : [text(params, 'rootUri')];
    this.roots = uris.filter((uri) => uri.startsWith('file:')).map((uri) => fileURLToPath(uri));
    return {
      capabilities: {
        textDocumentSync: { openClose: true, change: 1 },
        completionProvider: { triggerCharacters: ['.', '@', '$'], resolveProvider: true },
      },
      serverInfo: { name: 'blood-completions', version: '0.1.0' },
    };
  }

  /** Until this is done, only the project's own names are offered. */
  private async loadStd(): Promise<void> {
    const blood = bloodCommand();
    try {
      const version = await bloodVersion(blood);
      const hash = createHash('sha256').update(`${INDEX_FORMAT} ${version}`).digest('hex').slice(0, 16);
      const path = join(dirname(process.argv[1] ?? '.'), `std-${hash}.json`);
      const cached = readCache(path);
      if (cached) {
        this.db.setStd(cached);
        return;
      }
      this.report({ kind: 'begin', title: 'Reading the Blood standard library' });
      try {
        const index = await buildStdIndex(blood);
        this.db.setStd(index);
        writeCache(path, index);
      } finally {
        this.report({ kind: 'end' });
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      process.stderr.write(`no std suggestions: ${reason}\n`);
      this.send({ method: 'window/logMessage', params: { type: 2, message: `No standard library suggestions: ${reason}` } });
    }
  }

  private report(value: Json): void {
    if (!this.progress) return;
    if (value['kind'] === 'begin') this.send({ id: 'progress', method: 'window/workDoneProgress/create', params: { token: 'blood-std' } });
    this.send({ method: '$/progress', params: { token: 'blood-std', value } });
  }

  private scan(root: string): void {
    const pending = [root];
    let files = 0;
    for (let folder = pending.pop(); folder !== undefined; folder = pending.pop()) {
      let entries;
      try {
        entries = readdirSync(folder, { withFileTypes: true });
      } catch {
        continue; // Unreadable folders only cost their suggestions.
      }
      for (const entry of entries) {
        const path = join(folder, entry.name);
        if (entry.isDirectory()) {
          if (!SKIPPED.has(entry.name)) pending.push(path);
        } else if (entry.name.endsWith('.blood') && files < MAX_FILES) {
          files++;
          const id = key(pathToFileURL(path).href);
          if (!this.documents.has(id)) this.load(id, path);
        }
      }
    }
  }

  private load(id: string, path: string): void {
    if (/^(package|workspace)\.blood$/.test(basename(path))) return;
    try {
      if (statSync(path).size > MAX_FILE_BYTES) return;
      this.db.setFile(id, parseItems(readFileSync(path, 'utf8')));
    } catch {
      this.db.removeFile(id); // Deleted, or not readable any more.
    }
  }

  private completion(params: unknown): Json {
    const id = key(text(object(params, 'textDocument'), 'uri'));
    const document = this.documents.get(id);
    if (!document) return { isIncomplete: false, items: [] };
    for (const [file, open] of this.documents) {
      if (!open.stale) continue;
      open.stale = false;
      if (!/(package|workspace)\.blood$/.test(file)) this.db.setFile(file, parseItems(open.text));
    }
    const position = object(params, 'position');
    const line = count(position, 'line');
    const character = count(position, 'character');
    let start = 0;
    for (let i = 0; i < line; i++) {
      const next = document.text.indexOf('\n', start);
      if (next < 0) break;
      start = next + 1;
    }
    const offset = Math.min(start + character, document.text.length);
    const { items, from, incomplete } = complete(this.db, document.text, offset, id);
    const range = { start: { line, character: from - start }, end: { line, character } };
    return { isIncomplete: incomplete, items: items.map((item) => this.toLsp(item, range)) };
  }

  private toLsp(item: Suggestion, range: Json): Json {
    const insert = item.insert ?? item.label;
    const plain = insert.replace(/\$\{\d+(?::([^}]*))?\}|\$\d/g, '$1');
    return {
      label: item.label,
      kind: item.kind,
      sortText: `${item.rank}${item.label.toLowerCase()}`,
      filterText: item.label,
      insertTextFormat: this.snippets && item.insert ? 2 : 1,
      textEdit: { range, newText: this.snippets ? insert : plain },
      ...(item.detail ? { detail: item.detail } : {}),
      ...(item.doc ? { documentation: { kind: 'markdown', value: item.doc } } : {}),
      ...(item.symbol ? { data: item.symbol } : {}),
    };
  }

  private resolve(params: unknown): unknown {
    const symbol = this.db.get(text(params, 'data'));
    if (!isObject(params) || !symbol) return params;
    const doc = symbol.item.doc.replace(/\[\[([^\]]+)\]\]/g, '`$1`');
    return { ...params, documentation: { kind: 'markdown', value: `\`\`\`blood\n${symbol.item.signature}\n\`\`\`\n${doc}`.trim() } };
  }
}

const server = new Server();
let buffer: Buffer = Buffer.alloc(0);

process.stdin.on('data', (chunk: Buffer) => {
  buffer = Buffer.concat([buffer, chunk]);
  for (;;) {
    const split = buffer.indexOf('\r\n\r\n');
    if (split < 0) return;
    const length = Number(/content-length: *(\d+)/i.exec(buffer.toString('ascii', 0, split))?.[1] ?? Number.NaN);
    if (Number.isNaN(length)) {
      process.stderr.write('message without Content-Length\n');
      process.exit(1);
    }
    const end = split + 4 + length;
    if (buffer.length < end) return;
    const message: unknown = JSON.parse(buffer.toString('utf8', split + 4, end));
    buffer = buffer.subarray(end);
    if (isObject(message)) server.handle(message);
  }
});
process.stdin.on('end', () => process.exit(0));
