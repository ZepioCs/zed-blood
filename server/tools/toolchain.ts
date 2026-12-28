import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** `$BLOOD`, the default install, or `blood` from `PATH`. */
export function findBlood(): string {
  const installed = process.platform === 'win32'
    ? join(process.env['LOCALAPPDATA'] ?? '', 'Programs', 'Blood', 'bin', 'blood.exe')
    : join(homedir(), '.blood', 'bin', 'blood');
  return process.env['BLOOD'] ?? (existsSync(installed) ? installed : 'blood');
}
