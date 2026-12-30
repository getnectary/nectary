// Runs a job in a container of its own, from an image the worker's policy lists. The job sees its
// folder, a HOME and a /tmp of its own, and the image; nothing else of the worker's disk.
//
//   /job/work   the job's current directory: inputs, and out/
//   /job/home   HOME
//   /tmp        TMPDIR
//
// It runs as the worker's own user with no capabilities, within the CPU and memory the job asks for
// or, when it asks for none, what the policy gives one job.
//
// Network: none. A job that names hosts the policy lets it reach finds an HTTP proxy on its loopback,
// told of by the usual variables, and nothing else: its container shares the loopback of a second one,
// also with no network, whose only tie is a pipe to the worker's process, where the proxy decides
// (`relay.ts`, `egress-proxy.ts`). Inputs are fetched by the worker, outside the container, either way.
//
// An agent's CLI finds its provider on that same port, where the worker adds its credential
// (`credential-proxy.ts`): the container holds only a token that dies with the run. A login no proxy can
// add goes in, with its provider's hosts open, and `secret-guard.ts` looks for it in all that comes out.
// The CLI keeps its session in the job's HOME, so a follow-up goes on with it from a new container.
//
// A job that brings a setup runs in what the setup made of its image: a container of the worker's runs it once, as
// root and with the image open to writing, sees nothing of the job's files, and is kept as an image of this machine
// for every job that asks for the same over the same image. The job then runs in it as in any other.
//
// A job that asks for Docker, of a queen the policy gives it to, gets a daemon of its own: a third container, privileged,
// that shares the loopback of the other two and has the job's folders at the same places, so a port the job publishes is
// on its own localhost and a folder it mounts is the one it sees. The job reaches it by a socket in a volume the two
// share, and the daemon pulls through the job's proxy: it has the job's hosts and no other. It ends with the job, and
// all it started with it.
//
// The docker CLI is driven, not its API: what the worker's owner can run by hand is what runs here.

import { existsSync, mkdirSync, readFileSync, statfsSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { dirname, join } from 'node:path';
import { NectaryError, sha256Hex, toHex, utf8, type Followup, type Job } from '../protocol/index.ts';
import type { Clock, Random } from '../ports.ts';
import type { AgentAdapter, AgentReader, AgentTurn, Contained, ContainedLogin, InsideContainer } from './adapters/adapter.ts';
import { contextTurn, type Room, saveSession, turnFor } from './agent-turn.ts';
import { CARDS_FILE, CARDS_HOOK, CARDS_HOOK_PROGRAM, cardsFrom, LOOK_FOR_CARDS } from './cards.ts';
import { CredentialProxy } from './credential-proxy.ts';
import { DiskWorkspace } from './disk-workspace.ts';
import { EgressProxy, type EgressProxyOptions } from './egress-proxy.ts';
import { fullImageName, GuestImages, type DockerCall, type Ran, type Taken } from './guest-images.ts';
import { DEFAULT_GRACE_MS, MESSAGE_CHARS } from './host-runner.ts';
import { bytesSaid, DEFAULT_JOB_CACHE_BYTES, isCachePlace, JobCaches } from './job-caches.ts';
import { agentToolsFor, DEFAULT_MAX_PULL_S, dockerAdaptersFor, getsDocker, hostsFor, isGuestImage, type Policy } from './policy.ts';
import { LentLogin, LOGIN_FOLDER, loginFolder } from './lent-login.ts';
import { Mux } from './relay.ts';
import type { RunHandle, RunOutcome, Runner, Workspace } from './runner.ts';
import { SecretGuard } from './secret-guard.ts';

export interface DockerRunnerOptions {
  clock: Clock;
  /** Names the containers, so two workers on one machine never meet on a name. */
  random: Random;
  /** The worker's work folder: marks its containers, so a worker that starts again removes its own only. */
  root: string;
  policy: () => Policy;
  /** The docker command. Default `docker` on PATH. */
  docker?: string;
  /** Between asking the work to stop and killing it. Docker counts whole seconds. */
  graceMs?: number;
  /** How the job's proxy looks up and judges addresses, for tests. */
  egress?: Pick<EgressProxyOptions, 'lookup' | 'reachable'>;
  /** Agent CLIs this worker drives, as they are set up when a run starts. Without one, agent jobs end `crashed`. */
  adapters?: AgentAdapter[] | (() => AgentAdapter[]);
  /** Told what docker itself said when it failed, for the worker's log: never sent to a queen. */
  onProblem?: (text: string) => void;
}

/** node:24-alpine, for amd64 and arm64: small, and it runs the relay as it is written. */
export const DEFAULT_RELAY_IMAGE = 'node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f';
/** docker:29-dind, for amd64 and arm64. */
export const DEFAULT_DOCKER_IMAGE = 'docker:29-dind@sha256:2e5afaf0dca61bfd7da2939d4d446772b9fdcd2f9da0d18a4613d4a454dfb30c';
/** Where the job finds the socket of its daemon: in a volume of its own, since a socket does not live in every folder a machine shares with Docker. */
const DOCKER_SOCKET = '/run/nectary/docker.sock';
/** How long a daemon may take to answer, its image being there already. */
const DOCKER_START_MS = 60_000;
const DOCKER_ASK_EVERY_MS = 250;
/** Hosts refused that the job's output names, each once. */
const MAX_REFUSED_SAID = 20;

/** Where the job's container has something of its own mounted already. */
const OWN_MOUNTS = ['/tmp', '/var/tmp', '/job', '/job/work', '/job/home', LOGIN_FOLDER];

const LABEL = 'nectary.work';
const MAX_PROCESSES = 4096;
/** How long after the grace period a docker that does not answer is given up on. */
const STUCK_MS = 15_000;
/** How long the relay may take to listen, its image being there already. */
const RELAY_START_MS = 60_000;
/** An image pinned by digest, as the protocol wants it. Never starts with `-`, so it is no option. */
const PINNED = /^[a-z0-9][a-z0-9._\-/:]*@sha256:[0-9a-f]{64}$/;

/** What `docker inspect` says of a container that ended. */
interface State {
  Status: string;
  ExitCode: number;
  OOMKilled: boolean;
  Error: string;
}

/** The way out of one job's container. */
interface Relay {
  /** The container whose network the job's shares. */
  container: string;
  port: number;
  close: () => void;
}

/** What one run executes, and for an agent how its output is read. */
interface Plan {
  image: string;
  argv: string[];
  env: Record<string, string>;
  stdin: string | null;
  agent: { adapter: string; turn: AgentTurn; reader: AgentReader } | null;
}

/** Docker Desktop keeps no sight of a folder that was deleted and made again under the same name, as when the worker is installed anew. */
const unseen = (stderr: string): string => (/bind source path does not exist/.test(stderr) ? "Docker does not see this worker's folder, though it is there; if it was deleted and made again, start Docker Desktop again. Docker says: " : '');

type Print = (chunk: string, from: 'stdout' | 'stderr') => void;

export class DockerRunner implements Runner {
  private readonly clock: Clock;
  private readonly random: Random;
  private readonly root: string;
  private readonly policy: () => Policy;
  private readonly docker: string;
  private readonly graceMs: number;
  private readonly onProblem: (text: string) => void;
  private readonly egress: Pick<EgressProxyOptions, 'lookup' | 'reachable'>;
  private readonly adapters: () => AgentAdapter[];
  private readonly guests: GuestImages;
  /** The folders that jobs ask to find again. */
  readonly caches: JobCaches;

  constructor(options: DockerRunnerOptions) {
    this.clock = options.clock;
    this.random = options.random;
    this.root = options.root;
    this.policy = options.policy;
    this.docker = options.docker ?? 'docker';
    this.graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
    this.onProblem = options.onProblem ?? (() => undefined);
    this.egress = options.egress ?? {};
    const adapters = options.adapters ?? [];
    this.adapters = typeof adapters === 'function' ? adapters : () => adapters;
    this.caches = new JobCaches({ root: join(this.root, 'kept'), clock: this.clock, maxBytes: () => options.policy().job_cache_bytes ?? DEFAULT_JOB_CACHE_BYTES });
    this.guests = new GuestImages({
      file: join(this.root, 'guest-images.json'),
      clock: this.clock,
      // The default image of the way out is nobody's guest either, listed or not.
      policy: () => ({ relay_image: DEFAULT_RELAY_IMAGE, docker_image: DEFAULT_DOCKER_IMAGE, ...this.policy() }),
      docker: (args) => this.call(args),
      freeBytes: () => this.freeBytes(),
      ...(options.onProblem === undefined ? {} : { log: options.onProblem }),
    });
  }

  run(job: Job, workspace: Workspace, onOutput: (chunk: string) => void, followup?: Followup): RunHandle {
    // Taken now: a policy that changes while the inputs come in is for the next run.
    const policy = this.policy();
    const name = `nectary-${job.job_id.slice(0, 12)}-${toHex(this.random.bytes(6))}`;
    let stopped = false;
    let current: ChildProcess | null = null;
    let created = false;
    let giveUp: (() => void) | null = null;
    let relay: Relay | null = null;
    let credential: CredentialProxy | null = null;
    let guest: string | null = null;
    let prepared: string | null = null;
    let guard: SecretGuard | null = null;
    let lent: LentLogin | null = null;
    let guarding: string[] = [];
    let daemon = false;
    const ownDocker = getsDocker(job, policy);
    const [uid, gid] = [process.getuid?.() ?? 1000, process.getgid?.() ?? 1000];
    const kept: string[] = [];
    let endEarly: (outcome: RunOutcome) => void = () => undefined;
    const early = new Promise<RunOutcome>((resolve) => (endEarly = resolve));

    const call = (args: string[], print?: Print, stdin?: string | null): Promise<Ran> =>
      this.call(args, (child) => (current = child), print, stdin);

    const stop = (): void => {
      if (stopped) return;
      stopped = true;
      if (!created) {
        // Fetching, pulling or creating: nothing of the job runs yet, and nothing will.
        current?.kill('SIGTERM');
        endEarly({ kind: 'stopped', unbegun: true });
        return;
      }
      const seconds = Math.ceil(this.graceMs / 1000);
      // Detached, so a worker that exits meanwhile does not leave the container running.
      const stopping = spawn(this.docker, ['stop', '--time', String(seconds), name], { stdio: 'ignore', detached: true });
      stopping.on('error', () => current?.kill('SIGKILL'));
      stopping.unref();
      giveUp = this.clock.after(this.graceMs + STUCK_MS, () => current?.kill('SIGKILL'));
    };

    const work = async (): Promise<RunOutcome> => {
      if (job.run.kind === 'command' && followup !== undefined) throw new Error('a command job takes no follow-up');
      if (!(workspace instanceof DiskWorkspace)) throw new Error('the Docker runner needs a workspace on disk');
      const planned = this.plan(job, workspace, policy, followup);
      const { image } = planned;
      const login = planned.contained !== null && 'secrets' in planned.contained ? planned.contained : null;
      if (login !== null) guard = new SecretGuard((guarding = Object.values(login.secrets)));
      if (!PINNED.test(image)) throw new Error('no image pinned by digest to run the job in');

      // A follow-up continues in the folder as the work left it: inputs are put in place once.
      if (followup === undefined) onOutput('nectary: fetching inputs\n');
      const from = this.clock.nowMs();
      const fetched = <T extends RunOutcome>(outcome: T): T => ({ ...outcome, fetch_ms });
      let fetch_ms = 0;
      try {
        if (followup === undefined) await workspace.stage(job, () => stopped);
      } catch (thrown) {
        fetch_ms = this.clock.nowMs() - from;
        const hash = thrown instanceof NectaryError && thrown.code === 'hash_mismatch';
        return fetched({
          kind: 'crashed',
          error: `could not put the inputs in place: ${messageOf(thrown)}`,
          reason: hash ? 'input_hash_mismatch' : 'input_fetch_failed',
        });
      }
      const hosts = [...hostsFor(job, policy), ...(login?.hosts ?? [])];
      const relayImage = policy.relay_image ?? DEFAULT_RELAY_IMAGE;
      const dockerImage = policy.docker_image ?? DEFAULT_DOCKER_IMAGE;
      if (ownDocker && !PINNED.test(dockerImage)) throw new Error('docker_image of the policy is not pinned by digest');
      // The daemon is on the loopback the relay holds, with or without hosts to reach.
      const needsRelay = hosts.length > 0 || planned.contained !== null || ownDocker;
      let volumes: string[] = [];
      const held: DockerCall = (args, print, timeoutMs, killer) =>
        stopped
          ? Promise.resolve({ code: -1, stdout: '', stderr: 'stopped' })
          : this.call(
              args,
              (child) => {
                current = child;
                killer?.(() => void child.kill('SIGKILL'));
              },
              print,
              null,
              timeoutMs,
            );
      if (isGuestImage(job, policy)) {
        guest = image;
        const taken = await this.guests.take(image, held, onOutput);
        fetch_ms = this.clock.nowMs() - from;
        if (stopped) return fetched({ kind: 'stopped' });
        if (taken.kind === 'refused') return fetched({ kind: 'refused', reason: 'policy_image', message: taken.why });
        if (taken.kind === 'failed') return fetched({ kind: 'crashed', error: taken.why });
        volumes = taken.volumes.map((path) => path.replace(/\/+$/, '')).filter((path) => path !== '' && !OWN_MOUNTS.includes(path));
      }
      for (const wanted of [...(guest === null ? [image] : []), ...(needsRelay ? [relayImage] : []), ...(ownDocker ? [dockerImage] : [])]) {
        if (stopped || (await call(['image', 'inspect', '--format', '{{.Id}}', wanted])).code === 0 || stopped) continue;
        onOutput(`nectary: pulling image ${wanted}\n`);
        const pulled = await call(['pull', wanted], onOutput);
        fetch_ms = this.clock.nowMs() - from;
        if (!stopped && pulled.code !== 0) return fetched({ kind: 'crashed', error: `could not pull ${wanted}: ${pulled.stderr.trim()}` });
      }
      fetch_ms = this.clock.nowMs() - from;
      if (stopped) return fetched({ kind: 'stopped' });

      const token = toHex(this.random.bytes(32));
      if (planned.contained !== null && 'credential' in planned.contained) {
        credential = new CredentialProxy({ provider: planned.contained.provider, credential: planned.contained.credential, token });
      }
      if (needsRelay) {
        const own = credential;
        relay = await this.openRelay(`${name}-net`, relayImage, { hosts, ...(own === null ? {} : { own: (req, res) => own.handle(req, res) }) }, onOutput, (child) => (current = child));
        if (stopped) return fetched({ kind: 'stopped' });
      }
      const cards = job.needs.resources.gpu === true || (job.needs.resources.gpus ?? []).length > 0;
      const limits: Room = {
        cpu: job.needs.resources.cpu ?? policy.resources.cpu,
        memory_mb: job.needs.resources.memory_mb ?? policy.resources.memory_mb,
      };
      const plan = planned.ready(relay === null ? null : { home: '/job/home', address: `http://127.0.0.1:${relay.port}`, token }, limits);
      const { setup } = job.needs;
      let runIn = image;
      if (setup !== undefined) {
        // By what makes it: the same setup over the same image is the same image, whichever job brings it.
        prepared = `nectary-setup:${sha256Hex(utf8(`${fullImageName(image)}\n${setup}`)).slice(0, 40)}`;
        const into = prepared;
        let exit: number | null = null;
        const taken = await this.guests.made(
          into,
          () => this.prepare({ box: `${name}-setup`, image, into, setup, relay, limits, limitMs: (policy.max_pull_s ?? DEFAULT_MAX_PULL_S) * 1000 }, onOutput, (child) => (current = child), () => stopped, (code) => (exit = code)),
          held,
        );
        fetch_ms = this.clock.nowMs() - from;
        if (stopped) return fetched({ kind: 'stopped' });
        if (taken.kind === 'refused') return fetched({ kind: 'refused', reason: 'policy_image', message: taken.why });
        if (taken.kind === 'failed') return fetched({ kind: 'crashed', error: taken.why, ...(exit === null ? {} : { reason: 'command_exit_nonzero' as const }) });
        runIn = into;
      }
      if (stopped) return fetched({ kind: 'stopped' });
      if (ownDocker) {
        daemon = true;
        const failed = await this.startDaemon({ name, image: dockerImage, relay: relay!, workspace, limits, gid, cards }, onOutput, (child) => (current = child), () => stopped);
        fetch_ms = this.clock.nowMs() - from;
        if (stopped) return fetched({ kind: 'stopped' });
        if (failed !== null) return fetched({ kind: 'crashed', error: failed });
      }
      const caches = this.mountCaches(job, workspace, kept, onOutput);
      const [command, ...args] = plan.argv;
      const secrets = login?.secrets ?? {};
      const file = login?.file;
      if (file !== undefined) {
        // At the last moment: another run may have renewed it since this one began.
        lent = new LentLogin(file, loginFolder(workspace.dir));
        guard = new SecretGuard((guarding = [...guarding, ...lent.secrets]));
      }
      const made = await this.call([
        'create',
        '--name', name,
        '--label', `${LABEL}=${this.root}`,
        '--pull', 'never',
        '--init',
        ...(plan.stdin === null ? [] : ['--interactive']),
        // Nothing is written but in the mounts below, which the worker measures.
        '--read-only',
        // For the programs that insist on it: in memory, within the job's limit.
        '--tmpfs', '/var/tmp',
        // A volume the image declares would be a way to write on the worker's disk that nobody measures.
        ...volumes.flatMap((path) => ['--tmpfs', path]),
        '--network', relay === null ? 'none' : `container:${relay.container}`,
        '--user', `${uid}:${gid}`,
        '--cap-drop', 'ALL',
        '--security-opt', 'no-new-privileges',
        '--pids-limit', String(MAX_PROCESSES),
        '--cpus', String(limits.cpu),
        '--memory', `${limits.memory_mb}m`,
        // The same as the memory: no swap on top of it.
        '--memory-swap', `${limits.memory_mb}m`,
        ...(cards ? ['--gpus', 'all'] : []),
        '--mount', `type=bind,src=${workspace.work},dst=/job/work`,
        '--mount', `type=bind,src=${workspace.home},dst=/job/home`,
        '--mount', `type=bind,src=${workspace.tmp},dst=/tmp`,
        ...(file === undefined ? [] : ['--mount', `type=bind,src=${loginFolder(workspace.dir)},dst=${LOGIN_FOLDER}`, '--env', `${file.variable}=${LOGIN_FOLDER}`]),
        // After the job's own folders: one may be inside them.
        ...caches.flatMap((mount) => ['--mount', mount]),
        ...(ownDocker ? ['--mount', `type=volume,src=${name}-docker,dst=${DOCKER_SOCKET.slice(0, DOCKER_SOCKET.lastIndexOf('/'))}`, '--env', `DOCKER_HOST=unix://${DOCKER_SOCKET}`] : []),
        '--workdir', '/job/work',
        '--env', 'HOME=/job/home',
        '--env', 'TMPDIR=/tmp',
        // `--cpus` limits the time and hides no processor: these are what nproc, OpenMP and Python count by before they look.
        '--env', `OMP_NUM_THREADS=${limits.cpu}`,
        '--env', `PYTHON_CPU_COUNT=${limits.cpu}`,
        ...(relay === null ? [] : proxyEnv(relay.port, ownDocker).flatMap((variable) => ['--env', variable])),
        ...Object.entries(plan.env).flatMap(([variable, value]) => ['--env', `${variable}=${value}`]),
        // By name: docker's arguments are in the process list, its environment is not.
        ...Object.keys(secrets).flatMap((variable) => ['--env', variable]),
        // The image's own entrypoint would wrap the job's command.
        `--entrypoint=${command}`,
        runIn,
        ...args,
      ], (child) => (current = child), undefined, null, undefined, secrets);
      if (stopped) return fetched({ kind: 'stopped' });
      if (made.code !== 0) return fetched({ kind: 'crashed', error: `could not create the container: ${unseen(made.stderr)}${made.stderr.trim()}` });

      let tail = '';
      created = true;
      const { agent } = plan;
      const started = await call(
        ['start', '--attach', ...(plan.stdin === null ? [] : ['--interactive']), name],
        (chunk, from) => {
          const read = agent === null ? chunk : agent.reader[from](chunk);
          const shown = guard === null ? read : guard.mask(read);
          if (shown === '') return;
          tail = (tail + shown).slice(-MESSAGE_CHARS);
          onOutput(shown);
        },
        plan.stdin,
      );
      if (agent !== null && agent.reader.session !== null) saveSession(workspace, agent, agent.reader.session, 'docker');
      if (stopped) return fetched({ kind: 'stopped' });
      const state = await this.state(name);
      if (state === null || state.Status !== 'exited') {
        return fetched({ kind: 'crashed', error: `lost the container${state === null ? '' : ` (${state.Status})`}: ${started.stderr.trim().slice(-MESSAGE_CHARS)}` });
      }
      if (state.OOMKilled) {
        const line = `nectary: the job went over its ${limits.memory_mb} MB of memory\n`;
        tail += line;
        agent?.reader.stderr(line);
        onOutput(line);
      }
      if (agent !== null) return fetched(agent.reader.end(state.ExitCode));
      return fetched({ kind: 'exited', code: state.ExitCode, message: tail });
    };

    const ended = work()
      .catch((thrown: unknown): RunOutcome => ({ kind: 'crashed', error: messageOf(thrown) }))
      .then(async (result) => {
        giveUp?.();
        credential?.close();
        relay?.close();
        // What a container of the daemon wrote in the job's folders as root is the job's: the worker reads `out/` and empties them as itself.
        if (daemon) await this.call(['exec', `${name}-docker`, 'chown', '-R', `${uid}:${gid}`, '/job/work', '/job/home', '/tmp'], undefined, undefined, null, STUCK_MS).catch(() => undefined);
        // By name, and also after a stop during `create`: it may have been made all the same.
        await this.call(['rm', '--force', '--volumes', name, ...(job.run.kind === 'command' && hostsFor(job, policy).length === 0 && !ownDocker ? [] : [`${name}-net`]), ...(job.needs.setup === undefined ? [] : [`${name}-setup`]), ...(ownDocker ? [`${name}-docker`] : [])]).catch(() => undefined);
        if (ownDocker) await this.call(['volume', 'rm', '--force', `${name}-docker`]).catch(() => undefined);
        if (prepared !== null) await this.guests.release(prepared).catch(() => undefined);
        if (guest !== null) await this.guests.release(guest).catch(() => undefined);
        // Not waited for: to measure a large one takes a while, and the job is over.
        if (kept.length > 0) void this.caches.release(job.queen, kept);
        if (lent !== null) {
          try {
            guard = new SecretGuard([...guarding, ...lent.takeBack()]);
          } catch (thrown) {
            this.onProblem(`the login that job ${job.job_id.slice(0, 8)} was lent could not be brought back, and may have to be made again: ${messageOf(thrown)}`);
          }
        }
        const said = guard === null ? result : guarded(result, guard, workspace, job.needs.max_out_bytes);
        return created ? said : { ...said, unbegun: true as const };
      });
    return { outcome: Promise.race([ended, early]), stop };
  }

  /**
   * The mounts of the caches the job names, and a line for each so that whoever sent it knows what it found. `kept`
   * gets the names of those it now has. Where a folder of the job's own is above one, the place is made in it first:
   * docker would make it as root.
   */
  private mountCaches(job: Job, workspace: DiskWorkspace, kept: string[], onOutput: (chunk: string) => void): string[] {
    const own: Array<[string, string]> = [['/job/work', workspace.work], ['/job/home', workspace.home], ['/tmp', workspace.tmp]];
    return job.needs.caches.flatMap(({ name, path }) => {
      const dst = path.replace(/\/+$/, '');
      if (!isCachePlace(dst) || OWN_MOUNTS.includes(dst)) {
        onOutput(`nectary: cache ${name}: ${path} is no place for one, and the job runs without it\n`);
        return [];
      }
      const taken = this.caches.take(job.queen, name);
      if (taken === null) {
        onOutput(`nectary: cache ${name}: this worker keeps none, and the job runs without it\n`);
        return [];
      }
      kept.push(name);
      for (const [inside, here] of own) if (dst.startsWith(`${inside}/`)) mkdirSync(join(here, dst.slice(inside.length + 1)), { recursive: true });
      onOutput(`nectary: cache ${name} at ${dst}: ${taken.before === null ? 'new, and kept for the next job' : `${bytesSaid(taken.before)} from before`}\n`);
      return [`type=bind,src=${taken.src},dst=${dst}`];
    });
  }

  /**
   * What the run needs settled before anything is fetched. `ready` gives the rest once the way out is
   * open: an agent's CLI is told of an address and a token that exist only then.
   */
  private plan(job: Job, space: DiskWorkspace, policy: Policy, followup: Followup | undefined): { image: string; contained: Contained | ContainedLogin | null; ready: (at: InsideContainer | null, room: Room) => Plan } {
    if (job.run.kind === 'command') {
      const { argv } = job.run;
      const image = job.needs.image ?? policy.images[0] ?? '';
      return { image, contained: null, ready: () => ({ image, argv, env: {}, stdin: null, agent: null }) };
    }
    const able = dockerAdaptersFor(job, policy);
    if (able.length === 0) throw new Error(`this worker has no image to run ${job.run.adapters.join(', ')} in`);
    const { adapter, turn: asked } = turnFor(job, this.adapters().filter(({ name }) => able.includes(name)), space, 'docker', agentToolsFor(policy, job), followup);
    const contained = adapter.contained?.() ?? `${adapter.name} cannot run in a container`;
    if (typeof contained === 'string') throw new Error(contained);
    const image = job.needs.image ?? policy.agent_images?.[adapter.name]?.[0] ?? '';
    const ready = (at: InsideContainer | null, room: Room): Plan => {
      if (at === null) throw new Error('no way to the provider');
      const inside = contained.inside(at);
      const turn = contextTurn(asked, job, space, room);
      return { image, argv: inside.command(turn), env: inside.env(), stdin: inside.stdin?.(turn) ?? turn.instructions, agent: { adapter: adapter.name, turn, reader: inside.reader() } };
    };
    return { image, contained, ready };
  }

  /**
   * Runs a setup over `image` and keeps what comes out as `into`. Null when it is made; else why not. The container
   * is root over a copy of the image it may write in, with what docker gives any container to install with, and
   * nothing of the worker's disk nor of the job's files: what it makes depends on the image and the setup alone.
   * Its network is the job's: the hosts the job names and the policy lets it reach, through the proxy.
   */
  private async prepare(
    the: { box: string; image: string; into: string; setup: string; relay: Relay | null; limits: { cpu: number; memory_mb: number }; limitMs: number },
    onOutput: (chunk: string) => void,
    started: (child: ChildProcess) => void,
    stopped: () => boolean,
    exited: (code: number) => void,
  ): Promise<Taken | null> {
    const { box, relay, limits } = the;
    const drop = (): Promise<unknown> => this.call(['rm', '--force', '--volumes', box]).catch(() => undefined);
    onOutput('nectary: running the setup, once: what it makes is kept for the jobs that bring the same\n');
    // In the script and not in the container's environment, which would stay in the image: the proxy is of this run alone.
    const way = relay === null ? '' : proxyEnv(relay.port).map((variable) => `export ${variable.slice(0, variable.indexOf('='))}='${variable.slice(variable.indexOf('=') + 1).replaceAll("'", "'\\''")}'\n`).join('');
    const created = await this.call([
      'create',
      '--name', box,
      '--label', `${LABEL}=${this.root}`,
      '--pull', 'never',
      '--init',
      '--network', relay === null ? 'none' : `container:${relay.container}`,
      '--user', '0:0',
      '--security-opt', 'no-new-privileges',
      '--pids-limit', String(MAX_PROCESSES),
      '--cpus', String(limits.cpu),
      '--memory', `${limits.memory_mb}m`,
      '--memory-swap', `${limits.memory_mb}m`,
      '--workdir', '/',
      '--entrypoint=/bin/sh',
      the.image,
      '-c', `${way}${the.setup}`,
    ], started);
    if (stopped()) return drop().then(() => ({ kind: 'failed', why: 'stopped' }));
    if (created.code !== 0) return drop().then(() => ({ kind: 'failed', why: `could not create the container of the setup: ${created.stderr.trim()}` }));
    const from = this.clock.nowMs();
    await this.call(['start', '--attach', box], started, (chunk) => onOutput(chunk), null, the.limitMs);
    if (stopped()) return drop().then(() => ({ kind: 'failed', why: 'stopped' }));
    const state = await this.state(box);
    if (state === null || state.Status !== 'exited') {
      const late = this.clock.nowMs() - from >= the.limitMs;
      return drop().then(() => ({ kind: 'failed', why: late ? `the setup took longer than the ${the.limitMs / 1000} s this worker gives one` : `lost the container of the setup${state === null ? '' : ` (${state.Status})`}` }));
    }
    if (state.ExitCode !== 0) {
      exited(state.ExitCode);
      const why = state.OOMKilled ? `the setup went over its ${limits.memory_mb} MB of memory` : `the setup ended with code ${state.ExitCode}: what it printed last is in the logs`;
      return drop().then(() => ({ kind: 'failed', why }));
    }
    const kept = await this.call(['commit', box, the.into], started);
    await drop();
    if (stopped()) return { kind: 'failed', why: 'stopped' };
    return kept.code === 0 ? null : { kind: 'failed', why: `could not keep what the setup made: ${kept.stderr.trim()}` };
  }

  /**
   * Starts the daemon of one job and waits until it answers. Null when it does; else why not. Privileged, as a daemon
   * must be to run containers; on the loopback of the relay, so it reaches what the job may and no more; within the
   * job's limits again, for what it runs. The job's folders are where the job has them: a path it gives the daemon is
   * that same folder. `gid`: the group the job runs as, which may then use the socket. `cards`: whether the job has those
   * of the machine, and so the containers it starts may.
   */
  private async startDaemon(
    the: { name: string; image: string; relay: Relay; workspace: DiskWorkspace; limits: Room; gid: number; cards: boolean },
    onOutput: (chunk: string) => void,
    started: (child: ChildProcess) => void,
    stopped: () => boolean,
  ): Promise<string | null> {
    const box = `${the.name}-docker`;
    const { workspace, limits } = the;
    // Beside the job's own folders, which it can write.
    const hook = join(workspace.dir, 'nvidia-cdi-hook');
    if (the.cards) writeFileSync(hook, CARDS_HOOK_PROGRAM, { mode: 0o755 });
    onOutput('nectary: starting a Docker of its own for this job: what it runs there ends with the job\n');
    const volume = await this.call(['volume', 'create', '--label', `${LABEL}=${this.root}`, box], started);
    if (stopped()) return null;
    if (volume.code !== 0) return `could not make the volume of the job's Docker: ${volume.stderr.trim()}`;
    const ran = await this.call([
      'run',
      '--detach',
      '--name', box,
      '--label', `${LABEL}=${this.root}`,
      '--pull', 'never',
      '--privileged',
      '--network', `container:${the.relay.container}`,
      '--cpus', String(limits.cpu),
      '--memory', `${limits.memory_mb}m`,
      '--memory-swap', `${limits.memory_mb}m`,
      '--mount', `type=volume,src=${box},dst=${DOCKER_SOCKET.slice(0, DOCKER_SOCKET.lastIndexOf('/'))}`,
      '--mount', `type=bind,src=${workspace.work},dst=/job/work`,
      '--mount', `type=bind,src=${workspace.home},dst=/job/home`,
      '--mount', `type=bind,src=${workspace.tmp},dst=/tmp`,
      ...(the.cards ? ['--gpus', 'all', '--mount', `type=bind,src=${hook},dst=${CARDS_HOOK},readonly`] : []),
      // The entrypoint of the image would else make certificates for a port nobody opens.
      '--env', 'DOCKER_TLS_CERTDIR=',
      ...proxyEnv(the.relay.port).flatMap((variable) => ['--env', variable]),
      the.image,
      'dockerd',
      `--host=unix://${DOCKER_SOCKET}`,
      `--group=${the.gid}`,
    ], started);
    if (stopped()) return null;
    if (ran.code !== 0) return `could not start the job's Docker: ${unseen(ran.stderr)}${ran.stderr.trim()}`;
    const from = this.clock.nowMs();
    for (;;) {
      const asked = await this.call(['exec', box, 'docker', `--host=unix://${DOCKER_SOCKET}`, 'version', '--format', '{{.Server.Version}}'], started, undefined, null, STUCK_MS);
      if (stopped()) return null;
      if (asked.code === 0) {
        // What the worker put there is for its own user alone, and a container the job starts often runs as another:
        // it must read what the job mounts into it. On the machine the folder above still lets nobody else in.
        await this.call(['exec', box, 'chmod', '-R', 'go+rX', '/job/work'], started, undefined, null, STUCK_MS).catch(() => undefined);
        if (the.cards && !stopped()) {
          // The job has the card all the same, and may start no container that wants it.
          const why = await this.handOnCards(box, started).catch(messageOf);
          if (why !== null && !stopped()) onOutput(`nectary: the containers that this job starts cannot have the card: ${why}\n`);
        }
        return null;
      }
      const state = await this.state(box);
      if (stopped()) return null;
      const gone = state === null || state.Status !== 'running';
      if (gone || this.clock.nowMs() - from > DOCKER_START_MS) {
        const said = (await this.call(['logs', '--tail', '20', box])).stderr.trim().slice(-MESSAGE_CHARS);
        return `the job's Docker ${gone ? 'did not start' : `did not answer in ${DOCKER_START_MS / 1000} s`}${said === '' ? '' : `: ${said}`}`;
      }
      await new Promise<void>((resolve) => this.clock.after(DOCKER_ASK_EVERY_MS, resolve));
    }
  }

  /** Tells the daemon in `box` of the cards it was given, so that `--gpus` works in it. Null when it did; else why not. */
  private async handOnCards(box: string, started: (child: ChildProcess) => void): Promise<string | null> {
    const seen = await this.call(['exec', box, 'sh', '-c', LOOK_FOR_CARDS], started, undefined, null, STUCK_MS);
    if (seen.code !== 0) return `could not look for it: ${seen.stderr.trim().slice(-MESSAGE_CHARS)}`;
    const cards = cardsFrom(seen.stdout);
    if (cards === null) return 'its Docker was given no NVIDIA device';
    const told = await this.call(['exec', '--interactive', box, 'sh', '-c', `mkdir -p ${dirname(CARDS_FILE)} && cat > ${CARDS_FILE}`], started, undefined, cards, STUCK_MS);
    return told.code === 0 ? null : `could not write what it is: ${told.stderr.trim().slice(-MESSAGE_CHARS)}`;
  }

  /** Resolves once the relay listens; rejects with what docker said when it does not. */
  private openRelay(name: string, image: string, lets: Pick<EgressProxyOptions, 'hosts' | 'own'>, print: (chunk: string) => void, started: (child: ChildProcess) => void): Promise<Relay> {
    const source = readFileSync(new URL('./relay.ts', import.meta.url), 'utf8');
    const child = spawn(
      this.docker,
      [
        'run',
        '--name', name,
        '--label', `${LABEL}=${this.root}`,
        '--pull', 'never',
        '--init',
        '--interactive',
        '--network', 'none',
        '--read-only',
        '--user', '65534:65534',
        '--cap-drop', 'ALL',
        '--security-opt', 'no-new-privileges',
        '--pids-limit', '64',
        '--memory', '256m',
        '--memory-swap', '256m',
        '--entrypoint=node',
        image,
        '--input-type=module-typescript',
        '--eval', `${source}\nserve();`,
      ],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );
    started(child);
    const said = new Set<string>();
    const proxy = new EgressProxy({
      ...this.egress,
      ...lets,
      clock: this.clock,
      onRefused: (host, why) => {
        if (said.has(host) || said.size >= MAX_REFUSED_SAID) return;
        said.add(host);
        print(`nectary: connection refused: ${why}\n`);
      },
    });
    let closing = false;
    const close = (): void => {
      closing = true;
      proxy.close();
      child.stdin.end();
    };
    return new Promise((resolve, reject) => {
      let errors = '';
      let listening = false;
      const fail = (why: string): void => {
        if (listening) {
          if (!closing) print(`nectary: the way out of the container is gone, so the job has no network from here: ${why}\n`);
          return;
        }
        close();
        reject(new Error(`could not give the container its network: ${why}`));
      };
      const late = this.clock.after(RELAY_START_MS, () => {
        child.kill('SIGKILL');
        fail(`no answer in ${RELAY_START_MS / 1000} s`);
      });
      child.stderr.on('data', (bytes: Buffer) => (errors = (errors + bytes.toString('utf8')).slice(-MESSAGE_CHARS)));
      child.on('error', (error) => fail(error.message));
      child.on('close', (code) => {
        late();
        proxy.close();
        fail(errors.trim() || `it ended with code ${String(code)}`);
      });
      new Mux(child.stdout, child.stdin, {
        stream: (stream) => proxy.accept(stream),
        ready: (port) => {
          late();
          listening = true;
          resolve({ container: name, port, close });
        },
      });
    });
  }

  /**
   * Removes the containers a worker of this work folder left when it stopped. True only when none is
   * there any more, as docker itself says: then every run of before is over.
   */
  removeLeftovers(): boolean {
    const ids = this.leftovers();
    if (ids === null) return false;
    if (ids.length > 0) spawnSync(this.docker, ['rm', '--force', '--volumes', ...ids], { stdio: 'ignore', timeout: 2 * STUCK_MS });
    // After their containers: the volumes where the daemons of its jobs had their sockets.
    const volumes = spawnSync(this.docker, ['volume', 'ls', '--quiet', '--filter', `label=${LABEL}=${this.root}`], { encoding: 'utf8', timeout: STUCK_MS });
    const names = volumes.status === 0 ? volumes.stdout.split('\n').filter((name) => name !== '') : [];
    if (names.length > 0) spawnSync(this.docker, ['volume', 'rm', '--force', ...names], { stdio: 'ignore', timeout: 2 * STUCK_MS });
    return ids.length === 0 || this.leftovers()?.length === 0;
  }

  /** Null when docker does not answer. */
  private leftovers(): string[] | null {
    const listed = spawnSync(this.docker, ['ps', '--all', '--quiet', '--filter', `label=${LABEL}=${this.root}`], { encoding: 'utf8', timeout: STUCK_MS });
    return listed.status === 0 ? listed.stdout.split('\n').filter((id) => id !== '') : null;
  }

  /** Where docker keeps its images, once asked; '' when it is not a folder of this machine (a docker in a machine of its own). */
  private imageRoot: string | null = null;

  /** What is free where docker keeps its images, or null when this machine cannot tell. */
  private freeBytes(): number | null {
    try {
      if (this.imageRoot === null) {
        const said = spawnSync(this.docker, ['info', '--format', '{{.DockerRootDir}}'], { encoding: 'utf8', timeout: STUCK_MS });
        const root = said.status === 0 ? said.stdout.trim() : '';
        this.imageRoot = root !== '' && existsSync(root) ? root : '';
      }
      if (this.imageRoot === '') return null;
      const disk = statfsSync(this.imageRoot);
      return disk.bavail * disk.bsize;
    } catch {
      return null;
    }
  }

  private async state(name: string): Promise<State | null> {
    const ran = await this.call(['inspect', '--type', 'container', '--format', '{{json .State}}', name]);
    if (ran.code !== 0) return null;
    return JSON.parse(ran.stdout) as State;
  }

  private call(args: string[], started: (child: ChildProcess) => void = () => undefined, print?: Print, stdin: string | null = null, timeoutMs?: number, env: Record<string, string> = {}): Promise<Ran> {
    return new Promise((resolve, reject) => {
      const child = spawn(this.docker, args, { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...env }, ...(timeoutMs === undefined ? {} : { timeout: timeoutMs }) });
      started(child);
      // Work that ends before reading all of it closes the pipe: that is its business.
      child.stdin.on('error', () => undefined);
      child.stdin.end(stdin ?? '');
      const kept = { stdout: '', stderr: '' };
      for (const which of ['stdout', 'stderr'] as const) {
        const decoder = new TextDecoder();
        const read = (chunk: string): void => {
          if (chunk === '') return;
          kept[which] = (kept[which] + chunk).slice(-64 * 1024);
          print?.(chunk, which);
        };
        child[which].on('data', (bytes: Buffer) => read(decoder.decode(bytes, { stream: true })));
        child[which].on('end', () => read(decoder.decode()));
      }
      child.on('error', (error) => reject(new Error(`could not run ${this.docker}: ${error.message}`)));
      child.on('close', (code) => resolve({ code: code ?? -1, ...kept }));
    });
  }
}

/** The outcome, or in its place that a secret was in it or in `out/`. Whatever the run came to: a stopped one sends its files too. */
function guarded(outcome: RunOutcome, guard: SecretGuard, workspace: Workspace, maxBytes: number): RunOutcome {
  let where: string | null;
  try {
    const file = guard.fileWith(workspace, maxBytes);
    where = file !== null ? `out/${file}` : guard.isIn(JSON.stringify(outcome)) ? 'what the agent said' : null;
  } catch (thrown) {
    // Not looked through is not sent.
    where = `out/, which could not be read (${messageOf(thrown)})`;
  }
  if (where === null) return outcome;
  return {
    ...(outcome.fetch_ms === undefined ? {} : { fetch_ms: outcome.fetch_ms }),
    kind: 'crashed',
    reason: 'secret_in_output',
    error: `the login of this worker's agent CLI is in ${where}, so nothing of this run is sent`,
    withheld: true,
  };
}

/**
 * How the usual tools are told of a proxy: curl, git and most others, Node, and the JVM. The JVM is told what is
 * local too: its own rule covers its own client, and the libraries that read the proxy's properties by themselves
 * (an S3 client, say) take what is not said as "everything through the proxy".
 *
 * With a Docker of its own, the addresses of that daemon's networks are local as well: its containers answer there,
 * and a test asks for them by the gateway of the bridge. Nothing is opened by this: a job has no way out but the proxy.
 */
function proxyEnv(port: number, ownDocker = false): string[] {
  const url = `http://127.0.0.1:${port}`;
  const local = ['localhost', '127.0.0.1', '::1', ...(ownDocker ? ['172.16.0.0/12', '192.168.0.0/16'] : [])].join(',');
  const javaLocal = ['localhost', '127.*', '[::1]', ...(ownDocker ? ['172.*', '192.168.*'] : [])].join('|');
  const java = [...['http', 'https'].map((scheme) => `-D${scheme}.proxyHost=127.0.0.1 -D${scheme}.proxyPort=${port}`), `-Dhttp.nonProxyHosts=${javaLocal}`].join(' ');
  return [
    ...['http_proxy', 'https_proxy', 'HTTP_PROXY', 'HTTPS_PROXY'].map((name) => `${name}=${url}`),
    ...['no_proxy', 'NO_PROXY'].map((name) => `${name}=${local}`),
    'NODE_USE_ENV_PROXY=1',
    `JAVA_TOOL_OPTIONS=${java}`,
  ];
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

export interface DiskLimit {
  clock: Clock;
  /** Most bytes the job's folders may take, or none. Read when a run starts. */
  maxBytes: () => number | undefined;
  /** Between one count and the next. */
  everyMs?: number;
}

const DEFAULT_DISK_EVERY_MS = 5_000;

/**
 * Sends each job to Docker or to the worker's own machine, and says in the outcome which it was. Stops a
 * run whose folders grow past the worker's limit, wherever it runs.
 */
export class SandboxRunner implements Runner {
  private readonly runners: { docker: Runner; host: Runner };
  private readonly choose: (job: Job) => 'docker' | 'host';
  private readonly disk: DiskLimit | null;

  constructor(runners: { docker: Runner; host: Runner }, choose: (job: Job) => 'docker' | 'host', disk?: DiskLimit) {
    this.runners = runners;
    this.choose = choose;
    this.disk = disk ?? null;
  }

  sandboxFor(job: Job): 'docker' | 'host' {
    return this.choose(job);
  }

  run(job: Job, workspace: Workspace, onOutput: (chunk: string) => void, followup?: Followup): RunHandle {
    const sandbox = this.sandboxFor(job);
    const handle = this.runners[sandbox].run(job, workspace, onOutput, followup);
    const limit = this.disk?.maxBytes();
    const watch = limit === undefined || !(workspace instanceof DiskWorkspace) ? null : this.watch(workspace, limit, handle);
    const outcome = handle.outcome
      .finally(() => watch?.end())
      .then((ended): RunOutcome => {
        // What is withheld stays so, however large the folder grew.
        if (watch?.over() !== true || ended.withheld === true) return { ...ended, sandbox };
        const error = `the job took more than the ${limit} bytes of disk this worker gives one job, so it was stopped`;
        return { ...(ended.fetch_ms === undefined ? {} : { fetch_ms: ended.fetch_ms }), kind: 'crashed', reason: 'out_too_large', error, sandbox };
      });
    return { outcome, stop: () => handle.stop() };
  }

  /** Counts on a period, never two counts at once: a big folder takes a while. */
  private watch(workspace: DiskWorkspace, limit: number, handle: RunHandle): { over: () => boolean; end: () => void } {
    const { clock, everyMs = DEFAULT_DISK_EVERY_MS } = this.disk!;
    let over = false;
    let ended = false;
    let cancel = (): void => undefined;
    const next = (): void => {
      cancel = clock.after(everyMs, () => {
        void workspace.diskBytes(limit).then((bytes) => {
          if (ended) return;
          if (bytes <= limit) return next();
          over = true;
          handle.stop();
        });
      });
    };
    next();
    return {
      over: () => over,
      end: () => {
        ended = true;
        cancel();
      },
    };
  }
}

function messageOf(thrown: unknown): string {
  return thrown instanceof Error ? thrown.message : String(thrown);
}
