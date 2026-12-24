// `node src/cli/bridge.ts [--node <url>] [--donor <key id> ...] [--dir .nectary] [--key <dir>/project.key] [--allow-path <dir> ...]`
// Starts a bridge for one project as an MCP server on stdin and stdout: the real clock and random
// source, an HTTP link to the node, and a journal in --dir so a restarted bridge still checks the
// results of the jobs it started. Ends when stdin ends. Leaves the node and donors in --dir, where
// `src/cli/jobs.ts` (the same bridge as plain commands) finds them, and reads them from there when not
// given. An edit to "donors" in --dir/bridge.json is taken up with no restart: a donor taken out has its
// results refused and gets no new job. Flags write that file again at each start, so to keep a donor
// out take it out of the flags too, or start without them. `get_file` writes with `save_to` under the
// directory the bridge was started in and under each --allow-path, nowhere else.

import { resolve } from 'node:path';
import { serveMcp } from '../bridge/index.ts';
import { flags, isMain, onSignal, type Options } from './common.ts';
import { openBridge } from './project.ts';
import { DEFAULT_DIR } from './project-dir.ts';

export const OPTIONS = {
  node: { type: 'string', value: '<url>', help: 'the node to work through; if not given, the one saved in --dir' },
  dir: { type: 'string', default: DEFAULT_DIR, value: '<dir>', help: `where the project keeps its key, journal, node and donors (default ${DEFAULT_DIR})` },
  key: { type: 'string', value: '<file>', help: 'the project key, made if missing (default <dir>/project.key)' },
  donor: { type: 'string', multiple: true, default: [], value: '<key id>', help: 'a donor this project accepts, repeatable; if none, those saved in --dir' },
  'allow-path': { type: 'string', multiple: true, default: [], value: '<dir>', help: 'one more directory get_file may save under, repeatable' },
} as const satisfies Options;

export async function main(argv: string[]): Promise<void> {
  const values = flags(argv, OPTIONS, 'node src/cli/bridge.ts');
  const { bridge, project, own } = openBridge(values, true);
  // stdout carries MCP messages only; anything for a person goes to stderr.
  process.stderr.write(`nectary bridge for project ${project}\n`);
  onSignal(() => undefined);
  await serveMcp(bridge, { cwd: process.cwd(), own, savePaths: values['allow-path'].map((path) => resolve(path)) }, process.stdin, process.stdout);
  process.exit(0);
}

if (isMain(import.meta.url)) await main(process.argv.slice(2));
