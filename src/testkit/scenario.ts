// The whole loop in one process: a node, N workers with fake runners, one bridge, and the faulty
// network between them. A scenario runs a queen's script against the bridge while the virtual
// clock moves, lets the system go quiet, and then checks the rules that must hold whatever the
// seed: the invariants below.

import { isDeepStrictEqual } from 'node:util';
import {
  isSettled,
  transition,
  type Envelope,
  type Followup,
  type Job,
  type JobState,
  type KeyId,
  type QueenSecrets,
} from '../protocol/index.ts';
import { Bridge, HttpQueenLink, openJob } from '../bridge/index.ts';
import { Worker, misfitReason, type Policy, type RunHandle, type Workspace, type Workspaces } from '../worker/index.ts';
import { HttpNodeLink, NoReply, type NodeLink } from '../worker/index.ts';
import type { QueenLink } from '../bridge/index.ts';
import {
  MemoryStore,
  NodeServer,
  readResult,
  SqliteStore,
  type Store,
  type ClaimAnswer,
  type ClaimReply,
  type JobRecord,
  type LeaseOptions,
  type ResultRecord,
} from '../node/index.ts';
import { NodeHost, ScopedClock, wrapLink } from './hosting.ts';
import { DirectLink } from './direct-link.ts';
import { DirectQueenLink } from './queen-link.ts';
import { Loopback } from './loopback.ts';
import { FakeRunner, MemoryWorkspace, type FakeScript } from './fake-runner.ts';
import { newKeyPair, T0, type TestKey } from './fixtures.ts';
import { SeededRandom } from './seeded-random.ts';
import { SOME_FAULTS, Transport, type FaultRates } from './transport.ts';
import { VirtualClock } from './virtual-clock.ts';

export type ScriptFor = FakeScript | ((job: Job, followup?: Followup) => FakeScript);

export interface WorkerSpec {
  script?: ScriptFor;
  policy?: Partial<Policy>;
  /** False for a worker the queen does not accept: the bridge leaves it off every job. */
  accepted?: boolean;
  /** The worker's machine comes up this long after the scenario starts. */
  startAfterMs?: number;
}

/**
 * The node acting in bad faith, at its edge: what it hands a worker or a bridge. Each hook gets
 * the honest answer and returns what is sent instead.
 */
export interface Tampering {
  claim?: (worker: number, reply: ClaimReply, world: World) => ClaimReply;
  results?: (jobId: string, envelopes: Envelope[], world: World) => Envelope[];
  blob?: (sha256: string, bytes: Uint8Array, world: World) => Uint8Array;
}

export interface ScenarioSpec {
  seed: number;
  /** How many workers, all alike, or one spec each. */
  workers: number | WorkerSpec[];
  /** What a worker's runner does when its own spec says nothing. */
  script: ScriptFor;
  faults?: FaultRates;
  node?: Partial<LeaseOptions>;
  tamper?: Tampering;
  /** The queen: what the owner's agent asks of the bridge. The scenario ends when it returns. */
  queen: (world: World) => Promise<void>;
  /** Virtual time the queen may take before the scenario counts as stuck. */
  maxQueenMs?: number;
  /** Virtual time the system may take to go quiet once the queen is done. */
  settleMs?: number;
  /** Bridge and workers reach the node over real HTTP on 127.0.0.1, sessions and all. */
  http?: boolean;
  /** The node's store: in memory (default), or SQLite in memory, for the same SQL as on disk. */
  store?: 'memory' | 'sqlite';
}

export interface ScenarioWorker {
  index: number;
  key: TestKey;
  worker: Worker;
  runner: RecordingRunner;
  workspaces: TrackedWorkspaces;
  policy: Policy;
  /** The machine's clock: killed when it vanishes. */
  scope: ScopedClock;
  /** While true, the worker's calls get no reply and the node sees nothing. */
  cut: boolean;
  /** The machine is gone for good: nothing it keeps counts against it. */
  vanished: boolean;
  /** Every claim answer the node gave this worker, honest, in order. */
  leases: ClaimAnswer[];
}

export interface World {
  seed: number;
  clock: VirtualClock;
  store: Recording;
  host: NodeHost;
  transport: Transport;
  queen: TestKey;
  bridge: Bridge;
  workers: ScenarioWorker[];
  /** Every job the bridge sent to the node, as it signed it. */
  signed: Map<string, Job>;
  /** Keys a hostile party may sign with: in no one's accepted list. */
  stranger: TestKey;
  /** A source for whatever a test makes up (forged ids, say), apart from every other stream. */
  random: SeededRandom;
  /** The node's HTTP server, when the scenario runs over HTTP. */
  server: NodeServer | null;
}

export interface ScenarioOutcome {
  world: World;
  /** What the queen threw, if it did. */
  queenError: unknown;
  /** One line per broken invariant; empty when all hold. */
  violations: string[];
}

const STEP_MS = 5_000;
const DEFAULT_MAX_QUEEN_MS = 6 * 3_600_000;
const DEFAULT_SETTLE_MS = 10 * 60_000;
/** Once the workers stop, what is left (late copies, long polls) has this long to end. */
const DRAIN_MS = 2 * 3_600_000;

export function scenarioPolicy(queen: KeyId, overrides: Partial<Policy> = {}): Policy {
  return {
    queens: { [queen]: { kinds: ['agent', 'command'], sandboxes: ['docker'] } },
    adapters: ['fake'],
    agent_images: { fake: ['fake-agent'] },
    images: [],
    resources: { cpu: 8, memory_mb: 16_384 },
    egress: [],
    max_wall_s: 7200,
    max_out_bytes: 100_000_000,
    slots: 1,
    keep_idle_ms: 3_600_000,
    ...overrides,
  };
}

/** Builds the world for a spec: nothing runs until `runScenario` starts the workers. */
export function buildWorld(spec: ScenarioSpec, loopback: Loopback | null = null): World {
  // Separate streams, so adding a fault draw never changes a key or a job_id.
  const keys = new SeededRandom(spec.seed * 8 + 1);
  const clock = new VirtualClock(T0);
  const store: Recording = spec.store === 'sqlite' ? new RecordingSqliteStore(':memory:') : new RecordingStore();
  const host = new NodeHost(store, clock, (restart) => new SeededRandom(spec.seed * 8 + 2 + restart * 7_919), spec.node);
  const transport = new Transport(clock, spec.seed * 8 + 3, spec.faults ?? SOME_FAULTS);
  const queen = newKeyPair(keys);
  const stranger = newKeyPair(keys);
  const specs: WorkerSpec[] = typeof spec.workers === 'number' ? Array.from({ length: spec.workers }, () => ({})) : spec.workers;
  const tamper = spec.tamper ?? {};
  // Filled in below; the hooks read it only once the scenario runs.
  const world = {} as World;

  const workers = specs.map((workerSpec, index): ScenarioWorker => {
    const key = newKeyPair(keys);
    const policy = scenarioPolicy(queen.id, workerSpec.policy);
    const scope = new ScopedClock(clock);
    const runner = new RecordingRunner(scope, workerSpec.script ?? spec.script);
    const workspaces = new TrackedWorkspaces();
    const direct: NodeLink =
      loopback === null ? new DirectLink(host.facade(), store, key.id) : new HttpNodeLink({ url: loopback.url, key, fetch: loopback.fetch });
    const entry = { index, key, runner, workspaces, policy, scope, cut: false, vanished: false, leases: [] as ClaimAnswer[] } as ScenarioWorker;
    const nodeSide = wrapLink<NodeLink>(direct, async (method, _args, call) => {
      if (entry.cut) throw new NoReply('the worker is cut off');
      const reply = await host.call(call);
      // Cut off while the node held the call: what it answered then went nowhere.
      if (entry.cut) throw new NoReply('the worker is cut off');
      if (method !== 'claim') return reply;
      const honest = reply as ClaimReply;
      if (honest.lease !== null) entry.leases.push(honest.lease);
      return tamper.claim?.(index, honest, world) ?? honest;
    });
    entry.worker = new Worker({
      key,
      box: key.box,
      link: transport.worker(nodeSide, `worker ${index}`),
      runner,
      workspaces,
      policy,
      clock: scope,
      random: new SeededRandom(spec.seed * 8 + 4 + index * 1_000_003),
    });
    return entry;
  });

  const signed = new Map<string, Job>();
  const queenLink: QueenLink =
    loopback === null
      ? new DirectQueenLink(host.facade(), queen.id)
      : new HttpQueenLink({ url: loopback.url, key: queen, fetch: loopback.fetch });
  const queenSide = wrapLink<QueenLink>(queenLink, async (method, args, call) => {
    if (method === 'submit') recordSigned(args[0] as Envelope, signed, queen.secrets);
    const reply = await host.call(call);
    if (method === 'results' && tamper.results !== undefined) return tamper.results(args[0] as string, reply as Envelope[], world);
    if (method === 'getBlob' && tamper.blob !== undefined) return tamper.blob(args[0] as string, reply as Uint8Array, world);
    return reply;
  });
  const bridge = new Bridge({
    key: queen,
    secrets: queen.secrets,
    link: transport.queen(queenSide),
    workers: workers.filter((_, index) => specs[index]!.accepted !== false).map((worker) => worker.key.id),
    clock,
    random: new SeededRandom(spec.seed * 8 + 5),
  });
  Object.assign(world, {
    seed: spec.seed,
    clock,
    store,
    host,
    transport,
    queen,
    bridge,
    workers,
    signed,
    stranger,
    random: new SeededRandom(spec.seed * 8 + 6),
    server: null,
  } satisfies World);
  if (loopback !== null) {
    const server = new NodeServer({
      node: host.facade(),
      clock,
      random: new SeededRandom(spec.seed * 8 + 7),
      admitted: { queens: [queen.id], workers: workers.map((worker) => worker.key.id) },
    });
    server.answersAt(loopback.url);
    loopback.target = server;
    world.server = server;
    clock.quiesce = () => loopback.quiet();
  }
  return world;
}

/**
 * Runs the queen with the clock moving, then lets the workers finish what they hold, stops them,
 * lets every timer left run out, and checks the invariants.
 */
export async function runScenario(spec: ScenarioSpec): Promise<ScenarioOutcome> {
  const loopback = spec.http === true ? new Loopback() : null;
  await loopback?.start();
  try {
    return await run(spec, buildWorld(spec, loopback));
  } finally {
    await loopback?.close();
  }
}

async function run(spec: ScenarioSpec, world: World): Promise<ScenarioOutcome> {
  const { clock } = world;
  const specs = typeof spec.workers === 'number' ? [] : spec.workers;
  for (const entry of world.workers) {
    const after = specs[entry.index]?.startAfterMs ?? 0;
    if (after > 0) clock.after(after, () => entry.worker.start());
    else entry.worker.start();
  }

  let queenDone = false;
  let queenError: unknown = undefined;
  const queen = spec.queen(world).then(
    () => undefined,
    (error: unknown) => {
      queenError = error;
    },
  );
  void queen.finally(() => {
    queenDone = true;
  });
  const violations: string[] = [];

  const queenUntil = clock.nowMs() + (spec.maxQueenMs ?? DEFAULT_MAX_QUEEN_MS);
  while (!queenDone && clock.nowMs() < queenUntil) await clock.advanceAsync(STEP_MS);
  if (!queenDone) violations.push(`the queen was still waiting after ${spec.maxQueenMs ?? DEFAULT_MAX_QUEEN_MS} ms`);

  const settleUntil = clock.nowMs() + (spec.settleMs ?? DEFAULT_SETTLE_MS);
  const quiet = () =>
    world.workers.every(({ worker, workspaces, vanished }) => vanished || (worker.holdings().length === 0 && workspaces.live().length === 0));
  while (!quiet() && clock.nowMs() < settleUntil) await clock.advanceAsync(STEP_MS);

  // Invariant 7 is read here, while the workers still run: what they keep now they keep for good.
  violations.push(...keptWorkspaces(world));

  for (const { worker } of world.workers) worker.stop();
  const drainUntil = clock.nowMs() + DRAIN_MS;
  while (clock.pending > 0 && clock.nowMs() < drainUntil) await clock.advanceAsync(STEP_MS);
  if (clock.pending > 0) violations.push(`${clock.pending} timer(s) still pending after the drain`);

  violations.push(...checkInvariants(world));
  return { world, queenError, violations };
}

// ---- invariants -----------------------------------------------------------------------------------

/** Invariants 1 to 6: they read what the scenario left behind, whenever they are called. */
export function checkInvariants(world: World): string[] {
  const out: string[] = [];
  const jobs = allJobs(world);

  // 1. Every job is in a settled state.
  for (const job of jobs) if (!isSettled(job.state)) out.push(`1: job ${short(job.job_id)} is left ${job.state}`);

  // 2. No job has two accepted results for the same seq. A refusal is a worker declining, not a
  // result of the work, so another worker answering after it does not count.
  const bySeq = new Map<string, ResultRecord[]>();
  for (const result of world.store.accepted) {
    if (result.status === 'refused') continue;
    const id = `${result.job_id}/${result.seq}`;
    bySeq.set(id, [...(bySeq.get(id) ?? []), result]);
  }
  for (const [id, results] of bySeq) if (results.length > 1) out.push(`2: ${results.length} accepted results for ${short(id)}`);

  // 3. Every state change in the timeline is one `transition` allows, and they follow each other.
  for (const job of jobs) {
    let state: JobState = 'queued';
    for (const entry of job.timeline) {
      const move = transition(entry.from, entry.event);
      if (entry.from !== state) out.push(`3: job ${short(job.job_id)} moved from ${entry.from} while it was ${state}`);
      if (!move.ok || move.state !== entry.to) out.push(`3: job ${short(job.job_id)} took ${entry.event} from ${entry.from} to ${entry.to}`);
      state = entry.to;
    }
    if (state !== job.state) out.push(`3: job ${short(job.job_id)} is ${job.state} but its timeline ends ${state}`);
  }

  // 4. Every accepted result verifies and matches its job's sha256.
  for (const result of world.store.accepted) {
    const job = jobs.find((candidate) => candidate.queen === result.queen && candidate.job_id === result.job_id);
    try {
      const opened = readResult(result.envelope);
      if (opened.key !== result.worker) out.push(`4: a result of ${short(result.job_id)} is signed by another key than its lease holder`);
      if (job === undefined || opened.view.job_id !== job.job_id || opened.view.job_sha256 !== job.sha256) {
        out.push(`4: a result of ${short(result.job_id)} does not match its job`);
      }
    } catch (error) {
      out.push(`4: a result of ${short(result.job_id)} does not verify: ${String(error)}`);
    }
  }

  for (const [index, { runner, policy }] of world.workers.entries()) {
    // 5. No worker ran a job it should have refused: one its queen did not sign as it is, or one
    // its own policy does not allow.
    for (const { job } of runner.started) {
      const signed = world.signed.get(job.job_id);
      if (signed === undefined || !isDeepStrictEqual(signed, job)) out.push(`5: worker ${index} ran ${short(job.job_id)}, which its queen did not sign`);
      const reason = misfitReason(job, policy);
      if (reason !== null) out.push(`5: worker ${index} ran ${short(job.job_id)} against its policy (${reason})`);
    }
    // 6. No worker started the same job twice: each (job, seq) runs once.
    const seen = new Set<string>();
    for (const run of runner.runs) {
      const id = `${run.job_id}/${run.seq}`;
      if (seen.has(id)) out.push(`6: worker ${index} started ${short(id)} twice`);
      seen.add(id);
    }
  }
  return out;
}

/** Invariant 7: no workspace is kept for a job that is closed, cancelled, or whose lease ended. */
export function keptWorkspaces(world: World): string[] {
  const out: string[] = [];
  for (const { index, key, workspaces, vanished } of world.workers) {
    if (vanished) continue;
    for (const jobId of workspaces.live()) {
      const job = allJobs(world).find((candidate) => candidate.job_id === jobId);
      const leases = job === undefined ? [] : world.store.listLeases(job.queen, jobId).filter((lease) => lease.worker === key.id);
      const why =
        job === undefined
          ? 'unknown to the node'
          : job.state === 'closed' || job.state === 'cancelled'
            ? job.state
            : leases.every((lease) => lease.status === 'ended')
              ? 'its lease ended'
              : null;
      if (why !== null) out.push(`7: worker ${index} keeps the workspace of ${short(jobId)} (${why})`);
    }
  }
  return out;
}

function allJobs(world: World): JobRecord[] {
  return world.store.listQueens().flatMap((queen) => world.store.listJobs(queen));
}

function short(id: string): string {
  return id.slice(0, 8) + id.slice(32);
}

// ---- recording parts --------------------------------------------------------------------------------

/** A store that remembers every result it accepted. */
export type Recording = Store & { readonly accepted: ResultRecord[] };

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type StoreClass = new (...args: any[]) => Store;

/**
 * Makes a store remember every result it accepted. The node deletes results when a job is closed,
 * and invariants about results must still see them.
 */
function recording<Base extends StoreClass>(base: Base) {
  return class extends base {
    readonly accepted: ResultRecord[] = [];
    private depth = 0;

    override transaction<T>(fn: () => T): T {
      const mark = this.accepted.length;
      this.depth += 1;
      try {
        return super.transaction(fn);
      } catch (error) {
        // Only the outermost transaction undoes anything; an inner one joins it.
        if (this.depth === 1) this.accepted.length = mark;
        throw error;
      } finally {
        this.depth -= 1;
      }
    }

    override putResult(result: ResultRecord): ResultRecord {
      const known = this.listResults(result.queen, result.job_id).some(
        (other) => other.lease_id === result.lease_id && other.seq === result.seq,
      );
      const stored = super.putResult(result);
      if (!known) this.accepted.push(structuredClone(stored));
      return stored;
    }
  };
}

export class RecordingStore extends recording(MemoryStore) {}
export class RecordingSqliteStore extends recording(SqliteStore) {}

/** A fake runner that also keeps the job each run was given, for the check on what it ran. */
export class RecordingRunner extends FakeRunner {
  readonly started: Array<{ job: Job; followup?: Followup }> = [];

  override run(job: Job, workspace: Workspace, onOutput: (chunk: string) => void, followup?: Followup): RunHandle {
    this.started.push(followup === undefined ? { job: structuredClone(job) } : { job: structuredClone(job), followup });
    return super.run(job, workspace, onOutput, followup);
  }
}

/** Workspaces in memory, with which are still kept. */
export class TrackedWorkspaces implements Workspaces {
  private readonly kept = new Map<string, MemoryWorkspace>();
  readonly created: string[] = [];
  readonly dropped: string[] = [];

  create(jobId: string): Workspace {
    const workspace = new MemoryWorkspace();
    this.kept.set(jobId, workspace);
    this.created.push(jobId);
    return workspace;
  }

  drop(jobId: string): void {
    this.kept.delete(jobId);
    this.dropped.push(jobId);
  }

  live(): string[] {
    return [...this.kept.keys()];
  }
}

/** Keeps each job the bridge signed as it heads for the node. */
function recordSigned(job: Envelope, signed: Map<string, Job>, secrets: QueenSecrets): void {
  try {
    const { job: payload } = openJob(job, secrets);
    signed.set(payload.job_id, structuredClone(payload));
  } catch {
    // Not the bridge's own: the node refuses it, and it is nothing a worker may run.
  }
}

// ---- what a queen script may do to the world ---------------------------------------------------------

export function sleep(world: World, ms: number): Promise<void> {
  return new Promise((resolve) => {
    world.clock.after(ms, resolve);
  });
}

/** Waits on the clock until `ready` holds; throws once `maxMs` has passed without it. */
export async function until(world: World, what: string, ready: () => boolean, maxMs = 3_600_000): Promise<void> {
  const deadline = world.clock.nowMs() + maxMs;
  while (!ready()) {
    if (world.clock.nowMs() >= deadline) throw new Error(`waited ${maxMs} ms for ${what}`);
    await sleep(world, 250);
  }
}

/** The job as the node stores it: for a script to see what the queen cannot. */
export function jobRecord(world: World, jobId: string): JobRecord {
  const job = world.store.getJob(world.queen.id, jobId);
  if (job === null) throw new Error(`the node has no job ${jobId}`);
  return job;
}

/** The worker with an `active` or `idle` lease on the job, if any. */
export function holderOf(world: World, jobId: string): ScenarioWorker | null {
  const lease = world.store.listLeases(world.queen.id, jobId).find((candidate) => candidate.status !== 'ended');
  return lease === undefined ? null : (world.workers.find((entry) => entry.key.id === lease.worker) ?? null);
}

/** The worker's machine dies: its timers stop, its work with them, and it never calls again. */
export function vanish(entry: ScenarioWorker): void {
  entry.vanished = true;
  entry.cut = true;
  entry.worker.stop();
  entry.scope.kill();
}

/** The worker loses the network for `ms`, then finds it again. Its work goes on meanwhile. */
export async function cutOff(world: World, entry: ScenarioWorker, ms: number): Promise<void> {
  entry.cut = true;
  await sleep(world, ms);
  entry.cut = false;
}
