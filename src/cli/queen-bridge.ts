// The queen's side of the start commands: one directory with the key and the journal, and a
// bridge over them. The MCP server and the plain commands open it the same way, so a job started
// through one is followed through the other.

import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Bridge, DirJournal, HttpQueenLink } from '../bridge/index.ts';
import { WatchedFile } from '../worker/index.ts';
import { isKeyId, NectaryError, type KeyId } from '../protocol/index.ts';
import { systemClock, systemRandom } from '../runtime/index.ts';
import { loadIdentity } from './common.ts';
import { namesIn, takeJoined } from './joined.ts';
import { takeUpKey, takeUpQueen } from './old-names.ts';
import { CONFIG, parseConfig, prepareDir, readConfig, saveConfig } from './queen-dir.ts';

export interface QueenFlags {
  dir: string;
  node?: string | undefined;
  key?: string | undefined;
  worker: string[];
}

export interface OpenQueen {
  bridge: Bridge;
  queen: KeyId;
  node: string;
  /** What is never passed to a job: its folder and the file of its key. */
  own: string[];
}

const toStderr = (line: string): void => void process.stderr.write(`${line}\n`);

/**
 * `keep`: these flags become the queen's (a bridge that starts). The workers in the queen's file are
 * then read again as it changes; those given to one command for itself are not.
 */
export function openBridge(values: QueenFlags, keep = false, say = toStderr): OpenQueen {
  const refuse = (message: string): never => {
    throw new NectaryError('bad_request', message);
  };
  takeUpQueen(values.dir);
  if (values.key !== undefined) takeUpKey(values.key);
  const saved = readConfig(values.dir);
  const node = values.node ?? saved?.node;
  const workers = values.worker.length > 0 ? values.worker : (saved?.workers ?? []);
  if (node === undefined) return refuse('--node <url> is required, or a queen made with nectary join or nectary init');
  // One just made accepts nobody yet: its workers come into its file while the bridge runs.
  if (workers.length === 0 && saved === null) refuse('--worker <key id> is required: the workers of this queen');
  const bad = workers.find((key) => !isKeyId(key));
  if (bad !== undefined) refuse(`not a key id: ${bad}`);
  prepareDir(values.dir);
  const keyFile = values.key ?? join(values.dir, 'queen.key');
  const { key, secrets } = loadIdentity(keyFile, systemRandom);
  if (keep) saveConfig(values.dir, node, workers);
  const path = join(values.dir, CONFIG);
  const watched =
    keep || values.worker.length === 0
      ? new WatchedFile({
          name: path,
          what: 'accepted workers',
          read: () => readFileSync(path, 'utf8'),
          parse: (text) => {
            const { workers: listed } = parseConfig(text);
            const wrong = listed.find((worker) => !isKeyId(worker));
            if (wrong !== undefined) throw new Error(`not a key id: ${wrong}`);
            return listed;
          },
          say,
        })
      : null;
  const bridge = new Bridge({
    key,
    secrets,
    link: new HttpQueenLink({ url: node, key }),
    workers,
    ...(watched === null ? {} : { newWorkers: () => watched.poll(), meet: () => takeJoined(values.dir, node, key, systemClock.nowMs()) }),
    names: () => namesIn(values.dir),
    clock: systemClock,
    random: systemRandom,
    journal: new DirJournal(join(values.dir, 'journal'), { say }),
    onProblem: say,
  });
  return { bridge, queen: key.id, node, own: [resolve(values.dir), resolve(keyFile)] };
}
