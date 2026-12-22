// The project's side of the start commands: one directory with the key and the journal, and a
// bridge over them. The MCP server and the plain commands open it the same way, so a job started
// through one is followed through the other.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Bridge, DirJournal, HttpProjectLink } from '../bridge/index.ts';
import { isKeyId, type KeyId } from '../protocol/index.ts';
import { systemClock, systemRandom } from '../runtime/index.ts';
import { fail, loadKey } from './common.ts';

export const DEFAULT_DIR = '.nectary';
/** The node and donors the bridge was last started with, so the plain commands need no flags. */
const CONFIG = 'bridge.json';

export interface ProjectFlags {
  dir: string;
  node?: string | undefined;
  key?: string | undefined;
  donor: string[];
}

export function openBridge(values: ProjectFlags): { bridge: Bridge; project: KeyId } {
  const saved = readConfig(values.dir);
  const node = values.node ?? saved?.node;
  const donors = values.donor.length > 0 ? values.donor : (saved?.donors ?? []);
  if (node === undefined) fail('--node <url> is required');
  if (donors.length === 0) fail('--donor <key id> is required: the donors this project accepts');
  const bad = donors.find((key) => !isKeyId(key));
  if (bad !== undefined) fail(`not a key id: ${bad}`);
  mkdirSync(values.dir, { recursive: true, mode: 0o700 });
  // The directory holds the project key: never let it reach the project's history.
  const ignore = join(values.dir, '.gitignore');
  if (!existsSync(ignore)) writeFileSync(ignore, '*\n');
  const key = loadKey(values.key ?? join(values.dir, 'project.key'), systemRandom);
  const bridge = new Bridge({
    key,
    link: new HttpProjectLink({ url: node, key }),
    donors,
    clock: systemClock,
    random: systemRandom,
    journal: new DirJournal(join(values.dir, 'journal')),
  });
  return { bridge, project: key.id };
}

export function saveConfig(dir: string, node: string, donors: string[]): void {
  const path = join(dir, CONFIG);
  // Whole or not at all: a command may read it while the bridge starts.
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify({ node, donors }, null, 2) + '\n', { mode: 0o600 });
  renameSync(temp, path);
}

function readConfig(dir: string): { node: string; donors: string[] } | null {
  const path = join(dir, CONFIG);
  if (!existsSync(path)) return null;
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as { node?: unknown; donors?: unknown };
    if (typeof raw.node === 'string' && Array.isArray(raw.donors)) return { node: raw.node, donors: raw.donors.map(String) };
  } catch {
    // Said below, like any other wrong content.
  }
  fail(`${path}: not {"node", "donors"}; delete it and give --node and --donor`);
}
