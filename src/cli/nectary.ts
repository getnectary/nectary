#!/usr/bin/env node
// `nectary <command>`: every piece of Nectary under one name. `node`, `worker` and `image` keep their
// files under ~/.nectary and remember the flags they were last started with, so that after the first time the bare
// command is enough. `bridge` and `jobs` belong to a queen and keep theirs in its own `.nectary`.
//
// It only works out the flags: each command is the one of its own file here, which still runs by
// itself with nothing remembered.

import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs, type ParseArgsConfig } from 'node:util';
import { fingerprint, isKeyId, type KeyId } from '../protocol/index.ts';
import { systemRandom } from '../runtime/index.ts';
import { bothWords, fail, flagRows, loadKey, oneWord, orFail, writeJson } from './common.ts';
import { lendFromNow, olderWords, WORKER_WORDS, workerWord, type WorkerWord } from './worker-service.ts';
import { calledHere, installedCommand } from './install.ts';
import { depthOn, done, helpWords, next, tell as say } from './look.ts';
import { writeCode } from './invitation.ts';
import type { NodeState } from './node-page.ts';
import { nowAt, olderWorker, takeUpHome } from './old-names.ts';
import { DEFAULT_DIR } from './queen-dir.ts';
import { hasService, queen, serviceOf } from './queen.ts';
import { hasSockets, placeIn } from './service.ts';
import { accept, allow, connect, firstPolicy, init, invite, isForQueen, joinNode, joinQueen, nameIn, queenDirFor, secretNote, validity } from './setup.ts';

const HELP = `Usage: nectary <command> [flags]

queen: the machine that sends work, by the key that signs it. worker: a machine
that runs jobs, and decides for itself what they may do there. node: what hands
jobs on between them, and cannot read them.

TRY IT
  try       a node, a queen and a worker, all here while this terminal is open,
            and a job done. Nothing is kept

RUN
  node      the switchboard: jobs come in from the queens and go out to
            the workers
  worker    this machine, and the agent CLIs on it, for the queens its policy
            names, for as long as this terminal is open. It decides what a
            job may do here
              start, stop    the same with no terminal, until it is stopped or
                             the machine restarts
              status         how it is; --json for a program
              top            in this terminal, kept up to date: what runs here,
                             what it allows, and the jobs that wait for its
                             owner's yes, said there too. In a pipe, once
              page           opens its page: what it allows, what it runs, and
                             the jobs that wait for its owner to say yes
              reset-password  of that page for other machines, when it has one
  queen     opens the page of the jobs this machine sends, and of the workers
            that run them. Behind it is one service, which the first command
            that needs it starts
              status, stop   how that service is; ends it
  top       the queen in this terminal, kept up to date: the node, her
            workers, the jobs that wait, run or ended, and what each prints.
            From there a job is stopped and a worker invited. In a pipe it
            says it all once
              --plain        once, in bare text, in a terminal too
              --json         the same for a program
  bridge    the MCP server a queen works through
  jobs      start, follow and collect jobs; nectary jobs --help
  image     the general image of a worker, which its start builds by itself
              build          now, and not behind the work
              save <file>    for a machine that cannot build it
              load <file>    there

CONNECT A MACHINE
  connect <node> [name]
            this machine sends work through that node, as a queen: it asks,
            and a person at the node lets it in, on its page or with nectary
            node let-in. <node>: its address, such as 192.168.1.5
              --here         for this folder only
              --no-claude    leaves Claude Code alone: no tools, no skills
  connect <node> [name] --for <queen>
            this machine is a worker of that queen, and starts as one the
            first time. <queen>: the key that connect printed on her machine, or
            her name. She takes it with nectary accept
              --host, --agent, --any-command, --auto, --egress, --open-page,
              --no-start
                             as for join, below
            both:
              --yes          the key the node shows was compared with what
                             the node printed
              --wait 30m|2h  how long it goes on asking, 15m if not given
  accept <key> [--name <name>]
            where a queen is: sends work to the worker that asked with that
            key
  allow [<job> --once|--always [--any-setup]]
            where a worker is: the jobs that wait for hosts, an image or a
            setup it does not give, and its owner's leave for one; the page
            of the worker does the same
              --once         that job alone
              --always       every job of that queen from now on, and with a
                             setup that one alone
              --any-setup    with --always, any setup she brings

INVITE
With nobody at the node to let a machine in, a line that does it by itself,
good once.
  invite queen [name]
            where the node runs: prints the line for one machine that is to
            send work
  invite worker [name]
            where a queen is: prints the line for one machine that is to work
            for it
              --valid 30m|8h|3d  how long the line is good, an hour if not
                                 given
              --take-back <id>   with worker: that invitation brings this
                                 queen no worker
  join <code>
            runs either line, on the machine that was invited: the code says
            which it is
            of a queen: this machine sends work through that node, Claude Code
            here gets the tools, and the page of its jobs opens
              --here         for this folder only
              --no-claude    leaves Claude Code alone
            of a worker: this machine runs jobs for the queen that invited
            it, and starts as a worker the first time
              --host         jobs may run directly on this machine; needed
                             without Docker
              --agent claude|kimi|codex|gemini|opencode|qwen
                             her jobs may use that agent CLI, with your
                             login; repeatable
              --any-command  the agent may run any command
              --auto         every queen it works for gets what her jobs
                             ask for: any image, host and command, and a
                             Docker of their own. Among people you trust
              --egress <host>  jobs may reach it; repeatable
              --open-page    its page opens from other machines too, over
                             https and behind a password: for one with no
                             screen
              --no-start     only writes the files
  init      a queen with no code, on the machine of the node
              --here         for this folder only
              --node <url>   a node elsewhere

THE NODE
  node page
            prints an address that lets a browser in to the page of the node
            of this machine, good once: who is let in, who asks to be, how each
            behaves, the invitations, the jobs
  node reset-password
            for a password of that page that was forgotten, or that somebody
            else has: it is good no more, and a code sets the next
  node show
            the same in the terminal; --json: as the page gets it
  node let-in <key>
            lets in one that asked with nectary connect, by its key in short
            or its name; with a whole key id, a worker that never asked, or a
            queen with --queen
  node block <key id>
            takes it out at once: its sessions end and its jobs go to another
  node take-back <id>
            that invitation, not used yet, lets nobody in

FILES
node, worker and image keep their files in ~/.nectary/node and
~/.nectary/worker (--home <dir> for another place than ~/.nectary) and take
the flags of src/cli/node.ts, worker.ts and image.ts. Flags given once are
remembered, in node.json and worker.json there: edit the file to take one out.
queen keeps the address of its page, its log and a list of the folders with a
queen's key in ~/.nectary/queen. bridge and jobs use .nectary in this folder if
it has one, else the one of join or init, in ~/.nectary/queen-key.

Two nodes on one machine, or a worker for two: NECTARY_HOME=<dir>, one for
each; it is --home for every command, bridge and jobs too. Each node needs a
--listen port of its own.

The word before worker was donor. It is still understood: nectary donor, nectary
invite donor and --donor do the same. The word before queen was project, in
--project.

OTHER MACHINES ON YOUR NETWORK
  nectary node --listen <address of this machine>:7443
It makes its own certificate, and the codes carry what is needed to know it:
there is no file to copy. Its page is at that address too, over https, behind a
password that the first visit sets with the code the node prints.
  nectary worker start  a worker, from then on
  nectary node          a node: lets in the keys that
                        ~/.nectary/node/admitted.json lists
A node on 127.0.0.1 has its page on this machine only, ten ports over the
node's. --page <host:port> puts that one elsewhere; --page off: no page at all.
`;

/** What the help of `nectary` says of one command: all that begins with its name, there. */
function blocksOf(command: string): string[] {
  let inside = false;
  return HELP.split('\n').filter((line) => {
    if (!line.startsWith('   ')) inside = line === `  ${command}` || line.startsWith(`  ${command} `);
    return inside;
  });
}

/** The help of one command. A node and a worker take flags of their own too, which are said where they are read. */
async function helpOf(command: string): Promise<string> {
  const options = command === 'node' ? (await import('./node.ts')).OPTIONS : command === 'worker' ? (await import('./worker.ts')).OPTIONS : null;
  return [
    `Usage: nectary ${command} ...`,
    '',
    ...blocksOf(command),
    ...(options === null ? [] : ['', 'FLAGS', `Those given are remembered, in ~/.nectary/${command}/${command}.json. A file whose place`, 'nobody said is in that folder too, by the name it has here.', ...flagRows(options, 80)]),
    '',
  ].join('\n');
}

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
    if (typeof value === 'string' && value !== ':memory:') given[name] = nowAt(resolve(value));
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
  const bare = Object.fromEntries(Object.entries(bothWords(options)).map(([name, { default: _default, ...option }]) => [name, option])) as Options;
  try {
    return oneWord({ ...(parseArgs({ args: argv, options: bare, strict: true, allowPositionals: false }).values as Record<string, Value>) });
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

/** `alone`: started by `nectary worker start`, in no terminal. */
async function worker(argv: string[], home: string, program: string, alone = false): Promise<void> {
  const { main, OPTIONS, HOST_ADAPTERS } = await import('./worker.ts');
  const dir = folder(home, 'worker');
  const { values, file } = settle(argv, join(dir, 'worker.json'), {
    options: OPTIONS,
    once: ['plain', 'runner', 'claim-every-ms', 'beat-every-ms'],
    paths: ['key', 'policy', 'work', 'runner', 'claude-env', 'claude-config-dir', 'kimi-env', 'codex-env', 'gemini-env', 'opencode-env', 'qwen-env'],
  });
  if (values.node === undefined) fail('--node <url> is required the first time: the node this worker works through. With the line of nectary invite worker there is nothing to say');
  const policy = String((values.policy ??= join(dir, 'policy.json')));
  const key = String((values.key ??= join(dir, 'worker.key')));
  values.work ??= join(dir, 'work');
  for (const cli of HOST_ADAPTERS) {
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
        `nectary worker ${id}`,
        '',
        `Set up in ${dir}; it works for nobody yet:`,
        `  1. give that key id to whoever runs ${String(values.node)}, and to the queens that are to send work here`,
        `  2. name each queen in ${policy}, under "queens":`,
        '       "<key id of the queen>": { "kinds": ["command"], "sandboxes": ["docker"] }',
        '     with "agent" in kinds and the CLI in "adapters", to let her use an agent; what a job may take of this machine is there too',
        '  3. nectary worker',
        `The flags given are remembered in ${file}.`,
        '',
      ].join('\n'),
    );
    return;
  }
  const keepPage = (page: string): void => writeJson(file, { ...(JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>), page });
  await main(toArgv(alone ? { ...values, plain: true } : values), hasSockets() ? { place: placeIn(home, 'worker'), program, alone, settings: file, keepPage } : undefined);
}

async function node(argv: string[], home: string): Promise<void> {
  const { main, OPTIONS } = await import('./node.ts');
  const dir = folder(home, 'node');
  const { values } = settle(argv, join(dir, 'node.json'), {
    options: OPTIONS,
    once: ['plain', 'admitted-every-ms', 'queen', 'worker'],
    paths: ['store', 'admitted', 'own-key', 'tls-cert', 'tls-key', 'page-file'],
  });
  values.store ??= join(dir, 'node.db');
  values['page-file'] ??= join(dir, 'page.json');
  values['own-key'] ??= join(dir, 'tls.key');
  values.page ??= pageBeside(String(values.listen ?? OPTIONS.listen.default));
  const admitted = String((values.admitted ??= join(dir, 'admitted.json')));
  const { queen: queens = [], worker: workers = [], ...rest } = values;
  if (!existsSync(admitted)) {
    writeFileSync(admitted, `${JSON.stringify({ queens, workers }, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  } else if (values.queen !== undefined || values.worker !== undefined) {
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

const TO_RUNNING = ['page', 'show', 'let-in', 'block', 'take-back', 'reset-password'];

/** The words after `nectary node` that speak to the node that runs, through its page. */
async function runningNode([word, ...words]: string[], home: string): Promise<void> {
  const { values, positionals } = (() => {
    try {
      const options = bothWords({ queen: { type: 'boolean' }, json: { type: 'boolean' } });
      const parsed = parseArgs({ args: words, options, strict: true, allowPositionals: true });
      return { ...parsed, values: oneWord(parsed.values) };
    } catch (error) {
      return fail((error instanceof Error ? error.message : String(error)).replaceAll('\n', ' '));
    }
  })();
  const { accessOf, callPage, stateLines } = await import('./node-page.ts');
  const [given] = positionals;
  const key = (): KeyId => (positionals.length === 1 && isKeyId(given) ? given : fail(`nectary node ${word} takes one key id`));
  try {
    const access = accessOf(home) ?? fail(`no node of ${home} has run here with a page: nectary node`);
    if (word === 'let-in' && positionals.length === 1 && !isKeyId(given)) {
      // One that asked with nectary connect: by its key in short, or by the name it gave, as what it asked to be.
      const { waiting } = (await callPage(access)) as NodeState;
      const found = waiting.filter((one) => one.called === given || (/^[0-9a-f]{6,12}$/.test(given!) && fingerprint(one.key).startsWith(given!)));
      if (found.length !== 1) fail(found.length === 0 ? `nobody that asks to be let in has the key or the name ${given}: nectary node show lists who asks` : `${given} is more than one of those that ask: give the key, as nectary node show lists it`);
      const { key: asked, role, called } = found[0]!;
      await callPage(access, '/keys', { action: 'let_in', role, key: asked, ...(called === undefined ? {} : { name: called }) });
      return say(done(`${role} ${called === undefined ? '' : `${called}, `}${fingerprint(asked)} is let in`));
    }
    if (word === 'let-in' || word === 'block') {
      const role = values.queen === true ? 'queen' : 'worker';
      const { changed } = (await callPage(access, '/keys', { action: word === 'let-in' ? 'let_in' : 'block', role, key: key() })) as { changed: boolean };
      return say(done(`${role} ${given} ${changed ? 'is' : 'was already'} ${word === 'let-in' ? 'let in' : 'out'}`));
    }
    if (word === 'take-back') {
      const { invitations } = (await callPage(access)) as NodeState;
      const found = positionals.length === 1 && given !== '' ? invitations.filter((one) => one.id.startsWith(given!)) : [];
      if (found.length !== 1) fail('nectary node take-back <id>: the one that nectary node show lists');
      await callPage(access, '/invitations', { action: 'take_back', id: found[0]!.id });
      return say(done(`invitation ${found[0]!.id.slice(0, 8)} lets nobody in`));
    }
    if (positionals.length > 0) fail(`nectary node ${word} takes no words`);
    if (word === 'show') {
      const state = (await callPage(access)) as NodeState;
      return say(values.json === true ? JSON.stringify(state, null, 2) : stateLines(state).join('\n'));
    }
    if (word === 'reset-password') {
      const { code } = (await callPage(access, '/reopen', {})) as { code: string };
      return say(`the password is good no more, nor is any browser let in. ${access.front ?? 'Its page'} asks for this code, and sets the next: ${code}`);
    }
    const { ticket } = (await callPage(access, '/ticket', {})) as { ticket: string };
    process.stderr.write('lets one browser in, once and within two minutes\n');
    // After the #, which a browser sends to nobody.
    say(next(`${access.front ?? access.url}/#${ticket}`));
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
}

/** The line for one machine that is to send work, from the node that runs here: only its page lets a queen in. */
async function inviteQueen(words: string[], home: string): Promise<void> {
  let parsed;
  try {
    parsed = parseArgs({ args: words, options: { valid: { type: 'string' } }, strict: true, allowPositionals: true });
  } catch (error) {
    fail((error instanceof Error ? error.message : String(error)).replaceAll('\n', ' '));
  }
  const name = nameIn(parsed.positionals, 'nectary invite queen');
  const forMs = validity(parsed.values.valid);
  const { accessOf, askInvitation, callPage } = await import('./node-page.ts');
  try {
    const access = accessOf(home) ?? fail(`no node of ${home} has run here: nectary invite queen goes on the machine of the node. For a machine that is to run the jobs of this one: nectary invite worker`);
    const { url, install } = (await callPage(access)) as NodeState;
    if (url === null) fail(`the node does not know yet at which address other machines reach it: say it on its page${access.front === undefined ? '' : `, ${access.front}`}, or start it with --public-url`);
    const { id, token } = await askInvitation(access, systemRandom, forMs, name);
    process.stderr.write(`${secretNote(forMs)}; to take it back: nectary node take-back ${id.slice(0, 8)}\n`);
    const code = writeCode({ node: url, token });
    if (install !== undefined) process.stderr.write(`where Nectary is not installed, this does it too: ${install} ${code}\n`);
    process.stdout.write(`nectary join ${code}\n`);
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
}

async function run(argv: string[]): Promise<void> {
  const [typed, ...words] = argv;
  const command = typed === 'donor' ? 'worker' : typed;
  if (command === undefined || command === 'help' || command === '--help' || command === '-h') {
    process.stdout.write(helpWords(HELP, depthOn(process.stdout)));
    process.exitCode = command === undefined ? 2 : 0;
    return;
  }
  const program = realpathSync(process.argv[1]!);
  if (command === 'bridge' || command === 'jobs') await takeUpHome(defaultHome());
  if (command === 'bridge') return (await import('./bridge.ts')).main(inQueen(words), serviceOf(defaultHome(), program));
  if (command === 'jobs') return (await import('./jobs.ts')).main(words.length === 0 ? words : inQueen(words), 'nectary jobs', serviceOf(defaultHome(), program));
  if (command === 'in-container') return inContainer(words, program);
  if (!['try', 'queen', 'top', 'node', 'worker', 'image', 'init', 'connect', 'invite', 'join', 'accept', 'allow'].includes(command)) fail(`no command ${typed}; nectary --help lists them`);
  if (words.includes('--help')) {
    process.stdout.write(helpWords(await helpOf(command), depthOn(process.stdout)));
    return;
  }
  if (command === 'try') {
    if (words.length > 0) fail('nectary try takes nothing else');
    return (await import('./try.ts')).tryIt({ program, contained: null });
  }
  const { home, rest } = takeHome(words);
  await takeUpHome(home);
  const older = olderWorker(home);
  if (older !== null && (command === 'image' || command === 'allow' || (command === 'worker' && !['start', 'stop', 'status'].includes(rest[0] ?? '')))) {
    fail(olderWords(older));
  }
  const by = { program, usual: home === join(homedir(), '.nectary'), called: calledHere(program), command: installedCommand(program) };
  if (command === 'init') return init(rest, home, by);
  if (command === 'invite') {
    const [whom, ...more] = rest;
    if (whom === 'queen') return inviteQueen(more, home);
    if (whom === 'worker' || whom === 'donor') return invite(more, home);
    fail('nectary invite queen [name], where the node runs, for a machine that is to send work; nectary invite worker [name], where that queen is, for a machine that is to run her jobs');
  }
  if (command === 'queen') return queen(rest, home, program);
  if (command === 'top') return (await import('./console/top.ts')).top(rest, home, program);
  if (command === 'accept') return accept(rest, home);
  if (command === 'allow') return allow(rest, home);
  if (command === 'join' || command === 'connect') {
    if (command === 'join' && isForQueen(rest)) {
      await joinNode(rest, home, by);
      return pageOfJobs(home, program);
    }
    const lent = command === 'join' ? await joinQueen(rest, home) : await connect(rest, home, by);
    if (lent === null) return pageOfJobs(home, program);
    const { fresh, start } = lent;
    if (!start) return;
    if (hasSockets()) return lendFromNow(home, program, fresh);
    if (fresh) return worker([], home, program);
    process.stdout.write('A worker that runs here takes it up by itself; if none does: nectary worker\n');
    return;
  }
  const [first] = rest;
  if (command === 'worker' && first === 'top') return (await import('./console/worker-top.ts')).workerTop(rest.slice(1), home, program);
  if ((command === 'node' || command === 'worker') && first !== undefined && !first.startsWith('-') && first !== 'run' && !TO_RUNNING.includes(first) && !WORKER_WORDS.includes(first as WorkerWord)) {
    fail(`no ${first} in nectary ${command}: ${(command === 'node' ? TO_RUNNING : [...WORKER_WORDS.slice(0, 3), 'top', ...WORKER_WORDS.slice(3)]).join(', ')}, or nothing, which runs it here`);
  }
  if (command === 'node') return TO_RUNNING.includes(rest[0] ?? '') ? runningNode(rest, home) : node(rest, home);
  if (command === 'worker') {
    const [word, ...more] = rest;
    if (word === 'run') return worker(more, home, program, true);
    return WORKER_WORDS.includes(word as WorkerWord) ? workerWord(word as WorkerWord, more, home, program) : worker(rest, home, program);
  }
  const named = rest.some((word) => word === '--policy' || word.startsWith('--policy='));
  (await import('./image.ts')).main(named ? rest : [...rest, `--policy=${workerPolicy(home)}`]);
}

/** What the image of the node runs, with the words that were given after its name: flags of the node, or `try`. */
async function inContainer(words: string[], program: string): Promise<void> {
  const [word, ...more] = words;
  if (word !== 'try') await takeUpHome(defaultHome());
  if (word !== 'try') return node(['--in-container', '--listen=0.0.0.0:7443', '--page=127.0.0.1:7080', ...words], defaultHome());
  if (more.length > 0) fail('try takes nothing else');
  await (await import('./try.ts')).tryIt({ program, contained: defaultHome() });
}

/** A machine that has just been set to send work: its service runs from now on, and its page is what there is to see. */
async function pageOfJobs(home: string, program: string): Promise<void> {
  if (!hasService()) return;
  process.stdout.write('\n');
  try {
    await queen(['page'], home, program);
  } catch (thrown) {
    // It is connected all the same, and each command says so if it goes on failing.
    process.stderr.write(`no page of its jobs now: ${thrown instanceof Error ? thrown.message : String(thrown)}\n`);
  }
}

/** The words of `bridge` or `jobs`, with the queen they are for when they name none. */
function inQueen(words: string[]): string[] {
  const at = words.indexOf('--');
  const own = at < 0 ? words : words.slice(0, at);
  // With a node or a worker of its own the command sets up this folder, as ever.
  if (own.some((word) => /^--(dir|node|worker|donor|key)(=|$)/.test(word))) return words;
  const dir = queenDirFor(defaultHome(), process.cwd());
  if (dir === join(process.cwd(), DEFAULT_DIR)) return words;
  return [...own, `--dir=${dir}`, ...words.slice(own.length)];
}

/** The policy the worker of this machine was last started with. */
function workerPolicy(home: string): string {
  const file = join(home, 'worker', 'worker.json');
  if (existsSync(file)) {
    const { policy } = JSON.parse(readFileSync(file, 'utf8')) as { policy?: unknown };
    if (typeof policy === 'string') return policy;
  }
  return join(home, 'worker', 'policy.json');
}

/** Another home is another node, worker and queen on the same machine, with nothing in common. */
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

// Whoever read what this prints is gone, as with `| head`: there is nobody left to tell.
process.stdout.on('error', (error: NodeJS.ErrnoException) => {
  if (error.code === 'EPIPE') process.exit(0);
  throw error;
});

// Always, with no `isMain`: nothing imports this file, and called through a link its name is not this one.
await orFail(() => run(process.argv.slice(2)));
