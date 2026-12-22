// `node src/cli/donor.ts --node <url> [--key donor.key] [--policy policy.json] [--work nectary-work]
//   [--claude claude] [--claude-permission-mode acceptEdits] [--claude-env claude.env]
//   [--claude-config-dir ~/.claude] [--kimi kimi] [--kimi-env <file>] [--codex codex] [--codex-env <file>] [--plain]`
// Starts a donor: the real clock and random source, an HTTP link to the node, the owner's policy,
// and a runner: jobs work in folders under --work, in a Docker container for the projects the policy
// marks `docker` (`command` jobs only) and directly on this machine for those it marks `host`;
// `command` jobs as given, `agent` jobs through the agent CLIs the policy
// lists: `claude`, `kimi`, `codex` (`--claude-env` and the like: NAME=value lines the CLI gets, e.g. another provider
// behind it; owner-only file; `--claude-config-dir`: the login to use, when it is not the one in
// ~/.claude). An edit to the policy file is taken up without a restart. `--runner <module>` puts another runner in (tests use a fake).
// Prints the donor's key id, which the node's operator admits, then shows its jobs: live on a
// terminal, a line per event elsewhere or with --plain.

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { homedir } from 'node:os';
import {
  agentToolsFor,
  ANY_COMMAND,
  ClaudeAdapter,
  type ClaudeAdapterOptions,
  CodexAdapter,
  type CodexAdapterOptions,
  codexVersionProblem,
  KimiAdapter,
  type KimiAdapterOptions,
  parseClaudeEnv,
  type DonorEvent,
  DockerRunner,
  dockerProblem,
  isPinnedImage,
  SandboxRunner,
  sandboxFor,
  DiskWorkspaces,
  Donor,
  HostRunner,
  HttpNodeLink,
  parsePolicy,
  PolicyFile,
  type NodeLink,
  type Policy,
  type Runner,
  type Workspaces,
} from '../donor/index.ts';
import type { Job, KeyPair } from '../protocol/index.ts';
import type { Clock } from '../ports.ts';
import { systemClock, systemRandom } from '../runtime/index.ts';
import { fail, flags, isMain, loadKey, onSignal } from './common.ts';
import { donorEventText, donorLines, watchLink } from './donor-view.ts';
import { openLive } from './screen.ts';

/** What a runner module exports by default: the runner and the workspaces it works in. */
export type RunnerFactory = (clock: Clock, link: NodeLink) => { runner: Runner; workspaces: Workspaces };

/** Agent CLIs the runner of this machine can drive. */
export const HOST_ADAPTERS = ['claude', 'kimi', 'codex'];
/** Those that run any command once they work unattended: nothing narrower can be promised. */
const RUN_ANY_COMMAND = ['kimi', 'codex'];

export interface HostAgents {
  claude?: Omit<ClaudeAdapterOptions, 'home'>;
  kimi?: Omit<KimiAdapterOptions, 'home'>;
  codex?: Omit<CodexAdapterOptions, 'home'>;
}

/** The runner of this machine: jobs run in Docker or directly, as the policy says, in folders under `work`. */
export function hostRunner(work: string, agents: HostAgents = {}, policy?: () => Policy): RunnerFactory {
  return (clock, link) => {
    const home = homedir();
    const host = new HostRunner({
      clock,
      adapters: [
        new ClaudeAdapter({ ...agents.claude, home }),
        new KimiAdapter({ ...agents.kimi, home }),
        new CodexAdapter({ ...agents.codex, home }),
      ],
      ...(policy === undefined ? {} : { toolsFor: (job: Job) => agentToolsFor(policy(), job) }),
    });
    const cacheBytes = policy?.().cache_bytes;
    const workspaces = new DiskWorkspaces({
      root: work,
      blobs: (project, sha256) => link.getBlob(project, sha256),
      random: systemRandom,
      beforeDrop: (dir) => host.forgetSessionIn(dir),
      ...(policy === undefined ? {} : { egress: () => policy().egress }),
      ...(cacheBytes === undefined ? {} : { cacheBytes }),
    });
    const docker = policy === undefined ? null : new DockerRunner({ clock, random: systemRandom, root: work, policy });
    // This donor holds no job yet: every container and folder there is from a run that is over.
    // Containers first: one still running would write in its folder as it goes.
    if (policy !== undefined && offersDocker(policy())) docker?.removeLeftovers();
    workspaces.removeLeftovers();
    if (policy === undefined || docker === null) return { runner: host, workspaces };
    return { runner: new SandboxRunner({ docker, host }, (job) => sandboxFor(job, policy())), workspaces };
  };
}

function offersDocker(policy: Policy): boolean {
  return Object.values(policy.projects).some((project) => project.sandboxes.includes('docker'));
}

/**
 * What this machine's runners cannot honour, said before the first job rather than as a failed one:
 * Docker runs `command` jobs only, in images pinned by digest, and no agent CLI is driven but those
 * in HOST_ADAPTERS, so a policy that offers more would take jobs it cannot run.
 */
export function hostPolicyProblem(policy: Policy): string | null {
  for (const [project, allowed] of Object.entries(policy.projects)) {
    if (!allowed.sandboxes.includes('docker')) continue;
    if (policy.images.length === 0) {
      return `projects.${project}.sandboxes offers docker, but images is empty: list at least one image; a job that names none runs in the first`;
    }
    if (allowed.kinds.includes('agent') && !allowed.sandboxes.includes('host')) {
      return `projects.${project}: agent jobs run on this machine only, not in Docker yet: take "agent" out of kinds, or add "host" to sandboxes if you trust the project that far`;
    }
  }
  const loosely = policy.images.find((image) => !isPinnedImage(image));
  if (loosely !== undefined) return `images: ${loosely} is not pinned: write it as name@sha256:<digest>`;
  const unknown = policy.adapters.find((adapter) => !HOST_ADAPTERS.includes(adapter));
  if (unknown !== undefined) return `adapters: this donor drives ${HOST_ADAPTERS.join(', ')} only, not ${unknown}`;
  const loose = policy.adapters.find((adapter) => RUN_ANY_COMMAND.includes(adapter));
  for (const [project, allowed] of Object.entries(policy.projects)) {
    if (loose === undefined || !allowed.kinds.includes('agent') || allowed.agent_tools?.includes(ANY_COMMAND) === true) continue;
    return `adapters: ${loose} runs any command it wants and cannot be limited to some: list "${ANY_COMMAND}" in projects.${project}.agent_tools to allow that, or take ${loose} out`;
  }
  return null;
}

/** Why Docker or an agent CLI the policy lists cannot be driven as it is installed, or null. */
export function installedProblem(policy: Policy, codex: string): string | null {
  const docker = offersDocker(policy) ? dockerProblem() : null;
  if (docker !== null) return `sandboxes offers docker: ${docker}`;
  if (!policy.adapters.includes('codex')) return null;
  const ran = spawnSync(codex, ['--version'], { encoding: 'utf8', timeout: 15_000 });
  if (ran.error !== undefined) return `adapters: cannot run ${codex}: ${ran.error.message}`;
  const problem = codexVersionProblem(ran.stdout);
  return problem === null ? null : `adapters: ${problem}`;
}

export interface DonorCommand {
  nodeUrl: string;
  key: KeyPair;
  policy: Policy;
  /** Asked before each claim for the policy the owner changed it to, or null. */
  newPolicy?: () => Policy | null;
  runner: RunnerFactory;
  onEvent?: (event: DonorEvent) => void;
  /** Wraps the link to the node, to watch whether it answers. */
  watch?: (link: NodeLink) => NodeLink;
  claimEveryMs?: number;
  beatEveryMs?: number;
}

export function startDonor(options: DonorCommand): { donor: Donor; stop: () => void } {
  const http = new HttpNodeLink({ url: options.nodeUrl, key: options.key });
  const link = options.watch?.(http) ?? http;
  const { runner, workspaces } = options.runner(systemClock, link);
  const donor = new Donor({
    key: options.key,
    link,
    runner,
    workspaces,
    policy: options.policy,
    ...(options.newPolicy === undefined ? {} : { newPolicy: options.newPolicy }),
    ...(options.onEvent === undefined ? {} : { onEvent: options.onEvent }),
    clock: systemClock,
    random: systemRandom,
    ...(options.claimEveryMs === undefined ? {} : { claimEveryMs: options.claimEveryMs }),
    ...(options.beatEveryMs === undefined ? {} : { beatEveryMs: options.beatEveryMs }),
  });
  donor.start();
  return { donor, stop: () => donor.stop() };
}

/** A file of variables for an agent CLI: it may hold a provider's token, so only its owner may read it. */
function readEnvFile(path: string | undefined): Record<string, string> {
  if (path === undefined) return {};
  try {
    if ((statSync(path).mode & 0o077) !== 0) fail(`${path}: others can read it; it may hold a token: chmod 600 ${path}`);
    return parseClaudeEnv(readFileSync(path, 'utf8'));
  } catch (error) {
    fail(`${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function main(argv: string[]): Promise<void> {
  const values = flags(argv, {
    node: { type: 'string' },
    key: { type: 'string', default: 'donor.key' },
    policy: { type: 'string', default: 'policy.json' },
    runner: { type: 'string' },
    work: { type: 'string', default: 'nectary-work' },
    claude: { type: 'string', default: 'claude' },
    'claude-permission-mode': { type: 'string', default: 'acceptEdits' },
    'claude-env': { type: 'string' },
    'claude-config-dir': { type: 'string' },
    kimi: { type: 'string', default: 'kimi' },
    'kimi-env': { type: 'string' },
    codex: { type: 'string', default: 'codex' },
    'codex-env': { type: 'string' },
    plain: { type: 'boolean', default: false },
    'claim-every-ms': { type: 'string' },
    'beat-every-ms': { type: 'string' },
  });
  if (values.node === undefined) fail('--node <url> is required');
  const key = loadKey(values.key, systemRandom);
  const live = openLive(systemClock, values.plain);
  const host = values.runner === undefined;
  let file: PolicyFile;
  try {
    file = new PolicyFile({
      name: values.policy,
      read: () => readFileSync(values.policy, 'utf8'),
      parse: (text) => {
        const policy = parsePolicy(JSON.parse(text));
        const problem = host ? (hostPolicyProblem(policy) ?? installedProblem(policy, values.codex)) : null;
        if (problem !== null) throw new Error(problem);
        return policy;
      },
      // On the screen a line of stderr would be drawn over.
      say: (line) => (live.live ? live.log.add(systemClock.nowMs(), line) : void process.stderr.write(`${line}\n`)),
    });
  } catch (error) {
    fail(`${values.policy}: ${error instanceof Error ? error.message : String(error)}`);
  }
  let runner: RunnerFactory;
  if (values.runner === undefined) {
    const mode = values['claude-permission-mode'];
    if (!['acceptEdits', 'bypassPermissions', 'default', 'plan'].includes(mode)) fail(`--claude-permission-mode: not a mode: ${mode}`);
    const configDir = values['claude-config-dir'] === undefined ? undefined : resolve(values['claude-config-dir']);
    // Made by the CLI's login, never by the donor: a wrong path would read as "not logged in".
    if (configDir !== undefined && !existsSync(configDir)) fail(`--claude-config-dir: no such folder: ${configDir}`);
    runner = hostRunner(
      resolve(values.work),
      {
        claude: {
          bin: values.claude,
          permissionMode: mode as NonNullable<ClaudeAdapterOptions['permissionMode']>,
          env: readEnvFile(values['claude-env']),
          ...(configDir === undefined ? {} : { configDir }),
        },
        kimi: { bin: values.kimi, env: readEnvFile(values['kimi-env']) },
        codex: { bin: values.codex, env: readEnvFile(values['codex-env']) },
      },
      () => file.current,
    );
  } else {
    runner = ((await import(pathToFileURL(resolve(values.runner)).href)) as { default: RunnerFactory }).default;
  }
  process.stdout.write(`nectary donor ${key.id} working for ${values.node}\n`);
  let contact: ReturnType<typeof watchLink>['contact'] | null = null;
  const node = values.node;
  const { donor, stop } = startDonor({
    nodeUrl: node,
    key,
    policy: file.current,
    newPolicy: () => file.poll(),
    runner,
    onEvent: (event) => live.log.add(event.at_ms, donorEventText(event)),
    watch: (link) => {
      const watched = watchLink(link, systemClock, live.log);
      contact = watched.contact;
      return watched.link;
    },
    ...(values['claim-every-ms'] === undefined ? {} : { claimEveryMs: Number(values['claim-every-ms']) }),
    ...(values['beat-every-ms'] === undefined ? {} : { beatEveryMs: Number(values['beat-every-ms']) }),
  });
  onSignal(() => {
    live.stop();
    stop();
  });
  live.show((size) => donorLines({ id: key.id, node, contact: contact!, snapshot: donor.snapshot(), log: live.log, now_ms: systemClock.nowMs() }, size));
}

if (isMain(import.meta.url)) await main(process.argv.slice(2));
