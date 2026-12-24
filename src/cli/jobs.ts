// `node src/cli/jobs.ts <command> ...`: start, follow and collect jobs from a shell, over the same
// key and journal as the MCP bridge. `--help` lists the commands. The node and the donors are the
// ones the bridge was last started with, unless --node and --donor say others.

import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { text } from 'node:stream/consumers';
import { parseArgs } from 'node:util';
import { COMMANDS_HELP, runCommand } from '../bridge/index.ts';
import { NectaryError, toBase64Url } from '../protocol/index.ts';
import { systemClock, systemRandom } from '../runtime/index.ts';
import { fail, isMain } from './common.ts';
import { jobsPage } from './jobs-page.ts';
import { statusLine } from './line.ts';
import { depthOf, faceOf } from './look.ts';
import { openBridge } from './project.ts';
import { DEFAULT_DIR } from './project-dir.ts';

function parse(args: string[]) {
  try {
    return parseArgs({
      args,
      strict: true,
      allowPositionals: true,
      options: {
        help: { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
        dir: { type: 'string', default: DEFAULT_DIR },
        node: { type: 'string' },
        key: { type: 'string' },
        donor: { type: 'string', multiple: true, default: [] },
        agent: { type: 'string' },
        instructions: { type: 'string' },
        model: { type: 'string' },
        file: { type: 'string', multiple: true },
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
      },
    });
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
}

/** `called`: how its user started it, for the help. */
export async function main(argv: string[], called = 'node src/cli/jobs.ts'): Promise<void> {
  // What follows `--` is the job's own command: none of it is a flag of this one.
  const at = argv.indexOf('--');
  const { values, positionals } = parse(at < 0 ? argv : argv.slice(0, at));
  if (values.help || argv.length === 0) {
    process.stdout.write(COMMANDS_HELP.replace('node src/cli/jobs.ts', called));
    process.exitCode = values.help ? 0 : 2;
    return;
  }
  // A reader that goes away (`| head`) ends the command, not with a stack trace.
  process.stdout.on('error', () => process.exit(0));
  if (positionals[0] === 'line') {
    // A project that never used Nectary has no jobs to show and no reason to hear about it.
    if (values.node === undefined && !existsSync(join(values.dir, 'bridge.json'))) return;
    const line = await statusLine(openBridge(values).bridge, values.dir, systemClock);
    process.stdout.write(line, () => process.exit(0));
    return;
  }
  if (positionals[0] === 'page') {
    const port = values.port === undefined ? 0 : Number(values.port);
    if (!Number.isInteger(port) || port < 0 || port > 65535) fail(`--port takes a port number, not ${values.port}`);
    // Made anew each time and kept nowhere: the page lasts as long as this command.
    const token = toBase64Url(systemRandom.bytes(32));
    const at = await jobsPage(openBridge(values).bridge, token).listen(port);
    process.stdout.write(`the jobs of this project, on this machine only, until this command is stopped:\n${at}/#${token}\n`);
    return;
  }
  const { bridge, own } = openBridge(values);
  const code = await runCommand(bridge, positionals, values, at < 0 ? null : argv.slice(at + 1), {
    clock: systemClock,
    cwd: process.cwd(),
    own,
    out: (data) => void process.stdout.write(data),
    err: (data) => void process.stderr.write(data),
    // A person at a terminal gets the marks and the table; a pipe, and so an agent, the plain lines it always got.
    ...(process.stdout.isTTY === true ? { face: faceOf(depthOf(process.env), () => process.stdout.columns ?? 80) } : {}),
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

if (isMain(import.meta.url)) await main(process.argv.slice(2));
