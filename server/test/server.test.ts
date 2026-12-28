import { afterAll, beforeAll, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { findBlood } from '../tools/toolchain.ts';
import { Client } from './client.ts';

const DOCUMENT = 'namespace demo\n\npub fn sizes(names: Vec<str>, p: Point) {\n    names.\n    p.\n}\n';
let folder = '';
let server = '';
let uri = '';

beforeAll(() => {
  folder = mkdtempSync(join(tmpdir(), 'blood-server-'));
  server = join(folder, 'server.cjs');
  mkdirSync(join(folder, 'project'));
  copyFileSync(join(import.meta.dir, '..', 'dist', 'server.cjs'), server);
  writeFileSync(join(folder, 'project', 'point.blood'), 'namespace demo\n\npub struct Point {\n    x: u32,\n}\n');
  uri = pathToFileURL(join(folder, 'project', 'main.blood')).href;
});

afterAll(() => rmSync(folder, { recursive: true, force: true }));

async function open(blood: string): Promise<Client> {
  const client = new Client(server, ['--blood', blood]);
  await client.request('initialize', {
    workspaceFolders: [{ uri: pathToFileURL(join(folder, 'project')).href, name: 'project' }],
    capabilities: { window: { workDoneProgress: true } },
  });
  client.notify('initialized', {});
  client.notify('textDocument/didOpen', { textDocument: { uri, languageId: 'blood', version: 1, text: DOCUMENT } });
  return client;
}

test('without Blood, the names of the project are still offered', async () => {
  const client = await open(join(folder, 'no-such-blood'));
  await client.message((message) => message['method'] === 'window/logMessage');
  expect(await client.labels(uri, 4, 6)).toContain('x');
  expect(await client.close()).toBe(0);
});

const blood = findBlood();
const installed = spawnSync(blood, ['--version']).status === 0;

test.skipIf(!installed)('with Blood, std is read once and then kept', async () => {
  const first = await open(blood);
  await first.message((message) => message['method'] === '$/progress' && JSON.stringify(message).includes('"end"'));
  expect(await first.labels(uri, 3, 10)).toContain('push');
  expect(await first.close()).toBe(0);
  expect(readdirSync(folder).filter((name) => name.startsWith('std-'))).toHaveLength(1);

  const second = await open(blood);
  const deadline = Date.now() + 5000;
  let found: string[] = [];
  while (!found.includes('push') && Date.now() < deadline) found = await second.labels(uri, 3, 10);
  expect(found).toContain('push');
  expect(await second.close()).toBe(0);
}, 60_000);
