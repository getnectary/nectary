// Setting up with no file edited or copied by hand, for people who trust each other. One line for each machine:
//
//   nectary connect <node> [name]                 whoever sends work, a queen: it asks, and a person at the node lets it in
//   nectary connect <node> [name] --for <queen>   a machine that lends itself to that one: let in the same way
//   nectary accept <key>                          where work is sent from: that worker gets its jobs
//
// And with nobody at the node to say yes, a code that does it by itself:
//
//   nectary invite queen [name]  where the node runs: the line for one machine that is to send work, a queen
//   nectary invite worker [name]  on that one: the line for one machine that is to work for this queen
//   nectary join <code>          on the machine invited, with either line: the code says which it is. For a queen,
//                                a key and in to the node; for a worker, its key and its policy, and in to the node
//
// `nectary init` makes a queen with no code, on the machine of the node.
//
// Two things that are not one. The node gives access, by the token of a code or because a person said so: that is
// all it can give. Who works for whom is between the queen and the worker, and goes in the code from one to the
// other: the worker learns from it whom to obey, and the queen knows who held it by a proof the node cannot make
// up. So a node that was broken into has no worker to put in, and no job to give.
//
// A running node, worker or bridge takes the edited files up by itself.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { arch, availableParallelism, platform, totalmem } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs, type ParseArgsConfig } from 'node:util';
import { duration, HttpQueenLink, printable } from '../bridge/index.ts';
import { ANY_COMMAND, dockerProblem, HttpNodeLink, type HttpSession, parsePolicy, readAddress, shownAt } from '../worker/index.ts';
import { isLoopback, MAX_INVITATION_MS, NAME, type Role } from '../node/index.ts';
import { fingerprint, isKeyId, NectaryError, toBase64Url, type KeyId } from '../protocol/index.ts';
import { systemClock, systemRandom } from '../runtime/index.ts';
import { changeAdmitted } from './admitted.ts';
import { OPEN_PAGE } from './worker-door.ts';
import { asksIn, letWords, readable, wants, withLeave, type Ask } from './approvals.ts';
import { fail, loadKey, writeJson } from './common.ts';
import { HOST_ADAPTERS } from './worker.ts';
import { claudeDir, putSkills, skillsLine } from './skills.ts';
import { DEFAULT_VALID_MS, proofOf, readCode, urlProblem, validMs, writeCode, type Invitation } from './invitation.ts';
import { nameWorker, newcomers, newWorkerWords, take, takeBack } from './joined.ts';
import { lendLine } from './lend-line.ts';
import { aside, done, next, tell as say } from './look.ts';
import { accessOf } from './node-page.ts';
import { olderWords } from './worker-service.ts';
import { olderWorker, QUEEN_FOLDER, takeUpAdmitted, takeUpPolicy, takeUpQueen } from './old-names.ts';
import { CONFIG, DEFAULT_DIR, prepareDir, readConfig, saveConfig } from './queen-dir.ts';

const DEFAULT_NODE = 'http://127.0.0.1:7070';

type Json = Record<string, unknown>;

function readJson(path: string): Json {
  try {
    const raw: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('not an object');
    return raw as Json;
  } catch (error) {
    throw new NectaryError('bad_request', `${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function parse<T extends NonNullable<ParseArgsConfig['options']>>(args: string[], options: T) {
  try {
    return parseArgs({ args, options, strict: true, allowPositionals: true });
  } catch (error) {
    fail((error instanceof Error ? error.message : String(error)).replaceAll('\n', ' '));
  }
}

/** The queen every folder with none of its own works as. */
export const sharedQueen = (home: string): string => join(home, QUEEN_FOLDER);

/** For `bridge` and `jobs`: this folder's own queen if it has one, else the shared one if there is one. */
export function queenDirFor(home: string, cwd: string): string {
  const own = join(cwd, DEFAULT_DIR);
  takeUpQueen(own);
  if (existsSync(join(own, CONFIG))) return own;
  const shared = sharedQueen(home);
  return existsSync(join(shared, CONFIG)) ? shared : own;
}

function queenOf(home: string, here: boolean | undefined): string {
  const dir = here === true ? resolve(DEFAULT_DIR) : sharedQueen(home);
  takeUpQueen(dir);
  return dir;
}

function configOf(dir: string): { node: string; workers: string[] } {
  return readConfig(dir) ?? fail(`${dir} has no queen yet: nectary join <code>, with the line of nectary invite queen, or nectary init on the machine of the node${dir === resolve(DEFAULT_DIR) ? '; with --here' : ''}`);
}

// ---- the node of this machine --------------------------------------------------------------------

function nodeSettings(home: string): Json {
  const file = join(home, 'node', 'node.json');
  return existsSync(file) ? readJson(file) : {};
}

/** Where others reach the node of this home: as it said when it last started, else as it was told. */
function publicUrl(home: string): string | undefined {
  try {
    const said = accessOf(home)?.node;
    if (said !== undefined) return said;
  } catch {
    // What is wrong with the file of its page is said by the commands that need the page.
  }
  const urls = nodeSettings(home)['public-url'];
  return Array.isArray(urls) ? (urls.at(-1) as string | undefined) : undefined;
}

/** Where the node of this home is for this machine, when it was told where to listen. */
function localUrl(home: string): string | undefined {
  const { listen } = nodeSettings(home);
  if (typeof listen !== 'string' || !URL.canParse(`http://${listen}`)) return undefined;
  const url = new URL(`http://${listen}`);
  // Off this machine only it speaks TLS, and only its own word has the key that goes with its address.
  if (!isLoopback(url.hostname)) return publicUrl(home);
  return url.port !== '0' ? url.origin : undefined;
}

/** True for the URL of the node of this home. Another port of this machine is the node of another home. */
export function isNodeHere(home: string, address: string): boolean {
  const { url } = readAddress(address);
  const known = publicUrl(home);
  if (known !== undefined && url === readAddress(known).url) return true;
  const { hostname, port } = new URL(url);
  const local = localUrl(home);
  return isLoopback(hostname) && (local === undefined || new URL(local).port === port);
}

/**
 * The address of a queen's node for other machines. The queen may reach one on its own machine by an address nobody
 * else can use.
 */
export const forOthers = (home: string, node: string): string => (isNodeHere(home, node) ? publicUrl(home) : undefined) ?? node;

/** Adds a key to those the node here lets in. */
function admit(home: string, role: Role, key: KeyId, name?: string): void {
  const dir = join(home, 'node');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const named = nodeSettings(home).admitted;
  const file = typeof named === 'string' ? named : join(dir, 'admitted.json');
  try {
    takeUpAdmitted(file);
    changeAdmitted(file, role, key, true, name);
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
}

// ---- the commands --------------------------------------------------------------------------------

/** How this program was started, for the line that has an agent start it again. */
export interface Program {
  program: string;
  /** Its home is the one it takes with nothing said. */
  usual: boolean;
  /** What a person types here to run it. */
  called: string;
  /** The command the installer of the node left here, which finds its own Node; null when it came some other way. */
  command: string | null;
}

const KEPT = (dir: string, here: boolean | undefined): string => `kept in ${dir}, ${here === true ? 'for this folder only' : 'for every folder that has none of its own'}`;

export function init(args: string[], home: string, by: Program): void {
  const { values, positionals } = parse(args, { node: { type: 'string' }, here: { type: 'boolean' } });
  if (positionals.length > 0) fail('nectary init takes no words, only --node <url> and --here; with a code: nectary join <code>');
  const dir = queenOf(home, values.here);
  const before = readConfig(dir);
  const node = values.node ?? before?.node ?? localUrl(home) ?? DEFAULT_NODE;
  const problem = urlProblem(node);
  if (problem !== null) fail(`--node: ${problem}`);
  prepareDir(dir);
  const { id } = loadKey(join(dir, 'queen.key'), systemRandom);
  saveConfig(dir, node, before?.workers ?? []);
  const local = isNodeHere(home, node);
  if (local) admit(home, 'queen', id);
  say(
    `queen ${id}`,
    `${KEPT(dir, values.here)}; its node: ${node}`,
    ...(local ? [existsSync(join(home, 'node', 'node.json')) ? 'the node of this machine lets it in' : 'nectary node, started here, lets it in'] : ['that node has to let it in: nectary invite queen, there, prints a line that does it all']),
    '',
    ...(local ? ['The node, if it does not run:    nectary node'] : []),
    `A code for a worker to join:     nectary invite worker${values.here === true ? ' --here' : ''}`,
    `The tools in Claude Code:        ${toolsLine(home, by)}`,
  );
}

/** Whoever sends work, on the node its code names: a key for it, let in, and the tools in its agent. */
export async function joinNode(args: string[], home: string, by: Program): Promise<void> {
  const { values, positionals } = parse(args, { here: { type: 'boolean' }, 'no-claude': { type: 'boolean' } });
  if (positionals.length !== 1) fail('nectary join <code>: the one that nectary invite printed');
  const { node, queen, token } = codeOf(positionals[0]!);
  if (queen !== undefined || token === undefined) fail('this code is not one of nectary invite queen');
  const dir = queenOf(home, values.here);
  const before = readConfig(dir);
  prepareDir(dir);
  const key = loadKey(join(dir, 'queen.key'), systemRandom);
  if (!(await comeIn(new HttpQueenLink({ url: node, key }).session, token, undefined, 'nectary join'))) fail(`${readAddress(node).url} is no node, or one of a version that knows no codes`);
  saveConfig(dir, node, before?.workers ?? []);
  say(
    done(`connected to ${readAddress(node).url}`),
    `  as ${key.id}, ${KEPT(dir, values.here)}`,
    ...(before !== null && before.node !== node ? [`  the node is now this one, before ${before.node}: jobs that were open there stay there`] : []),
    `  ${values['no-claude'] === true ? `the tools in Claude Code: ${toolsLine(home, by)}` : addTools(home, by)}`,
    '',
    'A worker, a machine to run your jobs: run there the line that this prints',
    next(`  ${by.called} invite worker${values.here === true ? ' --here' : ''} <name>`),
  );
}

// ---- with no code: ask, and be let in by a person ------------------------------------------------

/** `192.168.1.5`, `host:7443` or a whole address, as a node is reached: https and port 7443 off this machine. */
export function addressOf(text: string): string {
  if (/^https?:\/\//.test(text)) return text;
  if (!URL.canParse(`https://${text}`)) fail(`${printable(text)}: not the address of a node, such as 192.168.1.5 or node.example:7443`);
  const { hostname, host, port, hash } = new URL(`https://${text}`);
  const here = isLoopback(hostname);
  return `${here ? 'http' : 'https'}://${port === '' ? `${host}:${here ? 7070 : 7443}` : host}${hash}`;
}

async function sure(question: string, yes: boolean | undefined): Promise<void> {
  if (yes === true) return void process.stderr.write(`${question} Taken as yes.\n`);
  if (process.stdin.isTTY !== true) fail(`${question}\nNobody is here to ask: compare it, and give --yes`);
  const asking = createInterface({ input: process.stdin, output: process.stderr });
  const answer = await new Promise<string>((resolve) => asking.question(`${question} [y/N] `, resolve));
  asking.close();
  if (!/^y(es)?$/i.test(answer.trim())) fail('nothing was changed');
}

/**
 * The address to keep for a node: with the key it shows, when it made its own certificate and none was given. That
 * key is whoever answers now, as with a machine first reached over SSH: its owner compares it once, and it is kept.
 */
async function met(text: string, yes: boolean | undefined): Promise<string> {
  const address = addressOf(text);
  const problem = urlProblem(address);
  if (problem !== null) fail(problem);
  const { url, pin } = readAddress(address);
  if (pin !== null || !url.startsWith('https:')) return address;
  let shown;
  try {
    shown = await shownAt(url);
  } catch (error) {
    fail(`${url}: no node answers there (${printable(error instanceof Error ? error.message : String(error))})`);
  }
  if (shown.vouched) return url;
  if (shown.pin === null) fail(`${url}: what answers there shows a certificate that nobody vouches for, and that no node made`);
  await sure(`The node at ${url} shows the key ${fingerprint(`ed25519:${shown.pin}` as KeyId)}. Is that what it printed when it started, and what its page shows?`, yes);
  return `${url}#${shown.pin}`;
}

const ASK_EVERY_MS = 3_000;
const DEFAULT_WAIT_MS = 15 * 60_000;

/** Asks until a person lets this key in. The same line again goes on asking: the key is kept. */
async function letIn(ask: () => Promise<void>, as: string, print: string, waitMs: number): Promise<void> {
  const until = systemClock.nowMs() + waitMs;
  for (let told = false; ; told = true) {
    try {
      return await ask();
    } catch (error) {
      const why = printable(error instanceof Error ? error.message : String(error));
      if (!(error instanceof NectaryError) || error.code !== 'forbidden') fail(`the node did not answer: ${why}\nwhen it does, run the same line again`);
      if (error.details.invited_only === true) fail('this node lets in by invitation only: ask whoever runs it for the line of nectary invite queen, or the queen you are to work for for that of nectary invite worker');
      if (!told) process.stderr.write(`asked to be let in as ${as}, key ${print}. On the machine of the node: its page (nectary node page), or  nectary node let-in ${print}\nwaiting...\n`);
      if (systemClock.nowMs() >= until) fail(`not let in within ${duration(waitMs)}. The same line again goes on asking`);
      await new Promise<void>((resolve) => void systemClock.after(ASK_EVERY_MS, resolve));
    }
  }
}

const CONNECT = 'nectary connect <node> [name]: the address of the node, such as 192.168.1.5; with --for <queen>, this machine works for that queen';

/**
 * This machine on a node, with no code: as whoever sends work, or with --for as a worker of one that does. It asks, and
 * a person at the node lets it in. A worker then says whom it works for, and that queen accepts it on her machine: the
 * node carries the word of each and decides for neither.
 */
export async function connect(args: string[], home: string, by: Program): Promise<{ fresh: boolean; start: boolean } | null> {
  const { values, positionals } = parse(args, { here: { type: 'boolean' }, 'no-claude': { type: 'boolean' }, yes: { type: 'boolean' }, for: { type: 'string' }, wait: { type: 'string' }, ...LENDING });
  const [where, ...more] = positionals;
  if (where === undefined) fail(CONNECT);
  const name = nameIn(more, 'nectary connect <node>');
  const waitMs = values.wait === undefined ? DEFAULT_WAIT_MS : (validMs(values.wait) ?? fail('--wait takes a time, such as 30m or 2h'));
  const whom = values.for;
  if (whom === undefined) {
    const lending = (['host', 'agent', 'any-command', 'auto', 'egress', 'open-page', 'no-start'] as const).find((flag) => values[flag] !== undefined);
    if (lending !== undefined) fail(`--${lending} is of a worker: say whom it works for, with --for <queen>`);
  } else if (values.here !== undefined || values['no-claude'] !== undefined) fail('--here and --no-claude are of a queen, and --for of a worker');
  else if (!isKeyId(whom) && !NAME.test(whom)) fail('--for <queen>: her name, or the key that nectary connect printed on her machine');

  const node = await met(where, values.yes);
  const asks = name === undefined ? {} : { name };
  if (whom === undefined) {
    const dir = queenOf(home, values.here);
    const before = readConfig(dir);
    prepareDir(dir);
    const key = loadKey(join(dir, 'queen.key'), systemRandom);
    const print = fingerprint(key.id);
    // Whoever writes the files of the node here runs it: there is nobody else to ask.
    if (isNodeHere(home, node)) admit(home, 'queen', key.id, name);
    const link = new HttpQueenLink({ url: node, key, asks });
    await letIn(async () => void (await link.workers()), `a queen${name === undefined ? '' : ` called ${name}`}`, print, waitMs);
    saveConfig(dir, node, before?.workers ?? []);
    say(
      done(`connected to ${readAddress(node).url}`),
      `  as queen ${name === undefined ? '' : `${name}, `}${print}, ${KEPT(dir, values.here)}`,
      ...(before !== null && before.node !== node ? [`  the node is now this one, before ${before.node}: jobs that were open there stay there`] : []),
      `  ${values['no-claude'] === true ? `the tools in Claude Code: ${toolsLine(home, by)}` : addTools(home, by)}`,
      '',
      'A worker, a machine to run your jobs. There:',
      next(`  nectary connect ${where} <name> --for ${print}`),
    );
    return null;
  }

  const key = loadKey(workerFiles(home).keyFile, systemRandom);
  const print = fingerprint(key.id);
  if (isNodeHere(home, node)) admit(home, 'worker', key.id, name);
  const link = new HttpNodeLink({ url: node, key, asks: { ...asks, for: isKeyId(whom) ? fingerprint(whom) : whom } });
  let queens: Array<{ key: KeyId; name?: string }> = [];
  await letIn(
    async () => {
      const told = await link.session.call({ method: 'GET', path: '/v1/queens' });
      queens = Array.isArray(told) ? told.filter((one): one is { key: KeyId; name?: string } => isKeyId((one as { key?: unknown } | null)?.key)) : [];
    },
    `a worker${name === undefined ? '' : ` called ${name}`}`,
    print,
    waitMs,
  );
  const queen = isKeyId(whom) ? whom : queenIn(queens, whom, values.yes);
  const { fresh } = lendTo(home, node, await queen, values);
  say(done('the node lets it in'), '', `On the machine of ${isKeyId(whom) ? 'that queen' : whom}, for her to send work here:`, next(`  nectary accept ${print}${name === undefined ? '' : ` --name ${name}`}`), '');
  return { fresh, start: values['no-start'] !== true };
}

/** The queen its owner means, of those the node has. By its key in short it is known; by a name, it is the node's word, and is asked. */
async function queenIn(queens: Array<{ key: KeyId; name?: string }>, whom: string, yes: boolean | undefined): Promise<KeyId> {
  const short = whom.toLowerCase();
  const byKey = /^[0-9a-f]{6,12}$/.test(short) ? queens.filter(({ key }) => fingerprint(key).startsWith(short)) : [];
  const found = byKey.length > 0 ? byKey : queens.filter(({ name }) => name === whom);
  const listed = queens.map(({ key, name }) => `${name === undefined ? '' : `${printable(name)}, `}${fingerprint(key)}`).join('; ') || 'none';
  if (found.length !== 1) fail(`the node has ${found.length === 0 ? 'no' : 'more than one'} queen that --for ${whom} names. It has: ${listed}`);
  const { key } = found[0]!;
  if (byKey.length === 0) await sure(`${whom} is the queen with the key ${fingerprint(key)}, the node says. Is that what nectary connect printed on her machine?`, yes);
  return key;
}

function toolsWords(home: string, { program, usual, command }: Program): { name: string; words: string[] } {
  const name = usual ? 'nectary' : `nectary-${basename(home).replace(/[^\w-]/g, '')}`;
  return { name, words: ['mcp', 'add', name, '-s', 'user', ...(usual ? [] : ['-e', `NECTARY_HOME=${home}`]), '--', ...(command === null ? ['node', program] : [command]), 'bridge'] };
}

const toolsLine = (home: string, by: Program): string => ['claude', ...toolsWords(home, by).words].map(quoted).join(' ');

/** Has Claude Code start the bridge, and gives it the skills that go with it. What it had under that name stays: it may be another queen's. */
function addTools(home: string, by: Program): string {
  const tools = addServer(home, by);
  if (tools.startsWith('no Claude Code here')) return tools;
  try {
    const dir = claudeDir();
    return `${tools}\n  ${skillsLine(dir, putSkills(dir))}`;
  } catch (thrown) {
    // The tools work without them: a folder that cannot be written is said, and is no reason to stop.
    return `${tools}\n  its skills could not be put (${printable(thrown instanceof Error ? thrown.message : String(thrown))})`;
  }
}

function addServer(home: string, by: Program): string {
  const { name, words } = toolsWords(home, by);
  const { status, error, stdout, stderr } = spawnSync('claude', words, { encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'] });
  if (error !== undefined && (error as NodeJS.ErrnoException).code === 'ENOENT') return `no Claude Code here; for its tools, or those of another agent: ${toolsLine(home, by)}`;
  if (status === 0) return `Claude Code has the tools, as ${name}: sessions started from now on see them`;
  if (/already exists/i.test(`${stdout}${stderr}`)) return `Claude Code had tools called ${name} already, and they stay. For these in their place:\n    claude mcp remove ${name} -s user && ${toolsLine(home, by)}`;
  return `Claude Code did not take the tools (${printable(`${stderr}${stdout}`.trim().split('\n')[0] ?? '') || String(error?.message ?? status)}). By hand:\n    ${toolsLine(home, by)}`;
}

const quoted = (word: string): string => (/^[\w./:@%+=-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`);

/** How long an invitation is to be good for, as its flag says. */
export function validity(flag: string | undefined): number {
  const ms = flag === undefined ? DEFAULT_VALID_MS : validMs(flag);
  if (ms === null || ms > MAX_INVITATION_MS) fail(`--valid takes minutes, hours or days, 30 days at most: 30m, 8h, 3d; not ${flag}`);
  return ms;
}

export const secretNote = (ms: number): string => `a secret: whoever uses this line first gets in to the node. For one machine, good for ${duration(ms)}`;

/** The one word a command may take: a name for whoever is invited. */
export function nameIn(positionals: string[], command: string): string | undefined {
  const [name] = positionals;
  if (positionals.length > 1 || (name !== undefined && !NAME.test(name))) fail(`${command} [name]: one name, of letters, digits, ".", "_" and "-", 40 at most`);
  return name;
}

export async function invite(args: string[], home: string): Promise<void> {
  const { values, positionals } = parse(args, { node: { type: 'string' }, here: { type: 'boolean' }, valid: { type: 'string' }, 'take-back': { type: 'string' } });
  const dir = queenOf(home, values.here);
  const config = configOf(dir);
  if (values['take-back'] !== undefined) {
    if (positionals.length > 0 || !/^[0-9a-f]{4,64}$/.test(values['take-back'])) fail('nectary invite worker --take-back <id>: the one that nectary invite worker printed with the line');
    const back = takeBack(dir, values['take-back']) ?? fail(`no one invitation of this queen begins with ${values['take-back']}`);
    return say(
      back.changed ? `invitation ${back.id.slice(0, 8)} taken back: whoever uses it gets no job of yours` : `invitation ${back.id.slice(0, 8)} was used or taken back before: a machine that came by it and is not wanted is taken out of "workers" in ${join(dir, CONFIG)}`,
      ...(back.changed ? [`until its time is over it still lets one machine connect to ${readAddress(config.node).url}: whoever runs that node can end that, with nectary node take-back ${back.id.slice(0, 8)}`] : []),
    );
  }
  const name = nameIn(positionals, 'nectary invite worker');
  const forMs = validity(values.valid);
  const node = values.node ?? forOthers(home, config.node);
  const problem = urlProblem(node);
  if (problem !== null) fail(`--node: ${problem}`);
  const key = loadKey(join(dir, 'queen.key'), systemRandom);
  if (isLoopback(new URL(node).hostname)) {
    process.stderr.write(`${node} is this machine only: for another one, start the node with --listen <address of this machine>:7443, or give --node here\n`);
  }
  let line;
  try {
    line = await lendLine({ dir, key, node: config.node, shown: node, request: toBase64Url(systemRandom.bytes(16)), forMs, name });
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    process.stderr.write(`with no token for the node (${printable(why)}): whoever runs it has to let in the key that nectary join prints\n`);
    return say(`nectary join ${writeCode({ node, queen: key.id })}`);
  }
  process.stderr.write(`${secretNote(forMs)}; to take it back: nectary invite worker${values.here === true ? ' --here' : ''} --take-back ${line.id.slice(0, 8)}\n`);
  if (line.install !== null) process.stderr.write(`where Nectary is not installed, this does it too: ${line.install} ${line.code}\n`);
  say(`nectary join ${line.code}`);
}

/**
 * On a worker's machine: what the jobs that wait ask of it beyond its policy, and the owner's leave for one of them.
 * `--once` is for that job alone and widens nothing after it; `--always` is for every job of that queen from then on.
 * Which of the two is the decision, so neither is the default.
 */
export async function allow(args: string[], home: string): Promise<void> {
  const { values, positionals } = parse(args, { once: { type: 'boolean' }, always: { type: 'boolean' }, 'any-setup': { type: 'boolean' } });
  const { settings, policyFile, keyFile } = workerFiles(home);
  if (typeof settings.node !== 'string' || !existsSync(policyFile)) fail('this machine works for nobody yet: nectary connect <node> --for <queen>');
  const [word, ...more] = positionals;
  if (more.length > 0 || (word !== undefined && !/^[0-9a-f]{6,32}$/.test(word))) fail('nectary allow [<job>] --once|--always [--any-setup]: one job, by its id or the start of it, as nectary allow alone lists them');
  const policy = readJson(policyFile);
  const had = word === undefined ? [] : Object.keys((policy.grants ?? {}) as Json).filter((id) => id.startsWith(word));
  if (values.once === true && values.always !== true && had.length === 1) return say(`job ${had[0]!.slice(0, 8)} has that already, and it alone`);

  const queens = (policy.queens ?? {}) as Json;
  let asked: Ask[];
  try {
    asked = asksIn(await new HttpNodeLink({ url: settings.node, key: loadKey(keyFile, systemRandom) }).session.call({ method: 'GET', path: '/v1/asks' })).filter(({ queen }) => queens[queen] !== undefined);
  } catch (error) {
    fail(`${readAddress(settings.node).url}: ${printable(error instanceof Error ? error.message : String(error))}`);
  }
  const whose = (ask: Ask): string => `the queen ${ask.queen_name === undefined ? '' : `${ask.queen_name}, `}${fingerprint(ask.queen)}`;
  if (word === undefined) {
    if (asked.length === 0) return say('no job waits for more than this machine gives');
    return say(
      ...asked.map((ask) => `job ${ask.job_id.slice(0, 8)} of ${whose(ask)}, asks to ${wants(ask)}`),
      'For one of them:  nectary allow <job> --once    that job alone, and nothing after it',
      `                  nectary allow <job> --always  every job of that queen from now on${asked.some(({ image }) => image !== undefined) ? '; with an image, any public image she names' : ''}${asked.some(({ setup }) => setup !== undefined) ? '; with a setup, that setup and no other (with --any-setup: any she brings)' : ''}`,
      ...(asked.some(({ setup }) => setup !== undefined) ? ['A setup is shown whole by:  nectary allow <job>'] : []),
    );
  }
  const found = asked.filter(({ job_id }) => job_id.startsWith(word));
  if (found.length !== 1) fail(found.length > 1 ? `${word} is the start of more than one job: give more of it` : `no job ${word} waits for more than this machine gives: nectary allow lists those that do`);
  const ask = found[0]!;
  if (values.once === values.always) fail([`job ${ask.job_id.slice(0, 8)} of ${whose(ask)}, asks to ${wants(ask)}`, ...(ask.setup === undefined ? [] : ['Its setup, whole:', ...readable(ask.setup).map((line) => `  | ${line}`)]), 'Say for how long: --once, that job alone, or --always, every job of that queen from now on'].join('\n'));
  if (values['any-setup'] === true && (values.always !== true || ask.setup === undefined)) fail('--any-setup goes with --always, for a job that brings a setup: every setup of that queen is then run without being shown');
  const how = values.once === true ? 'once' : 'always';
  const anySetup = values['any-setup'] === true;
  try {
    writeJson(policyFile, withLeave(policy, ask, how, anySetup));
  } catch (error) {
    fail(`${policyFile}: ${error instanceof Error ? error.message : String(error)}`);
  }
  say(done(how === 'once' ? `job ${ask.job_id.slice(0, 8)} of ${whose(ask)}, may ${letWords(ask, how, anySetup)}: that job alone` : `every job of ${whose(ask)}, may ${letWords(ask, how, anySetup)}, from now on`), 'the worker takes it up by itself if it runs');
}

/**
 * By hand, what goes by itself for a worker that came by a code of this queen: for one that came by a code with
 * no token, by its key id, or to look now.
 */
export async function accept(args: string[], home: string): Promise<void> {
  const { values, positionals: words } = parse(args, { here: { type: 'boolean' }, name: { type: 'string' } });
  const bad = words.find((key) => !isKeyId(key) && !/^[0-9a-f]{6,12}$/.test(key));
  if (bad !== undefined) fail(`not a key id, nor the key in short that nectary connect printed on that machine: ${bad}`);
  if (values.name !== undefined && (words.length !== 1 || !NAME.test(values.name))) fail('--name: for one worker, of letters, digits, ".", "_" and "-", 40 at most');
  const dir = queenOf(home, values.here);
  const config = configOf(dir);
  const key = loadKey(join(dir, 'queen.key'), systemRandom);
  if (words.length > 0) {
    // In short, it is one of those that say at the node that they work for this queen: their word and the node's,
    // and the person who types it has seen that key on the machine itself.
    let offered: KeyId[] = [];
    if (words.some((word) => !isKeyId(word))) {
      try {
        offered = (await new HttpQueenLink({ url: config.node, key }).workers()).map(({ worker }) => worker).filter((worker) => isKeyId(worker));
      } catch (error) {
        fail(`${readAddress(config.node).url}: ${printable(error instanceof Error ? error.message : String(error))}`);
      }
    }
    const positionals = words.map((word) => {
      if (isKeyId(word)) return word;
      const found = offered.filter((worker) => fingerprint(worker).startsWith(word));
      if (found.length === 1) return found[0]!;
      return fail(found.length > 1 ? `${word} is the start of more than one key: give more of it` : `no worker with the key ${word} says at the node that it works for you. There: nectary connect <node> --for ${fingerprint(key.id)}, and it has to run`);
    });
    if (positionals.includes(key.id)) fail(`${key.id} is this queen's own key, not a worker's`);
    const local = isNodeHere(home, config.node);
    for (const worker of positionals) if (local) admit(home, 'worker', worker);
    saveConfig(dir, config.node, [...new Set([...config.workers, ...positionals])]);
    if (values.name !== undefined) nameWorker(dir, positionals[0]!, values.name);
    for (const worker of positionals) say(done(`accepted ${values.name === undefined ? '' : `${values.name}, `}worker ${fingerprint(worker)}: it gets your jobs from now on`));
    if (!local && words.some((word) => isKeyId(word))) say(`whoever runs ${readAddress(config.node).url} has to let it in too`);
    return say('nectary jobs workers shows it once it runs');
  }
  let came;
  try {
    came = await newcomers(dir, config.node, key);
  } catch (error) {
    fail(`${config.node}: ${printable(error instanceof Error ? error.message : String(error))}`);
  }
  for (const { worker } of came.filter((one) => !one.proven && !config.workers.includes(one.worker))) {
    say(`${printable(String(worker))} joined with a code this queen did not make herself; if you know that machine: nectary accept ${printable(String(worker))}`);
  }
  const fresh = take(dir, came.filter(({ proven }) => proven));
  if (fresh.length === 0) return say('no new machine has joined with an invitation of this queen');
  say(...fresh.map((one) => done(`accepted ${newWorkerWords(one)}`)), 'nectary jobs workers shows it once it runs');
}

/** A policy that lets nobody in: which queens this machine works for is its owner's to say. Half the machine for a job. */
export function firstPolicy(): Json {
  const os = ({ linux: 'linux', darwin: 'macos', win32: 'windows' } as Record<string, string>)[platform()];
  const cpu = ({ x64: 'amd64', arm64: 'arm64' } as Record<string, string>)[arch()];
  return {
    queens: {},
    adapters: [],
    images: [],
    resources: {
      cpu: Math.max(1, Math.floor(availableParallelism() / 2)),
      memory_mb: Math.max(512, Math.floor(totalmem() / 2 / 1024 / 1024)),
      ...(cpu === undefined ? {} : { arch: cpu }),
      ...(os === undefined ? {} : { os }),
    },
    egress: [],
    max_wall_s: 7200,
    max_out_bytes: 200 * 1024 * 1024,
    slots: 1,
    keep_idle_ms: 30 * 60 * 1000,
  };
}

interface Lent {
  kinds: string[];
  sandboxes: string[];
  agent_tools?: string[];
  images?: 'any';
}

const LENDING = {
  host: { type: 'boolean' },
  agent: { type: 'string', multiple: true },
  'any-command': { type: 'boolean' },
  auto: { type: 'boolean' },
  egress: { type: 'string', multiple: true },
  'open-page': { type: 'boolean' },
  'no-start': { type: 'boolean' },
} as const;

interface Lending {
  host?: boolean | undefined;
  agent?: string[] | undefined;
  'any-command'?: boolean | undefined;
  auto?: boolean | undefined;
  egress?: string[] | undefined;
  'open-page'?: boolean | undefined;
}

/** Where a worker of this home keeps its files, as it was last told. */
function workerFiles(home: string): { settingsFile: string; settings: Json; policyFile: string; keyFile: string } {
  const older = olderWorker(home);
  if (older !== null) fail(olderWords(older));
  const dir = join(home, 'worker');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const settingsFile = join(dir, 'worker.json');
  const settings = existsSync(settingsFile) ? readJson(settingsFile) : {};
  const policyFile = typeof settings.policy === 'string' ? settings.policy : join(dir, 'policy.json');
  takeUpPolicy(policyFile);
  return {
    settingsFile,
    settings,
    policyFile,
    keyFile: typeof settings.key === 'string' ? settings.key : join(dir, 'worker.key'),
  };
}

/**
 * Writes the worker's files: it works for that queen, through that node, and for the others it worked for before.
 * `fresh`: it is new here, so that nothing runs yet that would take them up.
 */
function lendTo(home: string, node: string, queen: KeyId, values: Lending): { fresh: boolean; key: ReturnType<typeof loadKey> } {
  const agents = values.agent ?? [];
  const unknown = agents.find((name) => !HOST_ADAPTERS.includes(name));
  if (unknown !== undefined) fail(`--agent: ${HOST_ADAPTERS.join(', ')}, not ${unknown}`);

  const { settingsFile, settings, policyFile, keyFile } = workerFiles(home);
  const fresh = !existsSync(policyFile);
  const policy = fresh ? firstPolicy() : readJson(policyFile);
  const queens = (policy.queens ?? {}) as Record<string, Lent>;
  const before = queens[queen];

  // The same queen again with nothing said, a new address of the node: what it was lent stays.
  const again = before !== undefined && values.host === undefined && agents.length === 0 && values['any-command'] === undefined;
  const lent = again ? before : lend(policy, before, { host: values.host === true, agents, anyCommand: values['any-command'] === true, auto: values.auto === true || policy.auto === true });
  const egress = values.egress ?? [];
  const next: Json = {
    ...policy,
    queens: { ...queens, [queen]: lent },
    adapters: [...new Set([...((policy.adapters as string[] | undefined) ?? []), ...agents])],
    ...(values.auto === true ? { auto: true } : {}),
    ...(egress.length === 0 || policy.egress === 'any' ? {} : { egress: egress.includes('any') ? 'any' : [...new Set([...((policy.egress as string[] | undefined) ?? []), ...egress])] }),
  };
  try {
    parsePolicy(next);
  } catch (error) {
    fail(`${policyFile}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const key = loadKey(keyFile, systemRandom);
  writeJson(policyFile, next);
  const page = values['open-page'] !== true || (settings['open-page'] !== undefined && settings['open-page'] !== 'off') ? {} : { 'open-page': OPEN_PAGE };
  if (settings.node !== node || Object.keys(page).length > 0) writeJson(settingsFile, { ...settings, node, ...page });

  say(
    aside(`worker ${key.id}`),
    done(`this machine works for the queen ${queen}`),
    `  jobs: ${lent.kinds.join(' and ')}; run ${lent.sandboxes.map((name) => (name === 'host' ? 'directly on this machine, as you' : 'in Docker')).join(' or ')}`,
    ...(lent.kinds.includes('agent') ? [`  agents: ${(next.adapters as string[]).join(', ')}, ${lent.agent_tools?.includes(ANY_COMMAND) === true ? 'with any command' : 'with no command but those in agent_tools'}`] : []),
    ...(next.auto === true ? [`  auto: every queen it works for gets what her jobs ask for, a Docker of its own too: this machine is in their hands`] : []),
    aside(`  limits and the rest: ${policyFile}`),
    ...(settings.node !== undefined && settings.node !== node ? [`  the node is now ${node}, before ${String(settings.node)}`] : []),
  );
  return { fresh, key };
}

/** A worker by a code. `start`: its owner did not say to only write the files. */
export async function joinQueen(args: string[], home: string): Promise<{ fresh: boolean; start: boolean }> {
  const { values, positionals } = parse(args, LENDING);
  if (positionals.length !== 1) fail('nectary join <code>: the one that nectary invite printed');
  const { node, queen, token, secret } = codeOf(positionals[0]!);
  if (queen === undefined) fail('this code is one of nectary invite queen, and takes only --here and --no-claude');
  const { fresh, key } = lendTo(home, node, queen, values);
  const { id } = key;
  const letIn = token === undefined ? false : await comeIn(new HttpNodeLink({ url: node, key }).session, token, secret === undefined ? undefined : proofOf(secret, id), 'nectary join');
  if (letIn && secret !== undefined) say(done('the node lets it in, and whoever invited you sends it work from now on'), '');
  else say(...(letIn ? [done('the node lets it in')] : []), '', 'On the machine of whoever invited you:', next(`  nectary accept ${id}`), '');
  return { fresh, start: values['no-start'] !== true };
}

/** True when one of the words is a code that connects whoever sends work: `join` then makes a queen, not a worker. */
export function isForQueen(words: string[]): boolean {
  return words.some((word) => {
    try {
      return readCode(word).queen === undefined;
    } catch {
      return false;
    }
  });
}

function codeOf(text: string): Invitation {
  try {
    return readCode(text);
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
}

/** Shows the node the token of the code. False when the node is of before and knows none: a person lets the key in. */
async function comeIn(session: HttpSession, token: string, proof: string | undefined, command: string): Promise<boolean> {
  try {
    await session.join(token, proof);
    return true;
  } catch (error) {
    if (error instanceof NectaryError && error.code === 'not_found') return false;
    const refused = error instanceof NectaryError && error.code === 'forbidden';
    fail(
      `\nthe key of this machine is made, but the node did not let it in: ${printable(error instanceof Error ? error.message : String(error))}\n` +
        (refused ? `with another code, run ${command} again` : 'when the node answers, run the same line again'),
    );
  }
}

function lend(policy: Json, before: Lent | undefined, asked: { host: boolean; agents: string[]; anyCommand: boolean; auto: boolean }): Lent {
  const docker = dockerProblem();
  if (docker !== null && !asked.host) {
    fail(`${docker}\nWithout Docker, jobs run directly on this machine, with all that you can do on it: if you trust that queen that far, add --host`);
  }
  const images = (policy.agent_images ?? {}) as Record<string, string[]>;
  const bare = asked.agents.find((name) => (images[name] ?? []).length === 0);
  if (bare !== undefined && !asked.host) {
    fail(`${bare} would run directly on this machine, with your login: if you trust that queen that far, add --host. For Docker see docs/agent-image.md`);
  }
  const loose = asked.agents.find((name) => name !== 'claude');
  // With auto every agent may run any command already.
  if (loose !== undefined && !asked.anyCommand && !asked.auto) fail(`${loose} runs any command it wants and cannot be limited: add --any-command to allow it`);
  const tools = asked.anyCommand ? [ANY_COMMAND] : before?.agent_tools;
  return {
    kinds: ['command', ...(asked.agents.length > 0 ? ['agent'] : [])],
    sandboxes: [...(docker === null ? ['docker'] : []), ...(asked.host ? ['host'] : [])],
    ...(tools === undefined ? {} : { agent_tools: tools }),
    ...(before?.images === undefined ? {} : { images: before.images }),
  };
}
