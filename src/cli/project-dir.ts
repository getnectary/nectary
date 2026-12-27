// The folder of a project: its key, its journal, and in one file the node it works through and the donors it accepts.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { NectaryError } from '../protocol/index.ts';

export const DEFAULT_DIR = '.nectary';
/** The node and donors the bridge was last started with, so the plain commands need no flags. */
export const CONFIG = 'bridge.json';

export function prepareDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // The directory holds the project key: never let it reach the project's history.
  const ignore = join(dir, '.gitignore');
  if (!existsSync(ignore)) writeFileSync(ignore, '*\n');
}

export function saveConfig(dir: string, node: string, donors: string[]): void {
  const path = join(dir, CONFIG);
  // Whole or not at all: a command may read it while the bridge starts.
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify({ node, donors }, null, 2) + '\n', { mode: 0o600 });
  renameSync(temp, path);
}

export function readConfig(dir: string): { node: string; donors: string[] } | null {
  const path = join(dir, CONFIG);
  if (!existsSync(path)) return null;
  try {
    return parseConfig(readFileSync(path, 'utf8'));
  } catch {
    throw new NectaryError('bad_request', `${path}: not {"node", "donors"}; delete it and give --node and --worker`);
  }
}

export function parseConfig(text: string): { node: string; donors: string[] } {
  const raw = JSON.parse(text) as { node?: unknown; donors?: unknown } | null;
  if (typeof raw?.node !== 'string' || !Array.isArray(raw.donors)) throw new Error('not {"node", "donors"}');
  return { node: raw.node, donors: raw.donors.map(String) };
}
