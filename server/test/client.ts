import type { ChildProcess } from 'node:child_process';
import { spawn } from 'node:child_process';

type Json = Readonly<Record<string, unknown>>;

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A minimal editor: talks to a server over stdio. */
export class Client {
  private readonly child: ChildProcess;
  private readonly waiting: { accepts: (message: Json) => boolean; resolve: (message: Json) => void }[] = [];
  private readonly received: Json[] = [];
  private buffer: Buffer = Buffer.alloc(0);
  private nextId = 1;

  constructor(server: string, args: readonly string[]) {
    this.child = spawn('node', [server, ...args], { stdio: ['pipe', 'pipe', 'ignore'] });
    this.child.stdout?.on('data', (chunk: Buffer) => this.read(chunk));
  }

  private read(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      const split = this.buffer.indexOf('\r\n\r\n');
      if (split < 0) return;
      const end = split + 4 + Number(/content-length: *(\d+)/i.exec(this.buffer.toString('latin1', 0, split))?.[1]);
      if (this.buffer.length < end) return;
      const message: unknown = JSON.parse(this.buffer.toString('utf8', split + 4, end));
      this.buffer = this.buffer.subarray(end);
      if (!isObject(message)) continue;
      const at = this.waiting.findIndex((entry) => entry.accepts(message));
      if (at < 0) this.received.push(message);
      else this.waiting.splice(at, 1)[0]?.resolve(message);
    }
  }

  private send(message: Json): void {
    const body = JSON.stringify({ jsonrpc: '2.0', ...message });
    this.child.stdin?.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
  }

  notify(method: string, params: Json): void {
    this.send({ method, params });
  }

  /** The first message that `accepts` returns true for, already received or still to come. */
  message(accepts: (message: Json) => boolean): Promise<Json> {
    const at = this.received.findIndex(accepts);
    const found = at < 0 ? undefined : this.received.splice(at, 1)[0];
    return found ? Promise.resolve(found) : new Promise((resolve) => this.waiting.push({ accepts, resolve }));
  }

  async request(method: string, params: Json): Promise<Json> {
    const id = this.nextId++;
    this.send({ id, method, params });
    return this.message((message) => message['id'] === id && !('method' in message));
  }

  async labels(uri: string, line: number, character: number): Promise<string[]> {
    const answer = await this.request('textDocument/completion', { textDocument: { uri }, position: { line, character } });
    const result = answer['result'];
    const items = isObject(result) && Array.isArray(result['items']) ? result['items'] : [];
    return items.flatMap((item: unknown) => (isObject(item) && typeof item['label'] === 'string' ? [item['label']] : []));
  }

  async close(): Promise<number | null> {
    const exited = new Promise<number | null>((resolve) => this.child.on('exit', resolve));
    await this.request('shutdown', {});
    this.notify('exit', {});
    return exited;
  }
}
