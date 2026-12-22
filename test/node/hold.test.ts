import { describe, expect, it } from 'vitest';
import { DEFAULT_LEASE_MS, MemoryStore, Node, type Offer } from '../../src/node/index.ts';
import { NectaryError, seal, sha256Hex, utf8 } from '../../src/protocol/index.ts';
import { agentJob, doneResult, newKeyPair, SeededRandom, T0, uploadNotes, VirtualClock, sealerFor, type TestKey } from '../../src/testkit/index.ts';

const keys = new SeededRandom(57);
const project = newKeyPair(keys);
const donor = newKeyPair(keys);
const other = newKeyPair(keys);
const sealed = sealerFor(donor, other);

const WALL_S = 300;
/** `max_wall_s` plus one lease period: how long the node lets work hold a lease. */
const HOLD_MS = WALL_S * 1000 + DEFAULT_LEASE_MS;
/** Well inside the 60 s lease, so only the hold can end it. */
const BEAT_MS = 20_000;

const outBytes = utf8('summary\n');
const outFile = { name: 'summary.md', size: outBytes.length, sha256: sha256Hex(outBytes) };

function offer(): Offer {
  return {
    kinds: ['agent', 'command'],
    adapters: ['fake'],
    sandboxes: ['docker'],
    images: [],
    resources: {},
    projects: [project.id],
    free_slots: 1,
  };
}

function setup(store = new MemoryStore(), clock = new VirtualClock(T0)) {
  uploadNotes(store, project.id);
  store.putBlob(project.id, outFile.sha256, outBytes);
  return { store, clock, node: new Node(store, clock, new SeededRandom(11)) };
}

/** A job claimed by `holder`, with a beat that keeps one counter across node restarts. */
function claimed(node: Node, attempts = 1, holder: TestKey = donor) {
  const draft = agentJob(project, keys, { needs: { max_wall_s: WALL_S }, attempts });
  const { sha256 } = node.jobs.submit(sealed('job', draft, project));
  const { lease_id } = node.leases.claim(holder.id, 'take', offer()).lease!;
  let counter = 0;
  const beat = (on: Node, phase: 'starting' | 'running' = 'running', tail = 'working') =>
    on.leases.heartbeat(holder.id, lease_id, { counter: ++counter, progress: { phase, tail } });
  return { job: { job_id: draft.job_id, sha256 }, lease_id, beat };
}

/** Beats every 20 s strictly before `untilMs`, then moves the clock to it. */
function beatUntil(clock: VirtualClock, untilMs: number, beat: () => unknown): void {
  while (clock.nowMs() + BEAT_MS < untilMs) {
    clock.advance(BEAT_MS);
    beat();
  }
  clock.advance(untilMs - clock.nowMs());
}

function stateOf(node: Node, jobId: string) {
  return node.jobs.status(project.id, jobId).state;
}

function errorOf(fn: () => unknown): NectaryError {
  try {
    fn();
  } catch (error) {
    if (error instanceof NectaryError) return error;
    throw error;
  }
  throw new Error('expected a NectaryError');
}

function result(job: { job_id: string; sha256: string }, seq = 0) {
  return sealed('result', doneResult(donor, job, { files: [outFile], seq }), donor);
}

describe('lease hold', () => {
  it('ends a lease whose donor beats running forever, max_wall_s plus one lease period after its first running beat, not before', () => {
    const { clock, node } = setup();
    const { job, beat } = claimed(node);
    clock.advance(5_000);
    beat(node);
    const startedAt = clock.nowMs();
    expect(node.jobs.status(project.id, job.job_id).worker?.hold_until_ms).toBe(startedAt + HOLD_MS);

    beatUntil(clock, startedAt + HOLD_MS - 1, () => beat(node));
    expect(stateOf(node, job.job_id)).toBe('running');
    clock.advance(1);
    expect(stateOf(node, job.job_id)).toBe('lost');
    expect(node.jobs.status(project.id, job.job_id).timeline.at(-1)).toMatchObject({ event: 'lease_expired_final' });
  });

  it('answers lease_expired to the next beat once the hold has ended the lease', () => {
    const { clock, node } = setup();
    const { beat } = claimed(node);
    beat(node);
    beatUntil(clock, T0 + HOLD_MS, () => beat(node));
    expect(errorOf(() => beat(node)).code).toBe('lease_expired');
  });

  it('ends a lease whose donor beats starting forever at the same distance from the claim', () => {
    const { clock, node } = setup();
    const { job, beat } = claimed(node);
    beatUntil(clock, T0 + HOLD_MS - 1, () => beat(node, 'starting'));
    expect(stateOf(node, job.job_id)).toBe('leased');
    clock.advance(1);
    expect(stateOf(node, job.job_id)).toBe('lost');
  });

  it('does not move the hold on later running beats, nor on a first running beat sent twice', () => {
    const { clock, node, store } = setup();
    const { job, lease_id } = claimed(node);
    clock.advance(1_000);
    const first = { counter: 1, progress: { phase: 'running' as const, tail: 'a' } };
    const answer = node.leases.heartbeat(donor.id, lease_id, first);
    clock.advance(1_000);
    expect(node.leases.heartbeat(donor.id, lease_id, first)).toEqual(answer);
    node.leases.heartbeat(donor.id, lease_id, { counter: 2, progress: { phase: 'running', tail: 'b' } });
    expect(store.getLease(lease_id)?.hold_until_ms).toBe(T0 + 1_000 + HOLD_MS);
    expect(node.jobs.status(project.id, job.job_id).worker?.hold_until_ms).toBe(T0 + 1_000 + HOLD_MS);
  });

  it('loses the job, never requeues it, even with attempts left: overrun work is not handed to another donor', () => {
    const { clock, node } = setup();
    const { job, beat } = claimed(node, 3);
    beat(node);
    beatUntil(clock, T0 + HOLD_MS, () => beat(node));
    expect(stateOf(node, job.job_id)).toBe('lost');
    expect(node.leases.claim(other.id, 'next', offer()).lease).toBeNull();
  });

  it('leaves no timer for a job that ends in time and is closed', () => {
    const { clock, node } = setup();
    const { job, lease_id, beat } = claimed(node);
    beat(node);
    node.leases.result(lease_id, result(job));
    // Only the idle lease's deadline: the hold went with the work.
    expect(clock.pending).toBe(1);
    node.jobs.close(project.id, job.job_id);
    expect(clock.pending).toBe(0);
  });

  it('clears the hold of a lease ended by a cancel, leaving no timer', () => {
    const { clock, node, store } = setup();
    const { job, lease_id, beat } = claimed(node);
    beat(node);
    node.jobs.cancel(seal('cancel', { job_id: job.job_id, project: project.id }, project));
    expect(store.getLease(lease_id)).toMatchObject({ status: 'ended', hold_until_ms: null });
    expect(clock.pending).toBe(0);
  });

  it('never ends an idle lease: a donor keeping a done job is bound only by its heartbeats', () => {
    const { clock, node, store } = setup();
    const { job, lease_id, beat } = claimed(node);
    beat(node);
    node.leases.result(lease_id, result(job));
    expect(store.getLease(lease_id)).toMatchObject({ status: 'idle', hold_until_ms: null });
    beatUntil(clock, T0 + 3 * HOLD_MS, () => beat(node, 'running', 'keeping'));
    expect(store.getLease(lease_id)?.status).toBe('idle');
    expect(stateOf(node, job.job_id)).toBe('done');
  });

  it('gives a follow-up its own full period', () => {
    const { clock, node } = setup();
    const { job, lease_id, beat } = claimed(node);
    beat(node);
    beatUntil(clock, T0 + HOLD_MS - 2 * BEAT_MS, () => beat(node));
    const first = node.leases.result(lease_id, result(job));
    clock.advance(BEAT_MS);
    const acceptedAt = clock.nowMs();
    node.jobs.followup(
      sealed(
        'followup',
        { job_id: job.job_id, project: project.id, seq: 1, prev_result: first.sha256, expires_at_ms: T0 + 10 * HOLD_MS, instructions: 'again' },
        project,
      ),
    );
    expect(node.jobs.status(project.id, job.job_id).worker?.hold_until_ms).toBe(acceptedAt + HOLD_MS);

    clock.advance(BEAT_MS);
    beat(node);
    const startedAt = clock.nowMs();
    beatUntil(clock, startedAt + HOLD_MS - 1, () => beat(node));
    expect(stateOf(node, job.job_id)).toBe('running');
    clock.advance(1);
    expect(stateOf(node, job.job_id)).toBe('lost');
  });

  it('accepts a result that arrives after the hold and marks it late', () => {
    const { clock, node } = setup();
    const { job, lease_id, beat } = claimed(node);
    beat(node);
    beatUntil(clock, T0 + HOLD_MS, () => beat(node));
    clock.advance(5_000);
    expect(node.leases.result(lease_id, result(job))).toMatchObject({ late: true });
    expect(node.leases.result(lease_id, result(job))).toMatchObject({ late: true });
  });
});

describe('lease hold across a node restart', () => {
  it('keeps the same instant: a restart gives the work no extra time', () => {
    const store = new MemoryStore();
    const before = setup(store);
    const { job, beat } = claimed(before.node);
    beat(before.node);
    beatUntil(before.clock, T0 + HOLD_MS / 2, () => beat(before.node));

    const clock = new VirtualClock(before.clock.nowMs() + 10_000);
    const after = setup(store, clock).node;
    after.recover();
    expect(after.jobs.status(project.id, job.job_id).worker?.hold_until_ms).toBe(T0 + HOLD_MS);
    beatUntil(clock, T0 + HOLD_MS - 1, () => beat(after));
    expect(stateOf(after, job.job_id)).toBe('running');
    clock.advance(1);
    expect(stateOf(after, job.job_id)).toBe('lost');
  });

  it('ends at once, leaving no timer, a lease whose hold ran out while the node was down', () => {
    const store = new MemoryStore();
    const before = setup(store);
    const { job, lease_id, beat } = claimed(before.node);
    beat(before.node);

    const clock = new VirtualClock(T0 + HOLD_MS + 5_000);
    const after = setup(store, clock).node;
    after.recover();
    expect(stateOf(after, job.job_id)).toBe('lost');
    expect(store.getLease(lease_id)?.status).toBe('ended');
    expect(clock.pending).toBe(0);
  });
});
