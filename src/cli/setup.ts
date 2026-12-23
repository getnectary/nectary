// Setting up with no file edited by hand, for people who trust each other:
//
//   nectary init                 a project's key, and where its node is
//   nectary invite               a code for one machine: this node, this project, and a token to come in with
//   nectary join <code>          on the machine that lends itself: its key and its policy, and in to the node
//   nectary accept               the project uses the machines that came by its invitations
//
// Two doors, each with its own owner. The node lets a key in by the token, or because a person said so. The
// project sends work to a donor because a person said so too: `accept` with no key id takes those that prove to
// have held its code, which the node cannot make up. A donor's owner takes a project by using its code.
//
// A running node, donor or bridge takes the edited files up by itself.

import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { arch, availableParallelism, platform, totalmem } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { parseArgs, type ParseArgsConfig } from 'node:util';
import { duration, HttpProjectLink, printable } from '../bridge/index.ts';
import { ANY_COMMAND, dockerProblem, HttpNodeLink, parsePolicy } from '../donor/index.ts';
import { isLoopback, MAX_INVITATION_MS, type Joined, type Role } from '../node/index.ts';
import { isKeyId, NectaryError, type KeyId, type KeyPair } from '../protocol/index.ts';
import { systemRandom } from '../runtime/index.ts';
import { changeAdmitted } from './admitted.ts';
import { fail, loadKey, writeJson } from './common.ts';
import { HOST_ADAPTERS } from './donor.ts';
import { DEFAULT_VALID_MS, proofOf, readCode, secretFor, urlProblem, validMs, writeCode, type Invitation } from './invitation.ts';
import { accessOf, askInvitation } from './node-page.ts';
import { CONFIG, DEFAULT_DIR, prepareDir, readConfig, saveConfig } from './project.ts';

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
function admit(home: string, role: Role, key: KeyId): void {
  const dir = join(home, 'node');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const named = nodeSettings(home).admitted;
  const file = typeof named === 'string' ? named : join(dir, 'admitted.json');
  try {
    changeAdmitted(file, role, key, true);
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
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
  if (local) admit(home, 'project', id);
  say(
    `project ${id}`,
    `kept in ${dir}, ${values.here === true ? 'for this folder only' : 'for every folder that has none of its own'}; its node: ${node}`,
    ...(local ? [existsSync(join(home, 'node', 'node.json')) ? 'the node of this machine lets it in' : `nectary node, started here, lets it in; one in a container: nectary node let-in ${id} --project, there`] : [`give that key id to whoever runs ${node}`]),
    '',
    ...(local ? ['The node, if it does not run:    nectary node --public-url <the https URL others reach it at>'] : []),
    `A code for a machine to join:    nectary invite${values.here === true ? ' --here' : ''}`,
    `The tools in Claude Code:        claude mcp add ${usual ? 'nectary -s user' : `nectary-${basename(home).replace(/[^\w-]/g, '')} -s user -e ${quoted(`NECTARY_HOME=${home}`)}`} -- node ${quoted(program)} bridge`,
  );
}

const quoted = (word: string): string => (/^[\w./:@%+=-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`);

/** How long an invitation is to be good for, as its flag says. */
export function validity(flag: string | undefined): number {
  const ms = flag === undefined ? DEFAULT_VALID_MS : validMs(flag);
  if (ms === null || ms > MAX_INVITATION_MS) fail(`--valid takes minutes, hours or days, 30 days at most: 30m, 8h, 3d; not ${flag}`);
  return ms;
}

export const secretNote = (ms: number): string => `a secret: whoever uses this line first gets in to the node. For one machine, good for ${duration(ms)}`;

export async function invite(args: string[], home: string): Promise<void> {
  const { values, positionals } = parse(args, { node: { type: 'string' }, here: { type: 'boolean' }, valid: { type: 'string' } });
  if (positionals.length > 0) fail('nectary invite takes no words, only --node <url>, --valid <time> and --here');
  const forMs = validity(values.valid);
  const dir = projectOf(home, values.here);
  const config = configOf(dir);
  // The project may reach a node on its own machine by an address nobody else can use.
  const node = values.node ?? (isNodeHere(home, config.node) ? publicUrl(home) : undefined) ?? config.node;
  const problem = urlProblem(node);
  if (problem !== null) fail(`--node: ${problem}`);
  const key = loadKey(join(dir, 'project.key'), systemRandom);
  if (isLoopback(new URL(node).hostname)) {
    process.stderr.write(`${node} is this machine only: for another one, start the node with --public-url <https URL>, or give --node here\n`);
  }
  let why = `${config.node} is not a node of this machine`;
  if (isNodeHere(home, config.node)) {
    try {
      const access = accessOf(home);
      if (access === null) throw new Error('no node has run here with a page');
      const { id, token } = await askInvitation(access, systemRandom, key.id, forMs);
      process.stderr.write(`${secretNote(forMs)}\n`);
      return say(`nectary join ${writeCode({ node, project: key.id, token, secret: secretFor(key, id) })}`);
    } catch (error) {
      why = error instanceof Error ? error.message : String(error);
    }
  }
  process.stderr.write(`with no token for the node (${why}): whoever runs it has to let in the key that nectary join prints\n`);
  say(`nectary join ${writeCode({ node, project: key.id })}`);
}

export async function accept(args: string[], home: string): Promise<void> {
  const { values, positionals } = parse(args, { here: { type: 'boolean' } });
  const bad = positionals.find((key) => !isKeyId(key));
  if (bad !== undefined) fail(`not a key id: ${bad}`);
  const dir = projectOf(home, values.here);
  const config = configOf(dir);
  const key = loadKey(join(dir, 'project.key'), systemRandom);
  const { id } = key;
  if (positionals.length === 0) return acceptJoined(dir, config, key);
  if (positionals.includes(id)) fail(`${id} is this project's own key, not a donor's`);
  const local = isNodeHere(home, config.node);
  for (const key of positionals as KeyId[]) if (local) admit(home, 'donor', key);
  saveConfig(dir, config.node, [...new Set([...config.donors, ...positionals])]);
  for (const key of positionals) say(`accepted ${key}`);
  if (!local) say(`whoever runs ${config.node} has to let it in too`);
  say('nectary jobs workers shows it once it runs');
}

/** The invitations whose machine was accepted: one taken out of the project later does not come back by itself. */
const TAKEN = 'joined.json';

/** Accepts the donors that came by this project's invitations, each once. The node says who; only their proof counts. */
async function acceptJoined(dir: string, config: { node: string; donors: string[] }, key: KeyPair): Promise<void> {
  const file = join(dir, TAKEN);
  const taken = existsSync(file) ? (readJson(file).taken as string[]) : [];
  let joined: Joined[];
  try {
    joined = await new HttpProjectLink({ url: config.node, key }).joined();
  } catch (error) {
    if (error instanceof NectaryError && error.code === 'not_found') fail(`${config.node} is of a version with no invitations for one machine: nectary accept <key id>, the one that nectary join printed`);
    fail(`${config.node}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const fresh = joined.filter(({ id }) => !taken.includes(id));
  const proven = fresh.filter(({ id, donor, proof }) => isKeyId(donor) && donor !== key.id && proof === proofOf(secretFor(key, id), donor));
  for (const { donor } of fresh.filter((one) => !proven.includes(one))) {
    if (!config.donors.includes(donor)) say(`${printable(String(donor))} joined with a code this project did not make itself; if you know that machine: nectary accept ${printable(String(donor))}`);
  }
  if (proven.length === 0) return say('no new machine has joined with an invitation of this project');
  saveConfig(dir, config.node, [...new Set([...config.donors, ...proven.map(({ donor }) => donor)])]);
  writeJson(file, { taken: [...taken, ...proven.map(({ id }) => id)] });
  for (const { donor, id } of proven) say(`accepted ${donor}, which joined with invitation ${id.slice(0, 8)}`);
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
export async function joinProject(args: string[], home: string): Promise<{ fresh: boolean; start: boolean }> {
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
  const { node, project, token, secret } = invitation;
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
  const key = loadKey(keyFile, systemRandom);
  const { id } = key;
  writeJson(policyFile, next);
  if (settings.node !== node) writeJson(settingsFile, { ...settings, node });

  say(
    `donor ${id}`,
    `lends this machine to ${project}`,
    `  jobs: ${lent.kinds.join(' and ')}; run ${lent.sandboxes.map((name) => (name === 'host' ? 'directly on this machine, as you' : 'in Docker')).join(' or ')}`,
    ...(lent.kinds.includes('agent') ? [`  agents: ${(next.adapters as string[]).join(', ')}, ${lent.agent_tools?.includes(ANY_COMMAND) === true ? 'with any command' : 'with no command but those in agent_tools'}`] : []),
    `  limits and the rest: ${policyFile}`,
    ...(settings.node !== undefined && settings.node !== node ? [`  the node is now ${node}, before ${String(settings.node)}: a donor that runs has to be started again`] : []),
  );
  const letIn = token === undefined ? false : await comeIn(node, key, token, secret === undefined ? undefined : proofOf(secret, id));
  say(...(letIn ? ['the node lets it in'] : []), '', 'On the machine of whoever invited you:', `  nectary accept${letIn && secret !== undefined ? '' : ` ${id}`}`, '');
  return { fresh, start: values['no-start'] !== true };
}

/** Shows the node the token of the code. False when the node is of before and knows none: a person lets the key in. */
async function comeIn(node: string, key: KeyPair, token: string, proof: string | undefined): Promise<boolean> {
  try {
    await new HttpNodeLink({ url: node, key }).session.join(token, proof);
    return true;
  } catch (error) {
    if (error instanceof NectaryError && error.code === 'not_found') return false;
    const refused = error instanceof NectaryError && error.code === 'forbidden';
    fail(
      `\nthis machine is set up, but the node did not let it in: ${printable(error instanceof Error ? error.message : String(error))}\n` +
        (refused ? 'with another invitation, run nectary join again; or have its key let in by whoever runs the node, and then: nectary donor' : 'when the node answers, run the same line again'),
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
