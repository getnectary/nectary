// The folder of a queen: its key, its journal, and in one file the node it works through and the workers it accepts.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { NectaryError } from '../protocol/index.ts';

export const DEFAULT_DIR = '.nectary';
/** The node and workers the bridge was last started with, so the plain commands need no flags. */
export const CONFIG = 'bridge.json';

export function prepareDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // The directory holds the queen key: never let it reach the project's history.
  const ignore = join(dir, '.gitignore');
  if (!existsSync(ignore)) writeFileSync(ignore, '*\n');
}

export function saveConfig(dir: string, node: string, workers: string[]): void {
  const path = join(dir, CONFIG);
  // Whole or not at all: a command may read it while the bridge starts.
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify({ node, workers }, null, 2) + '\n', { mode: 0o600 });
  renameSync(temp, path);
}

export function readConfig(dir: string): { node: string; workers: string[] } | null {
  const path = join(dir, CONFIG);
  if (!existsSync(path)) return null;
  try {
    return parseConfig(readFileSync(path, 'utf8'));
  } catch {
    throw new NectaryError('bad_request', `${path}: not {"node", "workers"}; delete it and give --node and --worker`);
  }
}

export function parseConfig(text: string): { node: string; workers: string[] } {
  const raw = JSON.parse(text) as { node?: unknown; workers?: unknown } | null;
  if (typeof raw?.node !== 'string' || !Array.isArray(raw.workers)) throw new Error('not {"node", "workers"}');
  return { node: raw.node, workers: raw.workers.map(String) };
}
