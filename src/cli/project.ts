// The project's side of the start commands: one directory with the key and the journal, and a
// bridge over them. The MCP server and the plain commands open it the same way, so a job started
// through one is followed through the other.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Bridge, DirJournal, HttpProjectLink } from '../bridge/index.ts';
import { WatchedFile } from '../donor/index.ts';
import { isKeyId, type KeyId } from '../protocol/index.ts';
import { systemClock, systemRandom } from '../runtime/index.ts';
import { fail, loadIdentity } from './common.ts';

export const DEFAULT_DIR = '.nectary';
/** The node and donors the bridge was last started with, so the plain commands need no flags. */
export const CONFIG = 'bridge.json';

export interface ProjectFlags {
  dir: string;
  node?: string | undefined;
  key?: string | undefined;
  donor: string[];
}

/**
 * `keep`: these flags become the project's (a bridge that starts). The donors in the project's file are
 * then read again as it changes; those given to one command for itself are not.
 */
export function openBridge(values: ProjectFlags, keep = false): { bridge: Bridge; project: KeyId; own: string[] } {
  const saved = readConfig(values.dir);
  const node = values.node ?? saved?.node;
  const donors = values.donor.length > 0 ? values.donor : (saved?.donors ?? []);
  if (node === undefined) fail('--node <url> is required, or a project made with nectary init');
  // One made by `nectary init` accepts nobody yet: its donors come into its file while the bridge runs.
  if (donors.length === 0 && saved === null) fail('--donor <key id> is required: the donors this project accepts');
  const bad = donors.find((key) => !isKeyId(key));
  if (bad !== undefined) fail(`not a key id: ${bad}`);
  prepareDir(values.dir);
  const keyFile = values.key ?? join(values.dir, 'project.key');
  const { key, secrets } = loadIdentity(keyFile, systemRandom);
  if (keep) saveConfig(values.dir, node, donors);
  const path = join(values.dir, CONFIG);
  const watched =
    keep || values.donor.length === 0
      ? new WatchedFile({
          name: path,
          what: 'accepted donors',
          read: () => readFileSync(path, 'utf8'),
          parse: (text) => {
            const { donors: listed } = parseConfig(text);
            const wrong = listed.find((donor) => !isKeyId(donor));
            if (wrong !== undefined) throw new Error(`not a key id: ${wrong}`);
            return listed;
          },
          say: (line) => void process.stderr.write(`${line}\n`),
        })
      : null;
  const bridge = new Bridge({
    key,
    secrets,
    link: new HttpProjectLink({ url: node, key }),
    donors,
    ...(watched === null ? {} : { newDonors: () => watched.poll() }),
    clock: systemClock,
    random: systemRandom,
    journal: new DirJournal(join(values.dir, 'journal'), { say: (text) => void process.stderr.write(`${text}\n`) }),
    onProblem: (text) => void process.stderr.write(`${text}\n`),
  });
  return { bridge, project: key.id, own: [resolve(values.dir), resolve(keyFile)] };
}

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
    fail(`${path}: not {"node", "donors"}; delete it and give --node and --donor`);
  }
}

function parseConfig(text: string): { node: string; donors: string[] } {
  const raw = JSON.parse(text) as { node?: unknown; donors?: unknown } | null;
  if (typeof raw?.node !== 'string' || !Array.isArray(raw.donors)) throw new Error('not {"node", "donors"}');
  return { node: raw.node, donors: raw.donors.map(String) };
}
