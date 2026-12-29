// `node src/cli/bridge.ts [--node <url>] [--worker <key id> ...] [--dir .nectary] [--key <dir>/queen.key] [--allow-path <dir> ...]`
// Starts a bridge for one queen as an MCP server on stdin and stdout: the real clock and random
// source, an HTTP link to the node, and a journal in --dir so a restarted bridge still checks the
// results of the jobs it started. Ends when stdin ends. Leaves the node and workers in --dir, where
// `src/cli/jobs.ts` (the same bridge as plain commands) finds them, and reads them from there when not
// given. An edit to "workers" in --dir/bridge.json is taken up with no restart: a worker taken out has its
// results refused and gets no new job. Flags write that file again at each start, so to keep a worker
// out take it out of the flags too, or start without them. `get_file` writes with `save_to` under the
// directory the bridge was started in and under each --allow-path, nowhere else.

import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { serveMcp } from '../bridge/index.ts';
import { flags, isMain, onSignal, orFail, type Options } from './common.ts';
import { nowAt, takeUpQueen } from './old-names.ts';
import { openBridge } from './queen-bridge.ts';
import { CONFIG, DEFAULT_DIR } from './queen-dir.ts';
import type { Service } from './queen.ts';

export const OPTIONS = {
  node: { type: 'string', value: '<url>', help: 'the node to work through; if not given, the one saved in --dir' },
  dir: { type: 'string', default: DEFAULT_DIR, value: '<dir>', help: `where the queen, who sends work, keeps her key, journal, node and workers (default ${DEFAULT_DIR})` },
  key: { type: 'string', value: '<file>', help: 'the key of the queen, made if missing (default <dir>/queen.key)' },
  worker: { type: 'string', multiple: true, default: [], value: '<key id>', help: 'a worker, the machine that runs jobs, that is to work for this queen, repeatable; if none, those saved in --dir' },
  'allow-path': { type: 'string', multiple: true, default: [], value: '<dir>', help: 'one more directory get_file may save under, repeatable' },
} as const satisfies Options;

/** `service`: the one of this machine, which has the bridge of a queen that is set up; with a node, a key or a worker given as a flag it is in this process. */
export async function main(argv: string[], service?: Service): Promise<void> {
  const given = flags(argv, OPTIONS, 'node src/cli/bridge.ts');
  const values = { ...given, dir: nowAt(given.dir), key: given.key === undefined ? undefined : nowAt(given.key) };
  takeUpQueen(values.dir);
  const flagged = values.node !== undefined || values.key !== undefined || values.worker.length > 0;
  const through = flagged || !existsSync(join(values.dir, CONFIG)) ? null : await service?.open(resolve(values.dir));
  const { bridge, queen, own } = through ?? openBridge(values, true);
  // stdout carries MCP messages only; anything for a person goes to stderr.
  process.stderr.write(`nectary bridge for queen ${queen}\n`);
  onSignal(() => undefined);
  await serveMcp(bridge, { cwd: process.cwd(), own, savePaths: values['allow-path'].map((path) => resolve(path)) }, process.stdin, process.stdout);
  process.exit(0);
}

if (isMain(import.meta.url)) await orFail(() => main(process.argv.slice(2)));
