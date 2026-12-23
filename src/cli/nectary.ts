#!/usr/bin/env node
// `nectary <command>`: every piece of Nectary under one name. `node`, `donor` and `image` keep their
// files under ~/.nectary and remember the flags they were last started with, so that after the first time the bare
// command is enough. `bridge` and `jobs` belong to a project and keep theirs in its own `.nectary`.
//
// It only works out the flags: each command is the one of its own file here, which still runs by
// itself with nothing remembered.

import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs, type ParseArgsConfig } from 'node:util';
import { isKeyId, type KeyId } from '../protocol/index.ts';
import { systemRandom } from '../runtime/index.ts';
import { fail, loadKey } from './common.ts';
import { writeCode } from './invitation.ts';
import type { NodeState } from './node-page.ts';
import { DEFAULT_DIR } from './project.ts';
import { accept, firstPolicy, init, invite, joinProject, projectDirFor, secretNote, validity } from './setup.ts';

const HELP = `Usage: nectary <command> [flags]

  node      the switchboard: jobs come in from projects and go out to donors
  donor     lends this machine, and the agent CLIs on it, to the projects its policy names
  bridge    a project's MCP server, for its queen
  jobs      start, follow and collect a project's jobs; nectary jobs --help
  image     build, save or load the general image of a donor

  init      makes the project of this machine; --here: one for this folder only; --node <url>: a node elsewhere
  invite    prints the line that one machine joins with: a secret, good once and for an hour;  --valid 30m|8h|3d
  join      <code>  lends this machine to the project of that code, and starts the donor the first time
              --host  jobs may run directly on this machine; needed without Docker
              --agent claude|kimi|codex  lends that agent CLI, with your login; repeatable
              --any-command  the agent may run any command;  --egress <host>  jobs may reach it; repeatable
              --no-start  only writes the files
  accept    lets this project use the machines that joined with its invitations;  <key id>: that one, whatever it joined with

  node page              prints the address of the page to run the node of this machine from: who is let in, who asks
                         to be, how each behaves, the invitations, the jobs
  node show              the same in the terminal;  --json: as the page gets it
  node let-in <key id>   lets a donor in to the node, or a project with --project
  node block <key id>    takes it out at once: its sessions end and its jobs go to another
  node invite <key id>   prints the line that one machine joins the node with, for that project;  --valid as above
  node take-back <id>    that invitation, not used yet, lets nobody in

node, donor and image keep their files in ~/.nectary/node and ~/.nectary/donor (--home <dir> for another place
than ~/.nectary) and take the flags of src/cli/node.ts, donor.ts and image.ts. Flags given once are remembered, in
node.json and donor.json there: edit the file to take one out. bridge and jobs use .nectary in this folder if it is
a project, else the one of nectary init, in ~/.nectary/project.

Two nodes on one machine, or a donor for two: NECTARY_HOME=<dir>, one for each; it is --home for every command, bridge
and jobs too. Each node needs a --listen port of its own.

From nothing: init and node on one machine; for each other one, invite there, join on it, and accept back there.
A donor, from then on:     nectary donor
A node:                    nectary node                   lets in the keys that ~/.nectary/node/admitted.json lists
Its page is on this machine only, ten ports over the node's (--page <host:port> for another, --page off for none).
From another machine: ssh -L 7080:127.0.0.1:7080 <the node's machine>, and there open what nectary node page prints.
`;

type Options = NonNullable<ParseArgsConfig['options']>;
type Value = string | boolean | string[];

/** How a command's flags are remembered: all but `once`, those in `paths` in full, for a start from another folder. */
interface Memory {
  options: Options;
  once: string[];
  paths: string[];
}

interface Settled {
  /** The flags given now, over the remembered ones. */
  values: Record<string, Value>;
  file: string;
}

/** Reads the flags, over those `file` remembers, and has it remember them. */
function settle(argv: string[], file: string, memory: Memory): Settled {
  const given = parse(argv, memory.options);
  for (const name of memory.paths) {
    const value = given[name];
    if (typeof value === 'string' && value !== ':memory:') given[name] = resolve(value);
  }
  const before = recall(file, memory);
  const values = { ...before, ...given };
  const keep = Object.fromEntries(Object.entries(values).filter(([name]) => !memory.once.includes(name)));
  if (JSON.stringify(keep) !== JSON.stringify(before)) {
    // Whole or not at all, as every file someone may read meanwhile.
    const temp = `${file}.${process.pid}.tmp`;
    writeFileSync(temp, `${JSON.stringify(keep, null, 2)}\n`, { mode: 0o600 });
    renameSync(temp, file);
  }
  return { values, file };
}

function parse(argv: string[], options: Options): Record<string, Value> {
  // Without the defaults: a flag nobody gave is not one to remember.
  const bare = Object.fromEntries(Object.entries(options).map(([name, { default: _default, ...option }]) => [name, option])) as Options;
  try {
    return { ...(parseArgs({ args: argv, options: bare, strict: true, allowPositionals: false }).values as Record<string, Value>) };
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
}

function recall(file: string, { options, once }: Memory): Record<string, Value> {
  if (!existsSync(file)) return {};
  let saved: unknown;
  try {
    saved = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    fail(`${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (typeof saved !== 'object' || saved === null || Array.isArray(saved)) fail(`${file}: not a list of flags by name`);
  for (const [name, value] of Object.entries(saved)) {
    const option = options[name];
    if (option === undefined || once.includes(name)) fail(`${file}: "${name}" is not a flag it can hold`);
    const fits = option.multiple === true ? Array.isArray(value) && value.every((item) => typeof item === option.type) : typeof value === option.type;
    if (!fits) fail(`${file}: "${name}" must be a ${option.multiple === true ? `list of ${option.type}s` : option.type}`);
  }
  return saved as Record<string, Value>;
}

/** The flags as words again, for the command's own `main`. */
function toArgv(values: Record<string, Value>): string[] {
  return Object.entries(values).flatMap(([name, value]) => {
    if (typeof value === 'boolean') return value ? [`--${name}`] : [];
    return (Array.isArray(value) ? value : [value]).map((item) => `--${name}=${item}`);
  });
}

function folder(home: string, name: string): string {
  const dir = join(home, name);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

async function donor(argv: string[], home: string): Promise<void> {
  const { main, OPTIONS } = await import('./donor.ts');
  const dir = folder(home, 'donor');
  const { values, file } = settle(argv, join(dir, 'donor.json'), {
    options: OPTIONS,
    once: ['plain', 'runner', 'claim-every-ms', 'beat-every-ms'],
    paths: ['key', 'policy', 'work', 'runner', 'claude-env', 'claude-config-dir', 'kimi-env', 'codex-env'],
  });
  if (values.node === undefined) fail('--node <url> is required the first time: the node this donor works through');
  const policy = String((values.policy ??= join(dir, 'policy.json')));
  const key = String((values.key ??= join(dir, 'donor.key')));
  values.work ??= join(dir, 'work');
  for (const cli of ['claude', 'kimi', 'codex']) {
    // One that is there is meant: without it the CLI would work with its owner's own login.
    const env = join(dir, `${cli}.env`);
    if (values[`${cli}-env`] === undefined && existsSync(env)) {
      values[`${cli}-env`] = env;
      process.stderr.write(`${cli} gets the variables of ${env}\n`);
    }
  }
  if (!existsSync(policy)) {
    writeFileSync(policy, `${JSON.stringify(firstPolicy(), null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    const { id } = loadKey(key, systemRandom);
    process.stdout.write(
      [
        `nectary donor ${id}`,
        '',
        `Set up in ${dir}; it works for nobody yet:`,
        `  1. give that key id to whoever runs ${String(values.node)}, and to the projects that are to use this machine`,
        `  2. name each project in ${policy}, under "projects":`,
        '       "<project key id>": { "kinds": ["command"], "sandboxes": ["docker"] }',
        '     with "agent" in kinds and the CLI in "adapters", to lend an agent; what a job may take of this machine is there too',
        '  3. nectary donor',
        `The flags given are remembered in ${file}.`,
        '',
      ].join('\n'),
    );
    return;
  }
  await main(toArgv(values));
}

async function node(argv: string[], home: string): Promise<void> {
  const { main, OPTIONS } = await import('./node.ts');
  const dir = folder(home, 'node');
  const { values } = settle(argv, join(dir, 'node.json'), {
    options: OPTIONS,
    once: ['plain', 'admitted-every-ms', 'project', 'donor'],
    paths: ['store', 'admitted', 'tls-cert', 'tls-key', 'page-file'],
  });
  values.store ??= join(dir, 'node.db');
  values['page-file'] ??= join(dir, 'page.json');
  values.page ??= pageBeside(String(values.listen ?? OPTIONS.listen.default));
  const admitted = String((values.admitted ??= join(dir, 'admitted.json')));
  const { project: projects = [], donor: donors = [], ...rest } = values;
  if (!existsSync(admitted)) {
    writeFileSync(admitted, `${JSON.stringify({ projects, donors }, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  } else if (values.project !== undefined || values.donor !== undefined) {
    // Put in from here, a key its operator took out would come back at each start.
    fail(`the keys let in are in ${admitted}: add them there, a node that runs takes them up`);
  }
  process.stderr.write(`lets in the keys of ${admitted}\n`);
  await main(toArgv(rest));
}

/** Ten ports over the node's, so that two nodes on one machine have a page each with nothing said. */
function pageBeside(listen: string): string {
  const port = Number(/:(\d+)$/.exec(listen)?.[1] ?? 0);
  return `127.0.0.1:${port === 0 || port + 10 > 65_535 ? 0 : port + 10}`;
}

const TO_RUNNING = ['page', 'show', 'let-in', 'block', 'invite', 'take-back'];

/** The words after `nectary node` that speak to the node that runs, through its page. */
async function runningNode([word, ...words]: string[], home: string): Promise<void> {
  const { values, positionals } = (() => {
    try {
      const options = { project: { type: 'boolean' }, json: { type: 'boolean' }, valid: { type: 'string' } } as const;
      return parseArgs({ args: words, options, strict: true, allowPositionals: true });
    } catch (error) {
      return fail((error instanceof Error ? error.message : String(error)).replaceAll('\n', ' '));
    }
  })();
  const { accessOf, askInvitation, callPage, stateLines } = await import('./node-page.ts');
  const [given] = positionals;
  const say = (line: string): void => void process.stdout.write(`${line}\n`);
  const key = (): KeyId => (positionals.length === 1 && isKeyId(given) ? given : fail(`nectary node ${word} takes one key id`));
  try {
    const access = accessOf(home) ?? fail(`no node of ${home} has run here with a page: nectary node`);
    if (word === 'let-in' || word === 'block') {
      const role = values.project === true ? 'project' : 'donor';
      const { changed } = (await callPage(access, '/keys', { action: word === 'let-in' ? 'let_in' : 'block', role, key: key() })) as { changed: boolean };
      return say(`${role} ${given} ${changed ? 'is' : 'was already'} ${word === 'let-in' ? 'let in' : 'out'}`);
    }
    if (word === 'invite') {
      const project = key();
      const forMs = validity(values.valid);
      const { url } = (await callPage(access)) as NodeState;
      const { id, token } = await askInvitation(access, systemRandom, project, forMs);
      process.stderr.write(`${secretNote(forMs)}; to take it back: nectary node take-back ${id.slice(0, 8)}\n`);
      return say(`nectary join ${writeCode({ node: url, project, token })}`);
    }
    if (word === 'take-back') {
      const { invitations } = (await callPage(access)) as NodeState;
      const found = positionals.length === 1 && given !== '' ? invitations.filter((one) => one.id.startsWith(given!)) : [];
      if (found.length !== 1) fail('nectary node take-back <id>: the one that nectary node show lists');
      await callPage(access, '/invitations', { action: 'take_back', id: found[0]!.id });
      return say(`invitation ${found[0]!.id.slice(0, 8)} lets nobody in`);
    }
    if (positionals.length > 0) fail(`nectary node ${word} takes no words`);
    const state = (await callPage(access)) as NodeState;
    if (word === 'show') return say(values.json === true ? JSON.stringify(state, null, 2) : stateLines(state).join('\n'));
    // After the #, which a browser sends to nobody.
    say(`${access.url}/#${access.token}`);
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
}

async function run(argv: string[]): Promise<void> {
  const [command, ...words] = argv;
  if (command === undefined || command === 'help' || command === '--help' || command === '-h') {
    process.stdout.write(HELP);
    process.exitCode = command === undefined ? 2 : 0;
    return;
  }
  if (command === 'bridge') return (await import('./bridge.ts')).main(inProject(words));
  if (command === 'jobs') return (await import('./jobs.ts')).main(words.length === 0 ? words : inProject(words), 'nectary jobs');
  if (!['node', 'donor', 'image', 'init', 'invite', 'join', 'accept'].includes(command)) fail(`no command ${command}; nectary --help lists them`);
  if (words.includes('--help')) {
    process.stdout.write(HELP);
    return;
  }
  const { home, rest } = takeHome(words);
  if (command === 'init') return init(rest, home, { program: realpathSync(process.argv[1]!), usual: home === join(homedir(), '.nectary') });
  if (command === 'invite') return invite(rest, home);
  if (command === 'accept') return accept(rest, home);
  if (command === 'join') {
    const { fresh, start } = await joinProject(rest, home);
    if (!start) return;
    if (fresh) return donor([], home);
    process.stdout.write('A donor that runs here takes it up by itself; if none does: nectary donor\n');
    return;
  }
  if (command === 'node') return TO_RUNNING.includes(rest[0] ?? '') ? runningNode(rest, home) : node(rest, home);
  if (command === 'donor') return donor(rest, home);
  const named = rest.some((word) => word === '--policy' || word.startsWith('--policy='));
  (await import('./image.ts')).main(named ? rest : [...rest, `--policy=${donorPolicy(home)}`]);
}

/** The words of `bridge` or `jobs`, with the project they are for when they name none. */
function inProject(words: string[]): string[] {
  const at = words.indexOf('--');
  const own = at < 0 ? words : words.slice(0, at);
  // With a node or a donor of its own the command sets up this folder, as ever.
  if (own.some((word) => /^--(dir|node|donor|key)(=|$)/.test(word))) return words;
  const dir = projectDirFor(defaultHome(), process.cwd());
  if (dir === join(process.cwd(), DEFAULT_DIR)) return words;
  return [...own, `--dir=${dir}`, ...words.slice(own.length)];
}

/** The policy the donor of this machine was last started with. */
function donorPolicy(home: string): string {
  const file = join(home, 'donor', 'donor.json');
  if (existsSync(file)) {
    const { policy } = JSON.parse(readFileSync(file, 'utf8')) as { policy?: unknown };
    if (typeof policy === 'string') return policy;
  }
  return join(home, 'donor', 'policy.json');
}

/** Another home is another node, donor and project on the same machine, with nothing in common. */
function defaultHome(): string {
  const named = process.env.NECTARY_HOME;
  return named === undefined || named === '' ? join(homedir(), '.nectary') : resolve(named);
}

function takeHome(words: string[]): { home: string; rest: string[] } {
  const at = words.findIndex((word) => word === '--home' || word.startsWith('--home='));
  if (at < 0) return { home: defaultHome(), rest: words };
  const joined = words[at]!.startsWith('--home=');
  const value = joined ? words[at]!.slice('--home='.length) : words[at + 1];
  if (value === undefined || value === '') fail('--home takes a folder');
  return { home: resolve(value), rest: [...words.slice(0, at), ...words.slice(at + (joined ? 1 : 2))] };
}

// Always, with no `isMain`: nothing imports this file, and called through a link its name is not this one.
await run(process.argv.slice(2));
