// Runs a `command` job in a container of its own, from an image the donor's policy lists. The job
// sees its folder, a HOME and a /tmp of its own, and the image; nothing else of the donor's disk.
//
//   /job/work   the job's current directory: inputs, and out/
//   /job/home   HOME
//   /tmp        TMPDIR
//
// It runs as the donor's own user with no capabilities, within the CPU and memory the job asks for
// or, when it asks for none, what the policy gives one job.
//
// Network: none, unless the job names hosts and the policy says `any`. Docker cannot limit a
// container to some hosts, so a policy that lists hosts gets a container with no network rather
// than one with all of it. Inputs are fetched by the donor, outside the container, either way.
//
// The docker CLI is driven, not its API: what the donor's owner can run by hand is what runs here.

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { NectaryError, toHex, type Followup, type Job } from '../protocol/index.ts';
import type { Clock, Random } from '../ports.ts';
import { DiskWorkspace } from './disk-workspace.ts';
import { DEFAULT_GRACE_MS, MESSAGE_CHARS } from './host-runner.ts';
import type { Policy } from './policy.ts';
import type { RunHandle, RunOutcome, Runner, Workspace } from './runner.ts';

export interface DockerRunnerOptions {
  clock: Clock;
  /** Names the containers, so two donors on one machine never meet on a name. */
  random: Random;
  /** The donor's work folder: marks its containers, so a donor that starts again removes its own only. */
  root: string;
  policy: () => Policy;
  /** The docker command. Default `docker` on PATH. */
  docker?: string;
  /** Between asking the work to stop and killing it. Docker counts whole seconds. */
  graceMs?: number;
}

const LABEL = 'nectary.work';
const MAX_PROCESSES = 4096;
/** How long after the grace period a docker that does not answer is given up on. */
const STUCK_MS = 15_000;
/** An image pinned by digest, as the protocol wants it. Never starts with `-`, so it is no option. */
const PINNED = /^[a-z0-9][a-z0-9._\-/:]*@sha256:[0-9a-f]{64}$/;

/** What `docker inspect` says of a container that ended. */
interface State {
  Status: string;
  ExitCode: number;
  OOMKilled: boolean;
  Error: string;
}

interface Ran {
  code: number;
  stdout: string;
  stderr: string;
}

export class DockerRunner implements Runner {
  private readonly clock: Clock;
  private readonly random: Random;
  private readonly root: string;
  private readonly policy: () => Policy;
  private readonly docker: string;
  private readonly graceMs: number;

  constructor(options: DockerRunnerOptions) {
    this.clock = options.clock;
    this.random = options.random;
    this.root = options.root;
    this.policy = options.policy;
    this.docker = options.docker ?? 'docker';
    this.graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
  }

  run(job: Job, workspace: Workspace, onOutput: (chunk: string) => void, followup?: Followup): RunHandle {
    // Taken now: a policy that changes while the inputs come in is for the next run.
    const policy = this.policy();
    const name = `nectary-${job.job_id.slice(0, 12)}-${toHex(this.random.bytes(6))}`;
    let stopped = false;
    let current: ChildProcess | null = null;
    let created = false;
    let giveUp: (() => void) | null = null;
    let endEarly: (outcome: RunOutcome) => void = () => undefined;
    const early = new Promise<RunOutcome>((resolve) => (endEarly = resolve));

    const call = (args: string[], print?: (chunk: string) => void): Promise<Ran> =>
      this.call(args, (child) => (current = child), print);

    const stop = (): void => {
      if (stopped) return;
      stopped = true;
      if (!created) {
        // Fetching, pulling or creating: nothing of the job runs yet, and nothing will.
        current?.kill('SIGTERM');
        endEarly({ kind: 'stopped' });
        return;
      }
      const seconds = Math.ceil(this.graceMs / 1000);
      // Detached, so a donor that exits meanwhile does not leave the container running.
      const stopping = spawn(this.docker, ['stop', '--time', String(seconds), name], { stdio: 'ignore', detached: true });
      stopping.on('error', () => current?.kill('SIGKILL'));
      stopping.unref();
      giveUp = this.clock.after(this.graceMs + STUCK_MS, () => current?.kill('SIGKILL'));
    };

    const work = async (): Promise<RunOutcome> => {
      if (job.run.kind !== 'command') throw new Error('this donor runs agent jobs on its own machine only, not in Docker');
      if (followup !== undefined) throw new Error('a command job takes no follow-up');
      if (!(workspace instanceof DiskWorkspace)) throw new Error('the Docker runner needs a workspace on disk');
      const image = job.needs.image ?? policy.images[0];
      if (image === undefined || !PINNED.test(image)) throw new Error('no image pinned by digest to run the job in');

      onOutput('nectary: fetching inputs\n');
      const from = this.clock.nowMs();
      const fetched = <T extends RunOutcome>(outcome: T): T => ({ ...outcome, fetch_ms });
      let fetch_ms = 0;
      try {
        await workspace.stage(job);
      } catch (thrown) {
        fetch_ms = this.clock.nowMs() - from;
        const hash = thrown instanceof NectaryError && thrown.code === 'hash_mismatch';
        return fetched({
          kind: 'crashed',
          error: `could not put the inputs in place: ${messageOf(thrown)}`,
          reason: hash ? 'input_hash_mismatch' : 'input_fetch_failed',
        });
      }
      if (!stopped && (await call(['image', 'inspect', '--format', '{{.Id}}', image])).code !== 0 && !stopped) {
        onOutput(`nectary: pulling image ${image}\n`);
        const pulled = await call(['pull', image], onOutput);
        fetch_ms = this.clock.nowMs() - from;
        if (!stopped && pulled.code !== 0) return fetched({ kind: 'crashed', error: `could not pull ${image}: ${pulled.stderr.trim()}` });
      }
      fetch_ms = this.clock.nowMs() - from;
      if (stopped) return fetched({ kind: 'stopped' });

      const network = policy.egress === 'any' && job.needs.egress.length > 0;
      if (!network && job.needs.egress.length > 0) {
        onOutput('nectary: no network in the container: this donor limits which hosts a job may reach, and Docker cannot\n');
      }
      const limits = {
        cpu: job.needs.resources.cpu ?? policy.resources.cpu,
        memory_mb: job.needs.resources.memory_mb ?? policy.resources.memory_mb,
      };
      const [command, ...args] = job.run.argv;
      const made = await call([
        'create',
        '--name', name,
        '--label', `${LABEL}=${this.root}`,
        '--pull', 'never',
        '--init',
        '--network', network ? 'bridge' : 'none',
        '--user', `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`,
        '--cap-drop', 'ALL',
        '--security-opt', 'no-new-privileges',
        '--pids-limit', String(MAX_PROCESSES),
        '--cpus', String(limits.cpu),
        '--memory', `${limits.memory_mb}m`,
        // The same as the memory: no swap on top of it.
        '--memory-swap', `${limits.memory_mb}m`,
        ...(job.needs.resources.gpu === true ? ['--gpus', 'all'] : []),
        '--mount', `type=bind,src=${workspace.work},dst=/job/work`,
        '--mount', `type=bind,src=${workspace.home},dst=/job/home`,
        '--mount', `type=bind,src=${workspace.tmp},dst=/tmp`,
        '--workdir', '/job/work',
        '--env', 'HOME=/job/home',
        '--env', 'TMPDIR=/tmp',
        // The image's own entrypoint would wrap the job's command.
        `--entrypoint=${command}`,
        image,
        ...args,
      ]);
      if (stopped) return fetched({ kind: 'stopped' });
      if (made.code !== 0) return fetched({ kind: 'crashed', error: `could not create the container: ${made.stderr.trim()}` });

      let tail = '';
      created = true;
      const started = await call(['start', '--attach', name], (chunk) => {
        tail = (tail + chunk).slice(-MESSAGE_CHARS);
        onOutput(chunk);
      });
      if (stopped) return fetched({ kind: 'stopped' });
      const state = await this.state(name);
      if (state === null || state.Status !== 'exited') {
        return fetched({ kind: 'crashed', error: `lost the container${state === null ? '' : ` (${state.Status})`}: ${started.stderr.trim().slice(-MESSAGE_CHARS)}` });
      }
      if (state.OOMKilled) {
        const line = `nectary: the job went over its ${limits.memory_mb} MB of memory\n`;
        tail += line;
        onOutput(line);
      }
      return fetched({ kind: 'exited', code: state.ExitCode, message: tail });
    };

    const ended = work()
      .catch((thrown: unknown): RunOutcome => ({ kind: 'crashed', error: messageOf(thrown) }))
      .then(async (result) => {
        giveUp?.();
        // By name, and also after a stop during `create`: it may have been made all the same.
        await this.call(['rm', '--force', '--volumes', name]).catch(() => undefined);
        return result;
      });
    return { outcome: Promise.race([ended, early]), stop };
  }

  /** Removes the containers a donor of this work folder left when it stopped. */
  removeLeftovers(): void {
    const listed = spawnSync(this.docker, ['ps', '--all', '--quiet', '--filter', `label=${LABEL}=${this.root}`], { encoding: 'utf8', timeout: STUCK_MS });
    const ids = (listed.stdout ?? '').split('\n').filter((id) => id !== '');
    if (ids.length > 0) spawnSync(this.docker, ['rm', '--force', '--volumes', ...ids], { stdio: 'ignore', timeout: 2 * STUCK_MS });
  }

  private async state(name: string): Promise<State | null> {
    const ran = await this.call(['inspect', '--type', 'container', '--format', '{{json .State}}', name]);
    if (ran.code !== 0) return null;
    return JSON.parse(ran.stdout) as State;
  }

  private call(args: string[], started: (child: ChildProcess) => void = () => undefined, print?: (chunk: string) => void): Promise<Ran> {
    return new Promise((resolve, reject) => {
      const child = spawn(this.docker, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      started(child);
      const kept = { stdout: '', stderr: '' };
      for (const which of ['stdout', 'stderr'] as const) {
        const decoder = new TextDecoder();
        const read = (chunk: string): void => {
          if (chunk === '') return;
          kept[which] = (kept[which] + chunk).slice(-64 * 1024);
          print?.(chunk);
        };
        child[which].on('data', (bytes: Buffer) => read(decoder.decode(bytes, { stream: true })));
        child[which].on('end', () => read(decoder.decode()));
      }
      child.on('error', (error) => reject(new Error(`could not run ${this.docker}: ${error.message}`)));
      child.on('close', (code) => resolve({ code: code ?? -1, ...kept }));
    });
  }
}

/** Why Docker on this machine cannot run jobs, or null. */
export function dockerProblem(docker = 'docker'): string | null {
  const ran = spawnSync(docker, ['version', '--format', '{{.Server.Version}} {{.Server.Os}}'], { encoding: 'utf8', timeout: STUCK_MS });
  if (ran.error !== undefined) return `cannot run ${docker}: ${ran.error.message}`;
  if (ran.status !== 0) return `docker does not answer: ${ran.stderr.trim()}`;
  return ran.stdout.trim().endsWith('linux') ? null : `docker runs ${ran.stdout.trim()} containers, not linux`;
}

export function isPinnedImage(image: string): boolean {
  return PINNED.test(image);
}

/** Sends each job to Docker or to the donor's own machine, and says in the outcome which it was. */
export class SandboxRunner implements Runner {
  private readonly runners: { docker: Runner; host: Runner };
  private readonly choose: (job: Job) => 'docker' | 'host';

  constructor(runners: { docker: Runner; host: Runner }, choose: (job: Job) => 'docker' | 'host') {
    this.runners = runners;
    this.choose = choose;
  }

  run(job: Job, workspace: Workspace, onOutput: (chunk: string) => void, followup?: Followup): RunHandle {
    const sandbox = this.choose(job);
    const handle = this.runners[sandbox].run(job, workspace, onOutput, followup);
    return { outcome: handle.outcome.then((outcome) => ({ ...outcome, sandbox })), stop: () => handle.stop() };
  }
}

function messageOf(thrown: unknown): string {
  return thrown instanceof Error ? thrown.message : String(thrown);
}
