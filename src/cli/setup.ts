// Setting up with no file edited by hand, for people who trust each other:
//
//   nectary init                 a project's key, and where its node is
//   nectary invite               a code that says to a donor: this node, this project
//   nectary join <code>          on the machine that lends itself: its key and its policy
//   nectary accept <key id>      lets that donor in, to the node of this machine and to the project
//
// The code is no secret and lets nobody in by itself: it holds a URL and a public key. A donor is in when
// the project's owner has typed the key id that machine printed, and a project when the donor's owner has
// given its code. Each side is told by a person, never by the node.
//
// A running node, donor or bridge takes the edited files up by itself.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { arch, availableParallelism, platform, totalmem } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { parseArgs, type ParseArgsConfig } from 'node:util';
import { ANY_COMMAND, dockerProblem, parsePolicy } from '../donor/index.ts';
import { isLoopback } from '../node/index.ts';
import { isKeyId, type KeyId } from '../protocol/index.ts';
import { systemRandom } from '../runtime/index.ts';
import { fail, loadKey } from './common.ts';
import { HOST_ADAPTERS } from './donor.ts';
import { parseAdmitted } from './node.ts';
import { CONFIG, DEFAULT_DIR, prepareDir, readConfig, saveConfig } from './project.ts';

const DEFAULT_NODE = 'http://127.0.0.1:7070';
const CODE = 'nectary1.';

export interface Invitation {
  node: string;
  project: KeyId;
}

export function writeCode({ node, project }: Invitation): string {
  return CODE + Buffer.from(JSON.stringify({ node, project })).toString('base64url');
}

/** Throws with the reason when it is not a whole code. */
export function readCode(code: string): Invitation {
  if (!code.startsWith(CODE)) throw new Error(`not an invitation: it starts with ${CODE}`);
  let raw: { node?: unknown; project?: unknown } | null;
  try {
    raw = JSON.parse(Buffer.from(code.slice(CODE.length), 'base64url').toString('utf8')) as typeof raw;
  } catch {
    throw new Error('the invitation is cut or changed: copy it whole');
  }
  if (typeof raw?.node !== 'string' || typeof raw.project !== 'string' || !isKeyId(raw.project)) throw new Error('the invitation is cut or changed: copy it whole');
  const problem = urlProblem(raw.node);
  if (problem !== null) throw new Error(`the invitation names a node that cannot be used: ${problem}`);
  return { node: raw.node, project: raw.project };
}

function urlProblem(text: string): string | null {
  if (!URL.canParse(text)) return `not a URL: ${text}`;
  const url = new URL(text);
  if (url.protocol === 'https:') return null;
  if (url.protocol === 'http:' && isLoopback(url.hostname)) return null;
  return `${text}: https only, but for a node on this same machine`;
}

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

/** Whole or not at all: a program that runs may be reading it. */
function writeJson(path: string, value: Json): void {
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, path);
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
  return readConfig(dir) ?? fail(`${dir} is no project yet: nectary init${dir === resolve(DEFAULT_DIR) ? ' --here' : ''}`);
}

// ---- the node of this machine --------------------------------------------------------------------

function nodeSettings(home: string): Json {
  const file = join(home, 'node', 'node.json');
  return existsSync(file) ? readJson(file) : {};
}

function publicUrl(home: string): string | undefined {
  const urls = nodeSettings(home)['public-url'];
  return Array.isArray(urls) ? (urls.at(-1) as string | undefined) : undefined;
}

/** Where the node of this home listens, when it was told and that is this machine only. */
function localUrl(home: string): string | undefined {
  const { listen } = nodeSettings(home);
  if (typeof listen !== 'string' || !URL.canParse(`http://${listen}`)) return undefined;
  const url = new URL(`http://${listen}`);
  return isLoopback(url.hostname) && url.port !== '0' ? url.origin : undefined;
}

/** True for the URL of the node of this home. Another port of this machine is the node of another home. */
function isNodeHere(home: string, url: string): boolean {
  if (url === publicUrl(home)) return true;
  const { hostname, port } = new URL(url);
  const local = localUrl(home);
  return isLoopback(hostname) && (local === undefined || new URL(local).port === port);
}

/** Adds a key to those the node here lets in. */
function admit(home: string, role: 'projects' | 'donors', key: KeyId): void {
  const dir = join(home, 'node');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const named = nodeSettings(home).admitted;
  const file = typeof named === 'string' ? named : join(dir, 'admitted.json');
  const admitted = existsSync(file) ? readJson(file) : { projects: [], donors: [] };
  let keys: KeyId[];
  try {
    keys = parseAdmitted(JSON.stringify(admitted))[role];
  } catch (error) {
    fail(`${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!keys.includes(key)) writeJson(file, { ...admitted, [role]: [...keys, key] });
}

// ---- the commands --------------------------------------------------------------------------------

export function init(args: string[], home: string, { program, usual }: { program: string; usual: boolean }): void {
  const { values, positionals } = parse(args, { node: { type: 'string' }, here: { type: 'boolean' } });
  if (positionals.length > 0) fail('nectary init takes no words, only --node <url> and --here');
  const dir = projectOf(home, values.here);
  const before = readConfig(dir);
  const node = values.node ?? before?.node ?? localUrl(home) ?? DEFAULT_NODE;
  const problem = urlProblem(node);
  if (problem !== null) fail(`--node: ${problem}`);
  prepareDir(dir);
  const { id } = loadKey(join(dir, 'project.key'), systemRandom);
  saveConfig(dir, node, before?.donors ?? []);
  const local = isNodeHere(home, node);
  if (local) admit(home, 'projects', id);
  say(
    `project ${id}`,
    `kept in ${dir}, ${values.here === true ? 'for this folder only' : 'for every folder that has none of its own'}; its node: ${node}`,
    ...(local ? ['the node of this machine lets it in'] : [`give that key id to whoever runs ${node}`]),
    '',
    ...(local ? ['The node, if it does not run:    nectary node --public-url <the https URL others reach it at>'] : []),
    `A code for a machine to join:    nectary invite${values.here === true ? ' --here' : ''}`,
    `The tools in Claude Code:        claude mcp add ${usual ? 'nectary -s user' : `nectary-${basename(home).replace(/[^\w-]/g, '')} -s user -e ${quoted(`NECTARY_HOME=${home}`)}`} -- node ${quoted(program)} bridge`,
  );
}

const quoted = (word: string): string => (/^[\w./:@%+=-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`);

export function invite(args: string[], home: string): void {
  const { values, positionals } = parse(args, { node: { type: 'string' }, here: { type: 'boolean' } });
  if (positionals.length > 0) fail('nectary invite takes no words, only --node <url> and --here');
  const dir = projectOf(home, values.here);
  const config = configOf(dir);
  // The project may reach a node on its own machine by an address nobody else can use.
  const node = values.node ?? (isNodeHere(home, config.node) ? publicUrl(home) : undefined) ?? config.node;
  const problem = urlProblem(node);
  if (problem !== null) fail(`--node: ${problem}`);
  const { id } = loadKey(join(dir, 'project.key'), systemRandom);
  if (isLoopback(new URL(node).hostname)) {
    process.stderr.write(`${node} is this machine only: for another one, start the node with --public-url <https URL>, or give --node here\n`);
  }
  say(`nectary join ${writeCode({ node, project: id })}`);
}

export function accept(args: string[], home: string): void {
  const { values, positionals } = parse(args, { here: { type: 'boolean' } });
  if (positionals.length === 0) fail('nectary accept <key id>: the one that nectary join printed on the other machine');
  const bad = positionals.find((key) => !isKeyId(key));
  if (bad !== undefined) fail(`not a key id: ${bad}`);
  const dir = projectOf(home, values.here);
  const config = configOf(dir);
  const { id } = loadKey(join(dir, 'project.key'), systemRandom);
  if (positionals.includes(id)) fail(`${id} is this project's own key, not a donor's`);
  const local = isNodeHere(home, config.node);
  for (const key of positionals as KeyId[]) if (local) admit(home, 'donors', key);
  saveConfig(dir, config.node, [...new Set([...config.donors, ...positionals])]);
  for (const key of positionals) say(`accepted ${key}`);
  if (!local) say(`whoever runs ${config.node} has to let it in too`);
  say('nectary jobs workers shows it once it runs');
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

/** Writes the donor's files. True when it is new here, so that nothing runs yet that would take them up. */
export function joinProject(args: string[], home: string): { fresh: boolean; start: boolean } {
  const { values, positionals } = parse(args, {
    host: { type: 'boolean' },
    agent: { type: 'string', multiple: true },
    'any-command': { type: 'boolean' },
    egress: { type: 'string', multiple: true },
    'no-start': { type: 'boolean' },
  });
  if (positionals.length !== 1) fail('nectary join <code>: the one that nectary invite printed');
  let invitation: Invitation;
  try {
    invitation = readCode(positionals[0]!);
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
  const { node, project } = invitation;
  const agents = values.agent ?? [];
  const unknown = agents.find((name) => !HOST_ADAPTERS.includes(name));
  if (unknown !== undefined) fail(`--agent: ${HOST_ADAPTERS.join(', ')}, not ${unknown}`);

  const dir = join(home, 'donor');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const settingsFile = join(dir, 'donor.json');
  const settings = existsSync(settingsFile) ? readJson(settingsFile) : {};
  const policyFile = typeof settings.policy === 'string' ? settings.policy : join(dir, 'policy.json');
  const keyFile = typeof settings.key === 'string' ? settings.key : join(dir, 'donor.key');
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
  const { id } = loadKey(keyFile, systemRandom);
  writeJson(policyFile, next);
  if (settings.node !== node) writeJson(settingsFile, { ...settings, node });

  say(
    `donor ${id}`,
    `lends this machine to ${project}`,
    `  jobs: ${lent.kinds.join(' and ')}; run ${lent.sandboxes.map((name) => (name === 'host' ? 'directly on this machine, as you' : 'in Docker')).join(' or ')}`,
    ...(lent.kinds.includes('agent') ? [`  agents: ${(next.adapters as string[]).join(', ')}, ${lent.agent_tools?.includes(ANY_COMMAND) === true ? 'with any command' : 'with no command but those in agent_tools'}`] : []),
    `  limits and the rest: ${policyFile}`,
    ...(settings.node !== undefined && settings.node !== node ? [`  the node is now ${node}, before ${String(settings.node)}: a donor that runs has to be started again`] : []),
    '',
    'On the machine of whoever invited you:',
    `  nectary accept ${id}`,
    '',
  );
  return { fresh, start: values['no-start'] !== true };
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
