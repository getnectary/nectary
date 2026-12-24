// Setting up with no file edited or copied by hand, for people who trust each other. One line for each machine:
//
//   nectary connect <node> [name]                 whoever sends work, a project: it asks, and a person at the node lets it in
//   nectary connect <node> [name] --for <queen>   a machine that lends itself to that one: let in the same way
//   nectary accept <key>                          where work is sent from: that donor gets its jobs
//
// And with nobody at the node to say yes, a code that does it by itself:
//
//   nectary invite queen [name]  where the node runs: the line for one machine that is to send work, a project
//   nectary invite donor [name]  on that one: the line for one machine that is to work for this project
//   nectary join <code>          on the machine invited, with either line: the code says which it is. For a queen,
//                                a key and in to the node; for a donor, its key and its policy, and in to the node
//
// `nectary init` makes a queen with no code, for a project on the machine of the node.
//
// Two things that are not one. The node gives access, by the token of a code or because a person said so: that is
// all it can give. Who works for whom is between the project and the donor, and goes in the code from one to the
// other: the donor learns from it whom to obey, and the project knows who held it by a proof the node cannot make
// up. So a node that was broken into has no donor to put in, and no job to give.
//
// A running node, donor or bridge takes the edited files up by itself.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { arch, availableParallelism, platform, totalmem } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs, type ParseArgsConfig } from 'node:util';
import { duration, HttpProjectLink, printable } from '../bridge/index.ts';
import { ANY_COMMAND, dockerProblem, HttpNodeLink, type HttpSession, mayComeFrom, parsePolicy, readAddress, shownAt } from '../donor/index.ts';
import { invitationId, isLoopback, MAX_INVITATION_MS, NAME, setupId, type Role } from '../node/index.ts';
import { fingerprint, isKeyId, MAX_SETUP_CHARS, NectaryError, toBase64Url, type KeyId } from '../protocol/index.ts';
import { systemClock, systemRandom } from '../runtime/index.ts';
import { changeAdmitted } from './admitted.ts';
import { fail, loadKey, writeJson } from './common.ts';
import { HOST_ADAPTERS } from './donor.ts';
import { DEFAULT_VALID_MS, proofOf, readCode, secretFor, urlProblem, validMs, writeCode, type Invitation } from './invitation.ts';
import { nameDonor, newcomers, newDonorWords, noteGiven, take, takeBack } from './joined.ts';
import { accessOf } from './node-page.ts';
import { CONFIG, DEFAULT_DIR, prepareDir, readConfig, saveConfig } from './project-dir.ts';

const DEFAULT_NODE = 'http://127.0.0.1:7070';

type Json = Record<string, unknown>;

function readJson(path: string): Json {
  try {
    const raw: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('not an object');
    return raw as Json;
  } catch (error) {
    fail(`${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function parse<T extends NonNullable<ParseArgsConfig['options']>>(args: string[], options: T) {
  try {
    return parseArgs({ args, options, strict: true, allowPositionals: true });
  } catch (error) {
    fail((error instanceof Error ? error.message : String(error)).replaceAll('\n', ' '));
  }
}

const say = (...lines: string[]): void => void process.stdout.write(`${lines.join('\n')}\n`);

/** The project every folder with none of its own works as. */
export const sharedProject = (home: string): string => join(home, 'project');

/** For `bridge` and `jobs`: this folder's own project if it has one, else the shared one if there is one. */
export function projectDirFor(home: string, cwd: string): string {
  const own = join(cwd, DEFAULT_DIR);
  if (existsSync(join(own, CONFIG))) return own;
  const shared = sharedProject(home);
  return existsSync(join(shared, CONFIG)) ? shared : own;
}

const projectOf = (home: string, here: boolean | undefined): string => (here === true ? resolve(DEFAULT_DIR) : sharedProject(home));

function configOf(dir: string): { node: string; donors: string[] } {
  return readConfig(dir) ?? fail(`${dir} is no project yet: nectary join <code>, with the line of nectary invite queen, or nectary init on the machine of the node${dir === resolve(DEFAULT_DIR) ? '; with --here' : ''}`);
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
function isNodeHere(home: string, address: string): boolean {
  const { url } = readAddress(address);
  const known = publicUrl(home);
  if (known !== undefined && url === readAddress(known).url) return true;
  const { hostname, port } = new URL(url);
  const local = localUrl(home);
  return isLoopback(hostname) && (local === undefined || new URL(local).port === port);
}

/** Adds a key to those the node here lets in. */
function admit(home: string, role: Role, key: KeyId, name?: string): void {
  const dir = join(home, 'node');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const named = nodeSettings(home).admitted;
  const file = typeof named === 'string' ? named : join(dir, 'admitted.json');
  try {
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
}

const KEPT = (dir: string, here: boolean | undefined): string => `kept in ${dir}, ${here === true ? 'for this folder only' : 'for every folder that has none of its own'}`;

export function init(args: string[], home: string, by: Program): void {
  const { values, positionals } = parse(args, { node: { type: 'string' }, here: { type: 'boolean' } });
  if (positionals.length > 0) fail('nectary init takes no words, only --node <url> and --here; with a code: nectary join <code>');
  const dir = projectOf(home, values.here);
  const before = readConfig(dir);
  const node = values.node ?? before?.node ?? localUrl(home) ?? DEFAULT_NODE;
  const problem = urlProblem(node);
  if (problem !== null) fail(`--node: ${problem}`);
  prepareDir(dir);
  const { id } = loadKey(join(dir, 'project.key'), systemRandom);
  saveConfig(dir, node, before?.donors ?? []);
  const local = isNodeHere(home, node);
  if (local) admit(home, 'project', id);
  say(
    `project ${id}`,
    `${KEPT(dir, values.here)}; its node: ${node}`,
    ...(local ? [existsSync(join(home, 'node', 'node.json')) ? 'the node of this machine lets it in' : 'nectary node, started here, lets it in'] : ['that node has to let it in: nectary invite queen, there, prints a line that does it all']),
    '',
    ...(local ? ['The node, if it does not run:    nectary node'] : []),
    `A code for a machine to join:    nectary invite donor${values.here === true ? ' --here' : ''}`,
    `The tools in Claude Code:        ${toolsLine(home, by)}`,
  );
}

/** Whoever sends work, on the node its code names: a key for it, let in, and the tools in its agent. */
export async function joinNode(args: string[], home: string, by: Program): Promise<void> {
  const { values, positionals } = parse(args, { here: { type: 'boolean' }, 'no-claude': { type: 'boolean' } });
  if (positionals.length !== 1) fail('nectary join <code>: the one that nectary invite printed');
  const { node, project, token } = codeOf(positionals[0]!);
  if (project !== undefined || token === undefined) fail('this code is not one of nectary invite queen');
  const dir = projectOf(home, values.here);
  const before = readConfig(dir);
  prepareDir(dir);
  const key = loadKey(join(dir, 'project.key'), systemRandom);
  if (!(await comeIn(new HttpProjectLink({ url: node, key }).session, token, undefined, 'nectary join'))) fail(`${readAddress(node).url} is no node, or one of a version that knows no codes`);
  saveConfig(dir, node, before?.donors ?? []);
  say(
    `connected to ${readAddress(node).url}`,
    `  as ${key.id}, ${KEPT(dir, values.here)}`,
    ...(before !== null && before.node !== node ? [`  the node is now this one, before ${before.node}: jobs that were open there stay there`] : []),
    `  ${values['no-claude'] === true ? `the tools in Claude Code: ${toolsLine(home, by)}` : addTools(home, by)}`,
    '',
    `A machine to work for you:   nectary invite donor${values.here === true ? ' --here' : ''} <name>`,
    'and run there the line it prints.',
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
      if (error.details.invited_only === true) fail('this node lets in by invitation only: ask whoever runs it for the line of nectary invite queen, or the queen you are to work for for that of nectary invite donor');
      if (!told) process.stderr.write(`asked to be let in as ${as}, key ${print}. On the machine of the node: its page (nectary node page), or  nectary node let-in ${print}\nwaiting...\n`);
      if (systemClock.nowMs() >= until) fail(`not let in within ${duration(waitMs)}. The same line again goes on asking`);
      await new Promise<void>((resolve) => void systemClock.after(ASK_EVERY_MS, resolve));
    }
  }
}

const CONNECT = 'nectary connect <node> [name]: the address of the node, such as 192.168.1.5; with --for <queen>, this machine works for that queen';

/**
 * This machine on a node, with no code: as whoever sends work, or with --for as a donor of one that does. It asks, and
 * a person at the node lets it in. A donor then says whom it works for, and that queen accepts it on her machine: the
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
    const lending = (['host', 'agent', 'any-command', 'egress', 'no-start'] as const).find((flag) => values[flag] !== undefined);
    if (lending !== undefined) fail(`--${lending} is of a machine that lends itself: say whom it works for, with --for <queen>`);
  } else if (values.here !== undefined || values['no-claude'] !== undefined) fail('--here and --no-claude are of a machine that sends work, and --for of one that lends itself');
  else if (!isKeyId(whom) && !NAME.test(whom)) fail('--for <queen>: its name, or the key that nectary connect printed on its machine');

  const node = await met(where, values.yes);
  const asks = name === undefined ? {} : { name };
  if (whom === undefined) {
    const dir = projectOf(home, values.here);
    const before = readConfig(dir);
    prepareDir(dir);
    const key = loadKey(join(dir, 'project.key'), systemRandom);
    const print = fingerprint(key.id);
    // Whoever writes the files of the node here runs it: there is nobody else to ask.
    if (isNodeHere(home, node)) admit(home, 'project', key.id, name);
    const link = new HttpProjectLink({ url: node, key, asks });
    await letIn(async () => void (await link.workers()), `a queen${name === undefined ? '' : ` called ${name}`}`, print, waitMs);
    saveConfig(dir, node, before?.donors ?? []);
    say(
      `connected to ${readAddress(node).url}`,
      `  as queen ${name === undefined ? '' : `${name}, `}${print}, ${KEPT(dir, values.here)}`,
      ...(before !== null && before.node !== node ? [`  the node is now this one, before ${before.node}: jobs that were open there stay there`] : []),
      `  ${values['no-claude'] === true ? `the tools in Claude Code: ${toolsLine(home, by)}` : addTools(home, by)}`,
      '',
      'A machine to work for you. There:',
      `  nectary connect ${where} <name> --for ${print}`,
    );
    return null;
  }

  const key = loadKey(donorFiles(home).keyFile, systemRandom);
  const print = fingerprint(key.id);
  if (isNodeHere(home, node)) admit(home, 'donor', key.id, name);
  const link = new HttpNodeLink({ url: node, key, asks: { ...asks, for: isKeyId(whom) ? fingerprint(whom) : whom } });
  let queens: Array<{ key: KeyId; name?: string }> = [];
  await letIn(
    async () => {
      const told = await link.session.call({ method: 'GET', path: '/v1/queens' });
      queens = Array.isArray(told) ? told.filter((one): one is { key: KeyId; name?: string } => isKeyId((one as { key?: unknown } | null)?.key)) : [];
    },
    `a donor${name === undefined ? '' : ` called ${name}`}`,
    print,
    waitMs,
  );
  const project = isKeyId(whom) ? whom : queenIn(queens, whom, values.yes);
  const { fresh } = lendTo(home, node, await project, values);
  say('the node lets it in', '', `On the machine of ${isKeyId(whom) ? 'that queen' : whom}, for it to send work here:`, `  nectary accept ${print}${name === undefined ? '' : ` --name ${name}`}`, '');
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
  if (byKey.length === 0) await sure(`${whom} is the queen with the key ${fingerprint(key)}, the node says. Is that what nectary connect printed on its machine?`, yes);
  return key;
}

function toolsWords(home: string, { program, usual }: Program): { name: string; words: string[] } {
  const name = usual ? 'nectary' : `nectary-${basename(home).replace(/[^\w-]/g, '')}`;
  return { name, words: ['mcp', 'add', name, '-s', 'user', ...(usual ? [] : ['-e', `NECTARY_HOME=${home}`]), '--', 'node', program, 'bridge'] };
}

const toolsLine = (home: string, by: Program): string => ['claude', ...toolsWords(home, by).words].map(quoted).join(' ');

/** Has Claude Code start the bridge. What it had under that name stays: it may be another project's. */
function addTools(home: string, by: Program): string {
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
  const dir = projectOf(home, values.here);
  const config = configOf(dir);
  if (values['take-back'] !== undefined) {
    if (positionals.length > 0 || !/^[0-9a-f]{4,64}$/.test(values['take-back'])) fail('nectary invite donor --take-back <id>: the one that nectary invite donor printed with the line');
    const back = takeBack(dir, values['take-back']) ?? fail(`no one invitation of this project begins with ${values['take-back']}`);
    return say(
      back.changed ? `invitation ${back.id.slice(0, 8)} taken back: whoever uses it gets no job of yours` : `invitation ${back.id.slice(0, 8)} was used or taken back before: a machine that came by it and is not wanted is taken out of "donors" in ${join(dir, CONFIG)}`,
      ...(back.changed ? [`until its time is over it still lets one machine connect to ${readAddress(config.node).url}: whoever runs that node can end that, with nectary node take-back ${back.id.slice(0, 8)}`] : []),
    );
  }
  const name = nameIn(positionals, 'nectary invite donor');
  const forMs = validity(values.valid);
  // The project may reach a node on its own machine by an address nobody else can use.
  const node = values.node ?? (isNodeHere(home, config.node) ? publicUrl(home) : undefined) ?? config.node;
  const problem = urlProblem(node);
  if (problem !== null) fail(`--node: ${problem}`);
  const key = loadKey(join(dir, 'project.key'), systemRandom);
  if (isLoopback(new URL(node).hostname)) {
    process.stderr.write(`${node} is this machine only: for another one, start the node with --listen <address of this machine>:7443, or give --node here\n`);
  }
  // Made here, so that the node knows its hash only.
  const token = toBase64Url(systemRandom.bytes(32));
  const id = invitationId(token);
  try {
    // Before the node: one it gave and nobody noted would let in a donor that is never looked for.
    noteGiven(dir, { id, until_ms: systemClock.nowMs() + forMs, ...(name === undefined ? {} : { name }) });
    await new HttpProjectLink({ url: config.node, key }).invite(id, forMs, name);
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    process.stderr.write(`with no token for the node (${printable(why)}): whoever runs it has to let in the key that nectary join prints\n`);
    return say(`nectary join ${writeCode({ node, project: key.id })}`);
  }
  process.stderr.write(`${secretNote(forMs)}; to take it back: nectary invite donor${values.here === true ? ' --here' : ''} --take-back ${id.slice(0, 8)}\n`);
  say(`nectary join ${writeCode({ node, project: key.id, token, secret: secretFor(key, id) })}`);
}

/** How many jobs a donor keeps a leave of their own for: the oldest go first, and by then they are long done. */
const GRANTS_KEPT = 32;

interface Asked {
  job_id: string;
  project: KeyId;
  hosts: string[];
  image?: string;
  /** The setup the job brings, whole: its owner reads it before saying yes. */
  setup?: string;
  queen?: string;
}

/** What the node says the waiting jobs ask of this donor: its word, so every part is checked for its shape before it is shown or kept. */
function askedOf(told: unknown): Asked[] {
  if (!Array.isArray(told)) return [];
  return told.flatMap((one: Partial<Asked> | null): Asked[] => {
    if (one === null || typeof one.job_id !== 'string' || !/^[0-9a-f]{32}$/.test(one.job_id) || !isKeyId(one.project) || !Array.isArray(one.hosts)) return [];
    if (one.hosts.some((host) => typeof host !== 'string' || !/^[a-z0-9.-]{1,253}$/.test(host))) return [];
    if (one.image !== undefined && (typeof one.image !== 'string' || !/^[A-Za-z0-9._:/@-]{1,512}$/.test(one.image))) return [];
    if (one.setup !== undefined && (typeof one.setup !== 'string' || one.setup === '' || one.setup.length > MAX_SETUP_CHARS)) return [];
    const queen = typeof one.queen === 'string' && NAME.test(one.queen) ? one.queen : undefined;
    return [{ job_id: one.job_id, project: one.project, hosts: one.hosts, ...(one.image === undefined ? {} : { image: one.image }), ...(one.setup === undefined ? {} : { setup: one.setup }), ...(queen === undefined ? {} : { queen }) }];
  });
}

const wants = ({ hosts, image, setup }: Asked): string =>
  [...(hosts.length === 0 ? [] : [`reach ${hosts.join(', ')}`]), ...(image === undefined ? [] : [`run in the image ${image}`]), ...(setup === undefined ? [] : [`have a setup of ${setup.split('\n').length} line(s) run over its image, with the rights to install`])].join(', and ');

/** A setup as its owner reads it: every line of it, and nothing that would move the cursor or hide a part. */
const shown = (setup: string): string[] => ['Its setup, whole:', ...setup.split('\n').map((line) => `  | ${printable(line.replaceAll('\t', '    '))}`)];

/**
 * On a donor's machine: what the jobs that wait ask of it beyond its policy, and the owner's leave for one of them.
 * `--once` is for that job alone and widens nothing after it; `--always` is for every job of that queen from then on.
 * Which of the two is the decision, so neither is the default.
 */
export async function allow(args: string[], home: string): Promise<void> {
  const { values, positionals } = parse(args, { once: { type: 'boolean' }, always: { type: 'boolean' }, 'any-setup': { type: 'boolean' } });
  const { settings, policyFile, keyFile } = donorFiles(home);
  if (typeof settings.node !== 'string' || !existsSync(policyFile)) fail('this machine lends itself to nobody yet: nectary connect <node> --for <queen>');
  const [word, ...more] = positionals;
  if (more.length > 0 || (word !== undefined && !/^[0-9a-f]{6,32}$/.test(word))) fail('nectary allow [<job>] --once|--always [--any-setup]: one job, by its id or the start of it, as nectary allow alone lists them');
  const policy = readJson(policyFile);
  const grants = (policy.grants ?? {}) as Record<string, { project: string; egress?: string[]; image?: string; setup?: string }>;
  const projects = (policy.projects ?? {}) as Record<string, Lent & { egress?: 'any' | string[]; images?: 'any'; setups?: 'any' | string[] }>;
  const had = word === undefined ? [] : Object.keys(grants).filter((id) => id.startsWith(word));
  if (values.once === true && values.always !== true && had.length === 1) return say(`job ${had[0]!.slice(0, 8)} has that already, and it alone`);

  let asked: Asked[];
  try {
    asked = askedOf(await new HttpNodeLink({ url: settings.node, key: loadKey(keyFile, systemRandom) }).session.call({ method: 'GET', path: '/v1/asks' })).filter(({ project }) => projects[project] !== undefined);
  } catch (error) {
    fail(`${readAddress(settings.node).url}: ${printable(error instanceof Error ? error.message : String(error))}`);
  }
  const whose = (ask: Asked): string => `the queen ${ask.queen === undefined ? '' : `${ask.queen}, `}${fingerprint(ask.project)}`;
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
  if (values.once === values.always) fail([`job ${ask.job_id.slice(0, 8)} of ${whose(ask)}, asks to ${wants(ask)}`, ...(ask.setup === undefined ? [] : shown(ask.setup)), 'Say for how long: --once, that job alone, or --always, every job of that queen from now on'].join('\n'));
  if (values['any-setup'] === true && (values.always !== true || ask.setup === undefined)) fail('--any-setup goes with --always, for a job that brings a setup: every setup of that queen is then run without being shown');
  if (ask.image !== undefined && !mayComeFrom(ask.image, policy as { image_registries?: string[] })) fail(`${ask.image}: this machine pulls no image from there; the registries it does are in image_registries of ${policyFile}`);

  const lent = projects[ask.project]!;
  const reach = lent.egress === 'any' ? 'any' : [...new Set([...(lent.egress ?? []), ...ask.hosts])];
  const setups = ask.setup === undefined ? undefined : lent.setups === 'any' || values['any-setup'] === true ? 'any' : [...new Set([...(lent.setups ?? []), setupId(ask.setup)])];
  const next: Json =
    values.once === true
      ? { ...policy, grants: Object.fromEntries([...Object.entries(grants), [ask.job_id, { project: ask.project, ...(ask.hosts.length === 0 ? {} : { egress: ask.hosts }), ...(ask.image === undefined ? {} : { image: ask.image }), ...(ask.setup === undefined ? {} : { setup: setupId(ask.setup) }) }] as const].slice(-GRANTS_KEPT)) }
      : { ...policy, projects: { ...projects, [ask.project]: { ...lent, ...(ask.hosts.length === 0 ? {} : { egress: reach }), ...(ask.image === undefined ? {} : { images: 'any' }), ...(ask.setup === undefined ? {} : { setups }) } } };
  try {
    parsePolicy(next);
  } catch (error) {
    fail(`${policyFile}: ${error instanceof Error ? error.message : String(error)}`);
  }
  writeJson(policyFile, next);
  say(
    values.once === true
      ? `job ${ask.job_id.slice(0, 8)} of ${whose(ask)}, may ${wants(ask)}: that job alone`
      : `every job of ${whose(ask)}, may ${[...(ask.hosts.length === 0 ? [] : [`reach ${ask.hosts.join(', ')}`]), ...(ask.image === undefined ? [] : ['run in any public image she names']), ...(ask.setup === undefined ? [] : [setups === 'any' ? 'have any setup she brings run' : 'have that setup run, and no other'])].join(', and ')}, from now on`,
    'the donor takes it up by itself if it runs',
  );
}

/**
 * By hand, what goes by itself for a donor that came by a code of this project: for one that came by a code with
 * no token, by its key id, or to look now.
 */
export async function accept(args: string[], home: string): Promise<void> {
  const { values, positionals: words } = parse(args, { here: { type: 'boolean' }, name: { type: 'string' } });
  const bad = words.find((key) => !isKeyId(key) && !/^[0-9a-f]{6,12}$/.test(key));
  if (bad !== undefined) fail(`not a key id, nor the key in short that nectary connect printed on that machine: ${bad}`);
  if (values.name !== undefined && (words.length !== 1 || !NAME.test(values.name))) fail('--name: for one donor, of letters, digits, ".", "_" and "-", 40 at most');
  const dir = projectOf(home, values.here);
  const config = configOf(dir);
  const key = loadKey(join(dir, 'project.key'), systemRandom);
  if (words.length > 0) {
    // In short, it is one of those that say at the node that they work for this project: their word and the node's,
    // and the person who types it has seen that key on the machine itself.
    let offered: KeyId[] = [];
    if (words.some((word) => !isKeyId(word))) {
      try {
        offered = (await new HttpProjectLink({ url: config.node, key }).workers()).map(({ donor }) => donor).filter((donor) => isKeyId(donor));
      } catch (error) {
        fail(`${readAddress(config.node).url}: ${printable(error instanceof Error ? error.message : String(error))}`);
      }
    }
    const positionals = words.map((word) => {
      if (isKeyId(word)) return word;
      const found = offered.filter((donor) => fingerprint(donor).startsWith(word));
      if (found.length === 1) return found[0]!;
      return fail(found.length > 1 ? `${word} is the start of more than one key: give more of it` : `no donor with the key ${word} says at the node that it works for you. There: nectary connect <node> --for ${fingerprint(key.id)}, and it has to run`);
    });
    if (positionals.includes(key.id)) fail(`${key.id} is this project's own key, not a donor's`);
    const local = isNodeHere(home, config.node);
    for (const donor of positionals) if (local) admit(home, 'donor', donor);
    saveConfig(dir, config.node, [...new Set([...config.donors, ...positionals])]);
    if (values.name !== undefined) nameDonor(dir, positionals[0]!, values.name);
    for (const donor of positionals) say(`accepted ${values.name === undefined ? '' : `${values.name}, `}donor ${fingerprint(donor)}: it gets your jobs from now on`);
    if (!local && words.some((word) => isKeyId(word))) say(`whoever runs ${readAddress(config.node).url} has to let it in too`);
    return say('nectary jobs workers shows it once it runs');
  }
  let came;
  try {
    came = await newcomers(dir, config.node, key);
  } catch (error) {
    fail(`${config.node}: ${printable(error instanceof Error ? error.message : String(error))}`);
  }
  for (const { donor } of came.filter((one) => !one.proven && !config.donors.includes(one.donor))) {
    say(`${printable(String(donor))} joined with a code this project did not make itself; if you know that machine: nectary accept ${printable(String(donor))}`);
  }
  const fresh = take(dir, came.filter(({ proven }) => proven));
  if (fresh.length === 0) return say('no new machine has joined with an invitation of this project');
  say(...fresh.map((one) => `accepted ${newDonorWords(one)}`), 'nectary jobs workers shows it once it runs');
}

/** A policy that lets nobody in: which projects this machine works for is its owner's to say. Half the machine for a job. */
export function firstPolicy(): Json {
  const os = ({ linux: 'linux', darwin: 'macos', win32: 'windows' } as Record<string, string>)[platform()];
  const cpu = ({ x64: 'amd64', arm64: 'arm64' } as Record<string, string>)[arch()];
  return {
    projects: {},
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
  egress: { type: 'string', multiple: true },
  'no-start': { type: 'boolean' },
} as const;

interface Lending {
  host?: boolean | undefined;
  agent?: string[] | undefined;
  'any-command'?: boolean | undefined;
  egress?: string[] | undefined;
}

/** Where a donor of this home keeps its files, as it was last told. */
function donorFiles(home: string): { settingsFile: string; settings: Json; policyFile: string; keyFile: string } {
  const dir = join(home, 'donor');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const settingsFile = join(dir, 'donor.json');
  const settings = existsSync(settingsFile) ? readJson(settingsFile) : {};
  return {
    settingsFile,
    settings,
    policyFile: typeof settings.policy === 'string' ? settings.policy : join(dir, 'policy.json'),
    keyFile: typeof settings.key === 'string' ? settings.key : join(dir, 'donor.key'),
  };
}

/**
 * Writes the donor's files: it works for that project, through that node, and for the others it worked for before.
 * `fresh`: it is new here, so that nothing runs yet that would take them up.
 */
function lendTo(home: string, node: string, project: KeyId, values: Lending): { fresh: boolean; key: ReturnType<typeof loadKey> } {
  const agents = values.agent ?? [];
  const unknown = agents.find((name) => !HOST_ADAPTERS.includes(name));
  if (unknown !== undefined) fail(`--agent: ${HOST_ADAPTERS.join(', ')}, not ${unknown}`);

  const { settingsFile, settings, policyFile, keyFile } = donorFiles(home);
  const fresh = !existsSync(policyFile);
  const policy = fresh ? firstPolicy() : readJson(policyFile);
  const projects = (policy.projects ?? {}) as Record<string, Lent>;
  const before = projects[project];

  // The same project again with nothing said, a new address of the node: what it was lent stays.
  const again = before !== undefined && values.host === undefined && agents.length === 0 && values['any-command'] === undefined;
  const lent = again ? before : lend(policy, before, { host: values.host === true, agents, anyCommand: values['any-command'] === true });
  const egress = values.egress ?? [];
  const next: Json = {
    ...policy,
    projects: { ...projects, [project]: lent },
    adapters: [...new Set([...((policy.adapters as string[] | undefined) ?? []), ...agents])],
    ...(egress.length === 0 || policy.egress === 'any' ? {} : { egress: egress.includes('any') ? 'any' : [...new Set([...((policy.egress as string[] | undefined) ?? []), ...egress])] }),
  };
  try {
    parsePolicy(next);
  } catch (error) {
    fail(`${policyFile}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const key = loadKey(keyFile, systemRandom);
  writeJson(policyFile, next);
  if (settings.node !== node) writeJson(settingsFile, { ...settings, node });

  say(
    `donor ${key.id}`,
    `lends this machine to ${project}`,
    `  jobs: ${lent.kinds.join(' and ')}; run ${lent.sandboxes.map((name) => (name === 'host' ? 'directly on this machine, as you' : 'in Docker')).join(' or ')}`,
    ...(lent.kinds.includes('agent') ? [`  agents: ${(next.adapters as string[]).join(', ')}, ${lent.agent_tools?.includes(ANY_COMMAND) === true ? 'with any command' : 'with no command but those in agent_tools'}`] : []),
    `  limits and the rest: ${policyFile}`,
    ...(settings.node !== undefined && settings.node !== node ? [`  the node is now ${node}, before ${String(settings.node)}: a donor that runs has to be started again`] : []),
  );
  return { fresh, key };
}

/** A donor by a code. `start`: its owner did not say to only write the files. */
export async function joinProject(args: string[], home: string): Promise<{ fresh: boolean; start: boolean }> {
  const { values, positionals } = parse(args, LENDING);
  if (positionals.length !== 1) fail('nectary join <code>: the one that nectary invite printed');
  const { node, project, token, secret } = codeOf(positionals[0]!);
  if (project === undefined) fail('this code is one of nectary invite queen, and takes only --here and --no-claude');
  const { fresh, key } = lendTo(home, node, project, values);
  const { id } = key;
  const letIn = token === undefined ? false : await comeIn(new HttpNodeLink({ url: node, key }).session, token, secret === undefined ? undefined : proofOf(secret, id), 'nectary join');
  if (letIn && secret !== undefined) say('the node lets it in, and whoever invited you sends it work from now on', '');
  else say(...(letIn ? ['the node lets it in'] : []), '', 'On the machine of whoever invited you:', `  nectary accept ${id}`, '');
  return { fresh, start: values['no-start'] !== true };
}

/** True when one of the words is a code that connects whoever sends work: `join` then makes a queen, not a donor. */
export function isForQueen(words: string[]): boolean {
  return words.some((word) => {
    try {
      return readCode(word).project === undefined;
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

function lend(policy: Json, before: Lent | undefined, asked: { host: boolean; agents: string[]; anyCommand: boolean }): Lent {
  const docker = dockerProblem();
  if (docker !== null && !asked.host) {
    fail(`${docker}\nWithout Docker, jobs run directly on this machine, with all that you can do on it: if you trust the project that far, add --host`);
  }
  const images = (policy.agent_images ?? {}) as Record<string, string[]>;
  const bare = asked.agents.find((name) => (images[name] ?? []).length === 0);
  if (bare !== undefined && !asked.host) {
    fail(`${bare} would run directly on this machine, with your login: if you trust the project that far, add --host. For Docker see docs/agent-image.md`);
  }
  const loose = asked.agents.find((name) => name !== 'claude');
  if (loose !== undefined && !asked.anyCommand) fail(`${loose} runs any command it wants and cannot be limited: add --any-command to allow it`);
  const tools = asked.anyCommand ? [ANY_COMMAND] : before?.agent_tools;
  return {
    kinds: ['command', ...(asked.agents.length > 0 ? ['agent'] : [])],
    sandboxes: [...(docker === null ? ['docker'] : []), ...(asked.host ? ['host'] : [])],
    ...(tools === undefined ? {} : { agent_tools: tools }),
    ...(before?.images === undefined ? {} : { images: before.images }),
  };
}
