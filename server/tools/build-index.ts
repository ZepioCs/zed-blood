/** Writes `dist/std.json` from the installed Blood, for the tests and the tools in this folder. */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { buildStdIndex } from '../src/std.ts';
import { findBlood } from './toolchain.ts';

const index = await buildStdIndex(findBlood());
const text = JSON.stringify(index);
const dist = join(import.meta.dir, '..', 'dist');
await mkdir(dist, { recursive: true });
await writeFile(join(dist, 'std.json'), text);
console.log(`${index.version}: ${index.entries.length} public names, ${index.prelude.length} prelude, ${(text.length / 1024).toFixed(0)} KB`);
