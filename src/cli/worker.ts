// `node src/cli/worker.ts --node <url> [--key worker.key] [--policy policy.json] [--work nectary-work]
//   [--claude claude] [--claude-permission-mode acceptEdits] [--claude-env claude.env]
//   [--claude-config-dir ~/.claude] [--kimi kimi] [--kimi-env <file>] [--codex codex] [--codex-env <file>]
//   [--gemini gemini] [--gemini-env <file>] [--opencode opencode] [--opencode-env <file>] [--qwen qwen] [--qwen-env <file>] [--plain]`
// Starts a worker: the real clock and random source, an HTTP link to the node, the owner's policy,
// and a runner: jobs work in folders under --work, in a Docker container for the queens the policy
// marks `docker` (`command` jobs only) and directly on this machine for those it marks `host`;
// `command` jobs as given, `agent` jobs through the agent CLIs the policy
// lists: `claude`, `kimi`, `codex`, `gemini`, `opencode`, `qwen` (`--claude-env` and the like: NAME=value lines the CLI gets, e.g. another provider
// behind it; owner-only file; several of them behind one CLI go in the policy, under `providers`;
// `--claude-config-dir`: the login to use, when it is not the one in ~/.claude). An edit to the policy file is taken up without a restart. `--runner <module>` puts another runner in (tests use a fake).
// If a queen may run `command` jobs in Docker and this machine lacks the general image or has an older one, it is
// built behind the work, which goes meanwhile in a small one (docs/general-image.md; `"general_image": false` in the policy: never).
// Prints the worker's key id, which the node's operator admits, then shows its jobs: live on a
// terminal, a line per event elsewhere or with --plain.

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { homedir, hostname } from 'node:os';
import {
  agentToolsFor,
  Awake,
  reachFor,
  ANY_COMMAND,
  type AgentAdapter,
  ClaudeAdapter,
  type ClaudeAdapterOptions,
  CodexAdapter,
  type CodexAdapterOptions,
  codexVersionProblem,
  GeminiAdapter,
  type GeminiAdapterOptions,
  KimiAdapter,
  type KimiAdapterOptions,
  OpencodeAdapter,
  type OpencodeAdapterOptions,
  QwenAdapter,
  type QwenAdapterOptions,
  parseClaudeEnv,
  type WorkerEvent,
  DockerRunner,
  dockerProblem,
  isPinnedImage,
  SandboxRunner,
  sandboxFor,
  DiskWorkspaces,
  Worker,
  DiskLedger,
  HostRunner,
  HttpNodeLink,
  parsePolicy,
  systemHold,
  pausedName,
  PolicyFile,
  providersOf,
  SealedInputs,
  type Ledger,
  type NodeLink,
  type Policy,
  type Runner,
  type Workspaces,
} from '../worker/index.ts';
import type { WorkerBox, Job, KeyPair } from '../protocol/index.ts';
import type { Clock } from '../ports.ts';
import { fingerprint, NectaryError } from '../protocol/index.ts';
import { systemClock, systemRandom } from '../runtime/index.ts';
import { fail, flags, isMain, loadIdentity, onCrash, onSignal, type Options } from './common.ts';
import { Approvals, letWords, wants } from './approvals.ts';
import { openDesk, type Desk } from './worker-desk.ts';
import { openedLines } from './worker-door.ts';
import { WorkerPageView } from './worker-page.ts';
import { workerEventText, workerLines, watchLink } from './worker-view.ts';
import { buildBehind, readyImages } from './image.ts';
import { nowAt, takeUpKey, takeUpPolicy } from './old-names.ts';
import { openLive } from './screen.ts';
import { launch, type Place } from './service.ts';

/** What a runner module exports by default: the runner and the workspaces it works in. */
export type RunnerFactory = (clock: Clock, link: NodeLink) => { runner: Runner; workspaces: Workspaces; ledger?: Ledger; earlierRunOver?: (sandbox: 'docker' | 'host' | undefined) => boolean };

/** Agent CLIs the runner of this machine can drive. */
export const HOST_ADAPTERS = ['claude', 'kimi', 'codex', 'gemini', 'opencode', 'qwen'];
/** Those that run any command once they work unattended: nothing narrower can be promised. */
export const RUN_ANY_COMMAND = ['kimi', 'codex', 'gemini', 'opencode', 'qwen'];

export interface HostAgents {
  claude?: Omit<ClaudeAdapterOptions, 'home' | 'models'>;
  kimi?: Omit<KimiAdapterOptions, 'home' | 'models'>;
  codex?: Omit<CodexAdapterOptions, 'home' | 'models'>;
  gemini?: Omit<GeminiAdapterOptions, 'home' | 'models'>;
  opencode?: Omit<OpencodeAdapterOptions, 'home' | 'models'>;
  qwen?: Omit<QwenAdapterOptions, 'home' | 'models'>;
}

/**
 * The agent CLIs of this machine: `agents` as the worker was started with them, and of one with several
 * providers in the policy, an adapter for each. Throws, naming the file, when `envOf` cannot use one.
 */
export function hostAdapters(agents: HostAgents, policy?: Policy, envOf: (path: string) => Record<string, string> = envFile): AgentAdapter[] {
  const home = homedir();
  const all = (name: string, make: (own: { env?: Record<string, string>; models?: string[] }) => AgentAdapter): AgentAdapter[] => {
    const providers = policy === undefined ? [] : providersOf(policy, name);
    if (providers.length === 0) return [make({})];
    return providers.map(({ env, models }) => make({ models, ...(env === undefined ? {} : { env: envOf(env) }) }));
  };
  return [
    ...all('claude', (own) => new ClaudeAdapter({ ...agents.claude, ...own, home })),
    ...all('kimi', (own) => new KimiAdapter({ ...agents.kimi, ...own, home })),
    ...all('codex', (own) => new CodexAdapter({ ...agents.codex, ...own, home })),
    ...all('gemini', (own) => new GeminiAdapter({ ...agents.gemini, ...own, home })),
    ...all('opencode', (own) => new OpencodeAdapter({ ...agents.opencode, ...own, home })),
    ...all('qwen', (own) => new QwenAdapter({ ...agents.qwen, ...own, home })),
  ];
}

/**
 * The policy without the images of the agent CLIs that cannot work in a container as this worker has
 * them set up, so that none of their jobs is taken for Docker, and what to tell the owner. A CLI with
 * several providers works in one only if it does with each: where a job runs is settled by its CLI alone.
 */
export function containable(policy: Policy, adapters: AgentAdapter[]): { policy: Policy; notes: string[] } {
  const notes: string[] = [];
  const images = Object.entries(policy.agent_images ?? {}).filter(([name]) => {
    const own = adapters.filter((adapter) => adapter.name === name);
    const each = own.map((adapter) => ({
      called: pausedName({ adapter: name, ...(own.length > 1 && adapter.models !== undefined ? { models: [...adapter.models] } : {}) }),
      contained: adapter.contained?.(),
    }));
    const cannot = each.find(({ contained }) => typeof contained === 'string');
    if (cannot !== undefined) {
      notes.push(`agent_images.${name} is not used, so ${name} does not run in Docker: ${own.length > 1 ? `${cannot.called}: ` : ''}${String(cannot.contained)}`);
      return false;
    }
    for (const { called, contained } of each) {
      if (contained === undefined || typeof contained === 'string') continue;
      if ('secrets' in contained) {
        const { file } = contained;
        notes.push(`${called} in Docker is given ${[...Object.keys(contained.secrets), ...(file === undefined ? [] : [file.path])].join(', ')}: a job can read it. It is not sent back as it is, but a job could disguise it: only for queens you trust`);
        if (file !== undefined && policy.slots > 1) notes.push(`${called} renews its login as it works, and two jobs that do so at once end it for each other: give this worker 1 slot`);
      }
      if (contained.left.length > 0) notes.push(`${called} in Docker does not get these variables of yours: ${contained.left.join(', ')}`);
    }
    return true;
  });
  return { policy: policy.agent_images === undefined ? policy : { ...policy, agent_images: Object.fromEntries(images) }, notes };
}

/**
 * The runner of this machine: jobs run in Docker or directly, as the policy says, in folders under `work`.
 * `adapters` is asked as each run starts: they change with the policy.
 */
export function hostRunner(work: string, adapters: () => AgentAdapter[] = () => hostAdapters({}), policy?: () => Policy, onProblem?: (text: string) => void): RunnerFactory {
  return (clock, link) => {
    const host = new HostRunner({
      clock,
      adapters,
      ...(policy === undefined ? {} : { toolsFor: (job: Job) => agentToolsFor(policy(), job) }),
    });
    const cacheBytes = policy?.().cache_bytes;
    const workspaces = new DiskWorkspaces({
      root: work,
      blobs: (queen, sha256) => link.getBlob(queen, sha256),
      random: systemRandom,
      beforeDrop: (dir) => host.forgetSessionIn(dir),
      ...(onProblem === undefined ? {} : { onProblem }),
      ...(policy === undefined ? {} : { egress: (job: Job) => reachFor(job, policy()) }),
      ...(cacheBytes === undefined ? {} : { cacheBytes }),
    });
    const docker = policy === undefined ? null : new DockerRunner({ clock, random: systemRandom, root: work, policy, adapters, ...(onProblem === undefined ? {} : { onProblem }) });
    const ledger = new DiskLedger(join(work, 'ledger'), onProblem);
    // Nothing runs yet: every container there is from a run that is over, and so is every folder but
    // those of the work the ledger still names.
    // Containers first: one still running would write in its folder as it goes.
    const containersGone = policy !== undefined && offersDocker(policy()) && docker?.removeLeftovers() === true;
    // On `host` nothing says whether what a killed worker left running has ended.
    const earlierRunOver = (sandbox: 'docker' | 'host' | undefined): boolean => sandbox === 'docker' && containersGone;
    workspaces.removeLeftovers(ledger.works().map((stored) => stored.job_id));
    if (policy === undefined || docker === null) return { runner: host, workspaces, ledger };
    return { runner: new SandboxRunner({ docker, host }, (job) => sandboxFor(job, policy()), { clock, maxBytes: () => policy().max_disk_bytes }), workspaces, ledger, earlierRunOver };
  };
}

function offersDocker(policy: Policy): boolean {
  return Object.values(policy.queens).some((queen) => queen.sandboxes.includes('docker'));
}

/**
 * What this machine's runners cannot honour, said before the first job rather than as a failed one:
 * images are pinned by digest, an agent runs in Docker only in an image that carries its CLI, and no
 * CLI is driven but those in HOST_ADAPTERS, so a policy that offers more would take jobs it cannot run.
 */
export function hostPolicyProblem(policy: Policy): string | null {
  for (const [queen, allowed] of Object.entries(policy.queens)) {
    if (!allowed.sandboxes.includes('docker')) continue;
    if (allowed.kinds.includes('command') && policy.images.length === 0) {
      return `queens.${queen}.sandboxes offers docker, but images is empty: list at least one image; a job that names none runs in the first`;
    }
    if (allowed.kinds.includes('agent') && !allowed.sandboxes.includes('host') && !policy.adapters.some((adapter) => (policy.agent_images?.[adapter] ?? []).length > 0)) {
      return `queens.${queen}: no agent CLI of this worker can run in Docker: list in agent_images an image that carries one, for a CLI that has its key in an env file; or take "agent" out of kinds, or add "host" to sandboxes if you trust that queen that far`;
    }
  }
  const pinned: Array<[string, string[]]> = [
    ['images', policy.images],
    ['relay_image', policy.relay_image === undefined ? [] : [policy.relay_image]],
    ['docker_image', policy.docker_image === undefined ? [] : [policy.docker_image]],
    ...Object.entries(policy.agent_images ?? {}).map(([name, images]): [string, string[]] => [`agent_images.${name}`, images]),
  ];
  for (const [field, images] of pinned) {
    const loosely = images.find((image) => !isPinnedImage(image));
    if (loosely !== undefined) return `${field}: ${loosely} is not pinned: write it as name@sha256:<digest>`;
  }
  const unlisted = Object.keys(policy.agent_images ?? {}).find((name) => !policy.adapters.includes(name));
  if (unlisted !== undefined) return `agent_images.${unlisted}: ${unlisted} is not among adapters`;
  const idle = Object.keys(policy.providers ?? {}).find((name) => !policy.adapters.includes(name));
  if (idle !== undefined) return `providers.${idle}: ${idle} is not among adapters`;
  const unknown = policy.adapters.find((adapter) => !HOST_ADAPTERS.includes(adapter));
  if (unknown !== undefined) return `adapters: this worker drives ${HOST_ADAPTERS.join(', ')} only, not ${unknown}`;
  const loose = policy.adapters.find((adapter) => RUN_ANY_COMMAND.includes(adapter));
  for (const [queen, allowed] of Object.entries(policy.queens)) {
    if (loose === undefined || !allowed.kinds.includes('agent') || allowed.agent_tools?.includes(ANY_COMMAND) === true) continue;
    return `adapters: ${loose} runs any command it wants and cannot be limited to some: list "${ANY_COMMAND}" in queens.${queen}.agent_tools to allow that, or take ${loose} out`;
  }
  return null;
}

/** Why Docker or an agent CLI the policy lists cannot be driven as it is installed, or null. */
export function installedProblem(policy: Policy, codex: string): string | null {
  const docker = offersDocker(policy) ? dockerProblem() : null;
  if (docker !== null) return `sandboxes offers docker: ${docker}`;
  // In Docker it is the one of the image.
  if (!policy.adapters.includes('codex') || !Object.values(policy.queens).some(({ sandboxes }) => sandboxes.includes('host'))) return null;
  const ran = spawnSync(codex, ['--version'], { encoding: 'utf8', timeout: 15_000 });
  if (ran.error !== undefined) return `adapters: cannot run ${codex}: ${ran.error.message}`;
  const problem = codexVersionProblem(ran.stdout);
  return problem === null ? null : `adapters: ${problem}`;
}

export interface WorkerCommand {
  nodeUrl: string;
  key: KeyPair;
  /** Opens the jobs sealed for this worker. Without it every sealed job is refused. */
  box?: WorkerBox;
  policy: Policy;
  /** Asked before each claim for the policy the owner changed it to, or null. */
  newPolicy?: () => Policy | null;
  runner: RunnerFactory;
  onEvent?: (event: WorkerEvent) => void;
  onProblem?: (text: string) => void;
  /** Wraps the link to the node, to watch whether it answers. */
  watch?: (link: NodeLink) => NodeLink;
  claimEveryMs?: number;
  beatEveryMs?: number;
}

export function startWorker(options: WorkerCommand): { worker: Worker; stop: () => void } {
  const http = new HttpNodeLink({ url: options.nodeUrl, key: options.key });
  const link = options.watch?.(http) ?? http;
  // Whatever fetches inputs gets a sealed one opened, under its clear hash: the cache holds them clear.
  const inputs = new SealedInputs();
  const getBlob = inputs.source((queen, sha256) => link.getBlob(queen, sha256));
  const fetching: NodeLink = {
    claim: (claimId, offer, waitMs, cut) => link.claim(claimId, offer, waitMs, cut),
    heartbeat: (leaseId, beat) => link.heartbeat(leaseId, beat),
    putBlob: (queen, sha256, bytes) => link.putBlob(queen, sha256, bytes),
    getBlob,
    result: (leaseId, envelope) => link.result(leaseId, envelope),
  };
  const { runner, workspaces, ledger, earlierRunOver } = options.runner(systemClock, fetching);
  const worker = new Worker({
    key: options.key,
    ...(options.box === undefined ? {} : { box: options.box }),
    inputs,
    link,
    runner,
    workspaces,
    ...(ledger === undefined ? {} : { ledger }),
    ...(earlierRunOver === undefined ? {} : { earlierRunOver }),
    policy: options.policy,
    ...(options.newPolicy === undefined ? {} : { newPolicy: options.newPolicy }),
    ...(options.onEvent === undefined ? {} : { onEvent: options.onEvent }),
    ...(options.onProblem === undefined ? {} : { onProblem: options.onProblem }),
    clock: systemClock,
    random: systemRandom,
    ...(options.claimEveryMs === undefined ? {} : { claimEveryMs: options.claimEveryMs }),
    ...(options.beatEveryMs === undefined ? {} : { beatEveryMs: options.beatEveryMs }),
  });
  worker.start();
  return { worker, stop: () => worker.stop() };
}

/** A file of variables for an agent CLI: it may hold a provider's token, so only its owner may read it. Throws, naming it. */
function envFile(path: string): Record<string, string> {
  try {
    if ((statSync(path).mode & 0o077) !== 0) throw new Error(`others can read it; it may hold a token: chmod 600 ${path}`);
    return parseClaudeEnv(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new Error(`${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function readEnvFile(path: string | undefined): Record<string, string> {
  try {
    return path === undefined ? {} : envFile(path);
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
}

export const OPTIONS = {
  node: { type: 'string', value: '<url>', help: 'the node to work through (required)' },
  key: { type: 'string', default: 'worker.key', value: '<file>', help: 'the worker key, made if missing (default worker.key)' },
  policy: { type: 'string', default: 'policy.json', value: '<file>', help: 'what this worker, the machine that runs jobs, takes, and from whom (default policy.json)' },
  runner: { type: 'string', value: '<module>', help: 'a module whose runner replaces the built-in one (tests use a fake)' },
  work: { type: 'string', default: 'nectary-work', value: '<dir>', help: 'where jobs work, one folder each (default nectary-work)' },
  claude: { type: 'string', default: 'claude', value: '<program>', help: 'the Claude Code CLI (default claude)' },
  'claude-permission-mode': { type: 'string', default: 'acceptEdits', value: '<mode>', help: 'acceptEdits (default), bypassPermissions, default or plan' },
  'claude-env': { type: 'string', value: '<file>', help: 'owner-only file of NAME=value lines the claude CLI gets' },
  'claude-config-dir': { type: 'string', value: '<dir>', help: 'the claude login to use, if not the one in ~/.claude' },
  kimi: { type: 'string', default: 'kimi', value: '<program>', help: 'the Kimi CLI (default kimi)' },
  'kimi-env': { type: 'string', value: '<file>', help: 'owner-only file of NAME=value lines the kimi CLI gets' },
  codex: { type: 'string', default: 'codex', value: '<program>', help: 'the Codex CLI (default codex)' },
  'codex-env': { type: 'string', value: '<file>', help: 'owner-only file of NAME=value lines the codex CLI gets' },
  gemini: { type: 'string', default: 'gemini', value: '<program>', help: 'the Gemini CLI (default gemini)' },
  'gemini-env': { type: 'string', value: '<file>', help: 'owner-only file of NAME=value lines the gemini CLI gets' },
  opencode: { type: 'string', default: 'opencode', value: '<program>', help: 'the OpenCode CLI (default opencode)' },
  'opencode-env': { type: 'string', value: '<file>', help: 'owner-only file of NAME=value lines the opencode CLI gets' },
  qwen: { type: 'string', default: 'qwen', value: '<program>', help: 'the Qwen Code CLI (default qwen)' },
  'qwen-env': { type: 'string', value: '<file>', help: 'owner-only file of NAME=value lines the qwen CLI gets' },
  'open-page': { type: 'string', value: '<address>', help: 'has its page open to other machines too, over https and behind a password: 0.0.0.0:7444, or off (default off)' },
  page: { type: 'string', value: '<address>', help: 'where its page is, on this machine only: 127.0.0.1:<port> (default 7078, or the next that is free), or off' },
  plain: { type: 'boolean', default: false, help: 'print a line per event instead of the live screen' },
  'claim-every-ms': { type: 'string', value: '<ms>', help: 'how often to ask a node that does not hold the question until there is a job (default 15000)' },
  'beat-every-ms': { type: 'string', value: '<ms>', help: 'how often to send a heartbeat for running jobs (default 20000)' },
} as const satisfies Options;

/** The folder of a worker on its machine, as `nectary` knows it: where its page and the word of the commands reach it. */
export interface WorkerPlace {
  place: Place;
  /** What `nectary` is here, to start it again. */
  program: string;
  /** Started by `nectary worker start`: in no terminal, and nobody else starts it again. */
  alone: boolean;
  settings: string;
  keepPage: (page: string) => void;
}

const LOOK_MS = 500;
/** What its jobs ask of its owner is looked for this often, page or no page: it is said in the log too. */
const ASKS_EVERY_MS = 15_000;

export async function main(argv: string[], at?: WorkerPlace): Promise<void> {
  const given = flags(argv, OPTIONS, 'node src/cli/worker.ts');
  const values = { ...given, key: nowAt(given.key), policy: nowAt(given.policy) };
  if (values.node === undefined) fail('--node <url> is required');
  const node = values.node;
  takeUpKey(values.key);
  takeUpPolicy(values.policy);
  const { key, box } = loadIdentity(values.key, systemRandom);
  const live = openLive(systemClock, values.plain);
  onCrash(() => live.stop());
  /** Ends what this process started, once: by a signal, or by a word of its owner. */
  let leave: () => Promise<void> = () => Promise.resolve();
  const end = (): void => void leave().finally(() => process.exit(0));
  let renew: () => void = () => undefined;
  const asking = new HttpNodeLink({ url: node, key });
  const note = (text: string): void => live.log.add(systemClock.nowMs(), text);
  /** The policy was changed from here: it is taken up at once. */
  let takeUp: () => void = () => undefined;
  const approvals = new Approvals({
    policyFile: values.policy,
    asked: () => asking.session.call({ method: 'GET', path: '/v1/asks' }),
    clock: systemClock,
    onAsk: (ask) => note(`job ${ask.job_id.slice(0, 8)} waits, for queen ${fingerprint(ask.queen)}: it asks to ${wants(ask)}. Yes is said ${at === undefined ? 'with nectary allow' : 'on its page, nectary worker page, or with nectary allow'}`),
    onChange: (ask, how) => {
      note(`${how === 'once' ? `job ${ask.job_id.slice(0, 8)} alone` : `every job from now on`}, for queen ${fingerprint(ask.queen)}, may ${letWords(ask, how, false)}: said on its page`);
      takeUp();
    },
  });
  const view = new WorkerPageView({ machine: hostname().replace(/\.(local|lan|home)$/, ''), key: key.id, node, policyFile: resolve(values.policy), clock: systemClock, log: live.log, approvals, names: () => asking.session.call({ method: 'GET', path: '/v1/queens' }) });
  let desk: Desk | null = null;
  if (at !== undefined) {
    // Before anything is touched: another worker may be at work in this folder.
    desk = await openDesk({ ...at, page: values.page, openPage: values['open-page'], say: note, node, view, stop: end, renew: () => renew() });
  }
  else if (values['open-page'] !== undefined && values['open-page'] !== 'off') fail('--open-page goes with nectary worker, which keeps the page');
  leave = async () => desk?.close();
  onSignal(() => leave());
  if (desk !== null) process.stdout.write('url' in desk.page ? `its page is on ${desk.page.url}: nectary worker page opens it\n` : `${desk.page.problem}\n`);
  if (desk !== null && desk.opened !== null) process.stdout.write(`${openedLines(desk.opened).join('\n')}\n`);
  let behind = false;
  if (values.runner === undefined) {
    // Said before the screen opens: getting an image takes a while, and its owner wants to see why.
    const said = (line: string): void => {
      view.doing = line;
      process.stderr.write(`${line}\n`);
    };
    const images = await readyImages({ policy: values.policy, say: said });
    if (images.problem !== null) {
      await leave();
      fail(`${values.policy}: ${images.problem}`);
    }
    ({ behind } = images);
  }
  const host = values.runner === undefined;
  let agents: HostAgents = {};
  if (host) {
    const mode = values['claude-permission-mode'];
    if (!['acceptEdits', 'bypassPermissions', 'default', 'plan'].includes(mode)) fail(`--claude-permission-mode: not a mode: ${mode}`);
    const configDir = values['claude-config-dir'] === undefined ? undefined : resolve(values['claude-config-dir']);
    // Made by the CLI's login, never by the worker: a wrong path would read as "not logged in".
    if (configDir !== undefined && !existsSync(configDir)) fail(`--claude-config-dir: no such folder: ${configDir}`);
    agents = {
      claude: {
        bin: values.claude,
        permissionMode: mode as NonNullable<ClaudeAdapterOptions['permissionMode']>,
        env: readEnvFile(values['claude-env']),
        ...(configDir === undefined ? {} : { configDir }),
      },
      kimi: { bin: values.kimi, env: readEnvFile(values['kimi-env']) },
      codex: { bin: values.codex, env: readEnvFile(values['codex-env']) },
      gemini: { bin: values.gemini, env: readEnvFile(values['gemini-env']) },
      opencode: { bin: values.opencode, env: readEnvFile(values['opencode-env']) },
      qwen: { bin: values.qwen, env: readEnvFile(values['qwen-env']) },
    };
  }
  // On the screen a line of stderr would be drawn over.
  const say = (line: string): void => (live.live ? live.log.add(systemClock.nowMs(), line) : void process.stderr.write(`${line}\n`));
  let file: PolicyFile;
  // As the policy in use sets them up: their env files are read with it, so a bad one refuses the policy, not a job.
  let adapters: AgentAdapter[] = [];
  const besidePolicy = dirname(resolve(values.policy));
  try {
    file = new PolicyFile({
      name: values.policy,
      read: () => readFileSync(values.policy, 'utf8'),
      parse: (text) => {
        const written = parsePolicy(JSON.parse(text));
        if (written.auto === true) say(`${values.policy}: auto: every queen it works for gets what her jobs ask for, a Docker of its own too: this machine is in their hands`);
        if (!host) return written;
        const made = hostAdapters(agents, written, (path) => envFile(resolve(besidePolicy, path)));
        const { policy, notes } = containable(written, made);
        for (const note of notes) say(`${values.policy}: ${note}`);
        const problem = hostPolicyProblem(policy) ?? installedProblem(policy, values.codex);
        if (problem !== null) throw new Error(problem);
        adapters = made;
        return policy;
      },
      say,
    });
  } catch (error) {
    fail(`${values.policy}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const onProblem = note;
  let runner: RunnerFactory;
  if (values.runner === undefined) {
    runner = hostRunner(
      resolve(values.work),
      () => adapters,
      () => file.current,
      onProblem,
    );
  } else {
    runner = ((await import(pathToFileURL(resolve(values.runner)).href)) as { default: RunnerFactory }).default;
  }
  process.stdout.write(`nectary worker ${key.id} working for ${node}\n`);
  if (Object.keys(file.current.queens).length === 0) onProblem(`it takes no job yet: ${values.policy} names no queen`);
  let contact: ReturnType<typeof watchLink>['contact'] | null = null;
  // Events come before there is a worker to ask.
  let lookAwake = (): void => undefined;
  let draining = false;
  const { worker, stop } = startWorker({
    nodeUrl: node,
    key,
    box,
    policy: file.current,
    // With no slot it takes nothing more, and what runs goes on.
    newPolicy: () => (draining ? { ...file.current, slots: 0 } : file.poll()),
    runner,
    onEvent: (event) => {
      live.log.add(event.at_ms, workerEventText(event));
      lookAwake();
    },
    onProblem,
    watch: (link) => {
      const watched = watchLink(link, systemClock, live.log);
      contact = watched.contact;
      return watched.link;
    },
    ...(values['claim-every-ms'] === undefined ? {} : { claimEveryMs: Number(values['claim-every-ms']) }),
    ...(values['beat-every-ms'] === undefined ? {} : { beatEveryMs: Number(values['beat-every-ms']) }),
  });
  takeUp = () => worker.policyChanged();
  const awake = new Awake(systemHold(), onProblem);
  // A job that only waits for its turn, or is kept for a follow-up, needs nothing of the machine.
  lookAwake = () => awake.look(worker.snapshot().jobs.some(({ phase }) => phase === 'running' || phase === 'sending'), file.current.stay_awake !== false);
  let stopAsking = (): void => undefined;
  const lookAtAsks = (): void => {
    approvals.current(ASKS_EVERY_MS);
    // What ends a job's need of the machine has no event of its own: it is seen here, a moment later.
    lookAwake();
    stopAsking = systemClock.after(ASKS_EVERY_MS, lookAtAsks);
  };
  lookAtAsks();
  view.begin({ snapshot: () => worker.snapshot(), contact: () => contact });
  const building = behind
    ? buildBehind({ policy: values.policy, say: onProblem }, (line) => {
        view.doing = line;
      })
    : null;
  leave = async () => {
    stopAsking();
    awake.stop();
    building?.stop();
    live.stop();
    stop();
    await desk?.close();
  };
  renew = () => {
    draining = true;
    const look = (): void => {
      // One that waits, or that the node cannot take now, is in the ledger, and goes on from there.
      const busy = worker.snapshot().jobs.some(({ phase }) => phase === 'running' || (phase === 'sending' && contact?.answers === true));
      if (busy) return void systemClock.after(LOOK_MS, look);
      void leave().finally(() => {
        launch(at!.place, at!.program, ['worker', 'run']);
        process.exit(0);
      });
    };
    look();
  };
  live.show((size) => workerLines({ id: key.id, node, contact: contact!, snapshot: worker.snapshot(), log: live.log, now_ms: systemClock.nowMs() }, size));
}

if (isMain(import.meta.url)) await main(process.argv.slice(2));
