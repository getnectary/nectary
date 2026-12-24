// The project's side of the start commands: one directory with the key and the journal, and a
// bridge over them. The MCP server and the plain commands open it the same way, so a job started
// through one is followed through the other.

import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Bridge, DirJournal, HttpProjectLink } from '../bridge/index.ts';
import { WatchedFile } from '../donor/index.ts';
import { isKeyId, type KeyId } from '../protocol/index.ts';
import { systemClock, systemRandom } from '../runtime/index.ts';
import { fail, loadIdentity } from './common.ts';
import { namesIn, takeJoined } from './joined.ts';
import { CONFIG, parseConfig, prepareDir, readConfig, saveConfig } from './project-dir.ts';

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
  if (node === undefined) fail('--node <url> is required, or a project made with nectary join or nectary init');
  // One just made accepts nobody yet: its donors come into its file while the bridge runs.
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
    ...(watched === null ? {} : { newDonors: () => watched.poll(), meet: () => takeJoined(values.dir, node, key, systemClock.nowMs()) }),
    names: () => namesIn(values.dir),
    clock: systemClock,
    random: systemRandom,
    journal: new DirJournal(join(values.dir, 'journal'), { say: (text) => void process.stderr.write(`${text}\n`) }),
    onProblem: (text) => void process.stderr.write(`${text}\n`),
  });
  return { bridge, project: key.id, own: [resolve(values.dir), resolve(keyFile)] };
}
