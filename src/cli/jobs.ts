// `node src/cli/jobs.ts <command> ...`: start, follow and collect jobs from a shell, over the same
// key and journal as the MCP bridge. `--help` lists the commands. The node and the workers are the
// ones the bridge was last started with, unless --node and --worker say others.

import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { text } from 'node:stream/consumers';
import { parseArgs } from 'node:util';
import { COMMANDS_HELP, runCommand } from '../bridge/index.ts';
import { Tickets } from '../node/index.ts';
import { NectaryError, toBase64Url } from '../protocol/index.ts';
import { systemClock, systemRandom } from '../runtime/index.ts';
import { bothWords, fail, isMain, oneWord, orFail } from './common.ts';
import { linesOf } from './lend-line.ts';
import { statusLine } from './line.ts';
import { depthOf, depthOn, faceOf, helpWords } from './look.ts';
import { nowAt, takeUpQueen } from './old-names.ts';
import { openBridge } from './queen-bridge.ts';
import { DEFAULT_DIR } from './queen-dir.ts';
import { queenPage } from './queen-page.ts';
import type { Service } from './queen.ts';

function parse(args: string[]) {
  try {
    const { values, positionals } = parseArgs({
      args,
      strict: true,
      allowPositionals: true,
      options: bothWords({
        help: { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
        dir: { type: 'string', default: DEFAULT_DIR },
        node: { type: 'string' },
        key: { type: 'string' },
        worker: { type: 'string', multiple: true, default: [] },
        agent: { type: 'string' },
        instructions: { type: 'string' },
        model: { type: 'string' },
        file: { type: 'string', multiple: true },
        context: { type: 'string', multiple: true },
        exclude: { type: 'string', multiple: true },
        ref: { type: 'string', multiple: true },
        needs: { type: 'string' },
        attempts: { type: 'string' },
        'request-id': { type: 'string' },
        'max-s': { type: 'string' },
        to: { type: 'string' },
        force: { type: 'boolean', default: false },
        reason: { type: 'string' },
        remove: { type: 'string', multiple: true },
        all: { type: 'boolean', default: false },
        port: { type: 'string' },
      }),
    });
    return { values: oneWord(values), positionals };
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
}

/**
 * `called`: how its user started it, for the help. `service`: the one of this machine, which has the bridge of a
 * queen that is set up; a node, a key or a worker given as a flag is for this command alone, and so is its bridge.
 */
export async function main(argv: string[], called = 'node src/cli/jobs.ts', service?: Service): Promise<void> {
  // What follows `--` is the job's own command: none of it is a flag of this one.
  const at = argv.indexOf('--');
  const { values: given, positionals } = parse(at < 0 ? argv : argv.slice(0, at));
  const values = { ...given, dir: nowAt(given.dir), key: given.key === undefined ? undefined : nowAt(given.key) };
  if (values.help || argv.length === 0) {
    process.stdout.write(helpWords(COMMANDS_HELP.replace('node src/cli/jobs.ts', called), depthOn(process.stdout)));
    process.exitCode = values.help ? 0 : 2;
    return;
  }
  // A reader that goes away (`| head`) ends the command, not with a stack trace.
  process.stdout.on('error', () => process.exit(0));
  takeUpQueen(values.dir);
  const flagged = values.node !== undefined || values.key !== undefined || values.worker.length > 0;
  const through = flagged || !existsSync(join(values.dir, 'bridge.json')) ? undefined : service;
  if (positionals[0] === 'line') {
    // A queen that never used Nectary has no jobs to show and no reason to hear about it.
    if (values.node === undefined && !existsSync(join(values.dir, 'bridge.json'))) return;
    const line = await statusLine(((await through?.openIfRunning(resolve(values.dir))) ?? openBridge(values)).bridge, values.dir, systemClock);
    process.stdout.write(line, () => process.exit(0));
    return;
  }
  if (positionals[0] === 'page') {
    // The service has the page of every queen, at an address that stays.
    if (through !== undefined && values.port === undefined) return through.page();
    const port = values.port === undefined ? 0 : Number(values.port);
    if (!Number.isInteger(port) || port < 0 || port > 65535) fail(`--port takes a port number, not ${values.port}`);
    // Made anew each time and kept nowhere: the page lasts as long as this command.
    const token = toBase64Url(systemRandom.bytes(32));
    const tickets = new Tickets(systemClock, systemRandom);
    const { bridge, queen, node } = openBridge(values);
    const one = { dir: resolve(values.dir), id: queen, node, bridge, takeIn: async () => void (await bridge.meet()), lines: linesOf(resolve(values.dir), node, () => node) };
    const at = await queenPage({ queens: { all: () => [one] }, clock: systemClock, token, tickets }).listen(port);
    process.stdout.write(`the jobs of this queen, on this machine only, until this command is stopped. Good once, for two minutes:\n${at}/#${tickets.give()}\n`);
    return;
  }
  const { bridge, own } = (await through?.open(resolve(values.dir))) ?? openBridge(values);
  const code = await runCommand(bridge, positionals, values, at < 0 ? null : argv.slice(at + 1), {
    clock: systemClock,
    cwd: process.cwd(),
    own,
    out: (data) => void process.stdout.write(data),
    err: (data) => void process.stderr.write(data),
    // A person at a terminal gets the marks and the table; a pipe, and so an agent, the plain lines it always got.
    ...(process.stdout.isTTY === true ? { face: faceOf(depthOf(process.env), () => process.stdout.columns || 80) } : {}),
    read: async (path) => {
      if (path === '-') return text(process.stdin);
      try {
        return await readFile(resolve(path), 'utf8');
      } catch (thrown) {
        throw new NectaryError('bad_request', `cannot read ${path}: ${(thrown as NodeJS.ErrnoException).code ?? String(thrown)}`);
      }
    },
  });
  // Only once everything written is out: exiting cuts a pipe short.
  process.stdout.write('', () => process.exit(code));
}

if (isMain(import.meta.url)) await orFail(() => main(process.argv.slice(2)));
