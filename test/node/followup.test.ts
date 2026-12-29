import { describe, expect, it } from 'vitest';
import { DEFAULT_LEASE_MS, MemoryStore, Node, type Offer } from '../../src/node/index.ts';
import {
  NectaryError,
  seal,
  sha256Hex,
  utf8,
  type Envelope,
  type Followup,
  type JobDraft,
  type ResultDraft,
} from '../../src/protocol/index.ts';
import { agentJob, commandJob, doneResult, newKeyPair, SeededRandom, T0, uploadNotes, VirtualClock, sealerFor, type TestKey } from '../../src/testkit/index.ts';

const keys = new SeededRandom(4);
const queen = newKeyPair(keys);
const other = newKeyPair(keys);
const worker = newKeyPair(keys);
const sealed = sealerFor(worker);

const outBytes = utf8('summary\n');
const outFile = { name: 'summary.md', size: outBytes.length, sha256: sha256Hex(outBytes) };

const offer: Offer = {
  kinds: ['agent', 'command'],
  adapters: ['fake'],
  sandboxes: ['docker'],
  images: [],
  resources: {},
  queens: [queen.id],
  free_slots: 1,
};

function setup(store = new MemoryStore(), clock = new VirtualClock(T0)) {
  uploadNotes(store, queen.id);
  const node = new Node(store, clock, new SeededRandom(9));
  return { store, clock, node };
}

type World = ReturnType<typeof setup>;

interface DoneJob {
  job_id: string;
  sha256: string;
  lease_id: string;
  /** SHA-256 of the latest done result. */
  last: string;
}

function resultEnvelope(job: { job_id: string; sha256: string }, overrides: Partial<ResultDraft> = {}): Envelope {
  return sealed('result', doneResult(worker, job, { files: [outFile], ...overrides }), worker);
}

/** A job taken by the worker and answered with a done result at seq 0. */
function doneJob({ node, store }: World, draft: JobDraft = agentJob(queen, keys)): DoneJob {
  const { sha256 } = node.jobs.submit(sealed('job', draft, queen));
  const { lease_id } = node.leases.claim(worker.id, `claim-${draft.job_id}`, offer).lease!;
  store.putBlob(queen.id, outFile.sha256, outBytes);
  const answer = node.leases.result(lease_id, resultEnvelope({ job_id: draft.job_id, sha256 }));
  return { job_id: draft.job_id, sha256, lease_id, last: answer.sha256 };
}

function followupEnvelope(job: DoneJob, seq = 1, overrides: Partial<Followup> = {}, signer: TestKey = queen): Envelope {
  return sealed(
    'followup',
    {
      job_id: job.job_id,
      queen: signer.id,
      seq,
      prev_result: job.last,
      instructions: 'Make the summary shorter',
      expires_at_ms: T0 + 3_600_000,
      ...overrides,
    },
    signer,
  );
}

function beater({ node }: World, leaseId: string) {
  let counter = 0;
  return (phase: 'starting' | 'running' = 'running', acks?: string[]) =>
    node.leases.heartbeat(worker.id, leaseId, { counter: ++counter, progress: { phase }, acks });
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

/** Everything the node keeps about a job, to check that a refused call left no trace. */
function trace({ store }: World, jobId: string) {
  return {
    job: store.getJob(queen.id, jobId),
    leases: store.listLeases(queen.id, jobId),
    results: store.listResults(queen.id, jobId),
    followups: store.listFollowups(queen.id, jobId),
    events: store.listEvents(queen.id, 0),
  };
}

function expectRefused(world: World, jobId: string, call: () => unknown, code: string): NectaryError {
  const before = trace(world, jobId);
  const error = errorOf(call);
  expect(error.code).toBe(code);
  expect(trace(world, jobId)).toEqual(before);
  return error;
}

function stateOf({ node }: World, jobId: string) {
  return node.jobs.status(queen.id, jobId).state;
}

describe('follow-up, happy path', () => {
  it('keeps what the work last printed while its worker only holds the workspace, and takes the output of the next turn', () => {
    const world = setup();
    const { node } = world;
    const draft = agentJob(queen, keys);
    const { sha256 } = node.jobs.submit(sealed('job', draft, queen));
    const { lease_id } = node.leases.claim(worker.id, 'claim-tail', offer).lease!;
    node.leases.heartbeat(worker.id, lease_id, { counter: 1, progress: { phase: 'collecting', tail: 'the last line\n' } });
    world.store.putBlob(queen.id, outFile.sha256, outBytes);
    const answer = node.leases.result(lease_id, resultEnvelope({ job_id: draft.job_id, sha256 }));
    const tailOf = () => node.jobs.status(queen.id, draft.job_id).worker?.progress;

    node.leases.heartbeat(worker.id, lease_id, { counter: 2, progress: { phase: 'idle' } });
    node.leases.heartbeat(worker.id, lease_id, { counter: 2, progress: { phase: 'idle' } });
    expect(tailOf()).toEqual({ phase: 'idle', tail: 'the last line\n' });

    node.jobs.followup(followupEnvelope({ job_id: draft.job_id, sha256, lease_id, last: answer.sha256 }));
    node.leases.heartbeat(worker.id, lease_id, { counter: 3, progress: { phase: 'running', tail: 'second turn\n' } });
    expect(tailOf()).toEqual({ phase: 'running', tail: 'second turn\n' });
  });

  it('reaches the worker on heartbeats until acknowledged, runs, and settles done with seq 1; then seq 2 works too', () => {
    const world = setup();
    const { node, store } = world;
    const job = doneJob(world);
    const beat = beater(world, job.lease_id);
    beat('starting');
    expect(store.getLease(job.lease_id)?.status).toBe('idle');

    const envelope = followupEnvelope(job);
    const answer = node.jobs.followup(envelope);
    expect(answer).toMatchObject({ job_id: job.job_id, seq: 1 });
    expect(stateOf(world, job.job_id)).toBe('leased');
    expect(store.getLease(job.lease_id)?.status).toBe('active');

    expect(beat('starting').deliveries).toEqual([envelope]);
    expect(beat('starting').deliveries).toEqual([envelope]);
    expect(beat('running', [answer.sha256]).deliveries).toEqual([]);
    expect(stateOf(world, job.job_id)).toBe('running');

    const second = node.leases.result(job.lease_id, resultEnvelope(job, { seq: 1, message: 'shorter' }));
    expect(second).toMatchObject({ seq: 1, late: false });
    expect(stateOf(world, job.job_id)).toBe('done');
    expect(store.getLease(job.lease_id)?.status).toBe('idle');

    const next = { ...job, last: second.sha256 };
    expect(node.jobs.followup(followupEnvelope(next, 2)).seq).toBe(2);
    beat('running');
    expect(node.leases.result(job.lease_id, resultEnvelope(job, { seq: 2 })).seq).toBe(2);
    expect(stateOf(world, job.job_id)).toBe('done');
    expect(store.listResults(queen.id, job.job_id).map((result) => result.seq)).toEqual([0, 1, 2]);
  });
});

describe('follow-up refusals, each leaving no trace', () => {
  it('1. answers a job that does not exist, or of another queen, with not_found', () => {
    const world = setup();
    const job = doneJob(world);
    expectRefused(world, job.job_id, () => world.node.jobs.followup(followupEnvelope({ ...job, job_id: 'f'.repeat(32) })), 'not_found');
    expectRefused(world, job.job_id, () => world.node.jobs.followup(followupEnvelope(job, 1, {}, other)), 'not_found');
  });

  it('2. refuses a different follow-up with a seq already used, with state_conflict', () => {
    const world = setup();
    const job = doneJob(world);
    world.node.jobs.followup(followupEnvelope(job));
    const different = followupEnvelope(job, 1, { instructions: 'Something else' });
    expectRefused(world, job.job_id, () => world.node.jobs.followup(different), 'state_conflict');
  });

  it('3. refuses a follow-up past its expiry, with expired', () => {
    const world = setup();
    const job = doneJob(world);
    const stale = followupEnvelope(job, 1, { expires_at_ms: T0 + 1_000 });
    world.clock.advance(1_000 + 60_000 + 1);
    expectRefused(world, job.job_id, () => world.node.jobs.followup(stale), 'expired');
  });

  it('4. refuses a follow-up to a command job, with state_conflict', () => {
    const world = setup();
    const job = doneJob(world, commandJob(queen, keys));
    const error = expectRefused(world, job.job_id, () => world.node.jobs.followup(followupEnvelope(job)), 'state_conflict');
    expect(error.details).toMatchObject({ state: 'done' });
  });

  it('5. refuses a follow-up to a job that is held, with the state, and worker_lost to one that failed before its work began', () => {
    const world = setup();
    const { node, store } = world;
    const draft = agentJob(queen, keys);
    const { sha256 } = node.jobs.submit(sealed('job', draft, queen));
    const { lease_id } = node.leases.claim(worker.id, 'c1', offer).lease!;
    const job = { job_id: draft.job_id, sha256, lease_id, last: 'b'.repeat(64) };
    const whileHeld = expectRefused(world, job.job_id, () => node.jobs.followup(followupEnvelope(job)), 'state_conflict');
    expect(whileHeld.details).toMatchObject({ state: 'leased' });
    store.putBlob(queen.id, outFile.sha256, outBytes);
    node.leases.result(lease_id, resultEnvelope(job, { status: 'failed', reason: 'agent_crashed' }));
    const last = store.listResults(queen.id, job.job_id)[0]!.sha256;
    const afterFailure = expectRefused(world, job.job_id, () => node.jobs.followup(followupEnvelope({ ...job, last })), 'worker_lost');
    expect(afterFailure.details).toMatchObject({ state: 'failed' });
  });

  it('6. refuses a follow-up that skips a seq or names another result, with state_conflict', () => {
    const world = setup();
    const job = doneJob(world);
    expectRefused(world, job.job_id, () => world.node.jobs.followup(followupEnvelope(job, 2)), 'state_conflict');
    const wrongPrev = followupEnvelope({ ...job, last: 'e'.repeat(64) });
    expectRefused(world, job.job_id, () => world.node.jobs.followup(wrongPrev), 'state_conflict');
  });

  it('7. answers worker_lost when the worker stopped keeping the workspace', () => {
    const world = setup();
    const job = doneJob(world);
    world.clock.advance(DEFAULT_LEASE_MS);
    expect(world.store.getLease(job.lease_id)?.status).toBe('ended');
    expect(stateOf(world, job.job_id)).toBe('done');
    expectRefused(world, job.job_id, () => world.node.jobs.followup(followupEnvelope(job)), 'worker_lost');
  });
});

describe('an agent job that failed', () => {
  const RAN = { files: [], timings: { run_ms: 40_000 } };
  const CRASHED = { ...RAN, status: 'failed', reason: 'agent_crashed' } as const;

  /** A job taken by the worker and answered with that result at seq 0. */
  function ended(world: World, result: Partial<ResultDraft>, draft: JobDraft = agentJob(queen, keys)): DoneJob {
    const { node } = world;
    const { sha256 } = node.jobs.submit(sealed('job', draft, queen));
    const { lease_id } = node.leases.claim(worker.id, `claim-${draft.job_id}`, offer).lease!;
    const envelope = resultEnvelope({ job_id: draft.job_id, sha256 }, result);
    const answer = node.leases.result(lease_id, envelope);
    expect(node.leases.result(lease_id, envelope)).toEqual(answer);
    return { job_id: draft.job_id, sha256, lease_id, last: answer.sha256 };
  }
  const leaseOf = (world: World, job: DoneJob) => world.store.getLease(job.lease_id)?.status;
  const keptOf = ({ node }: World, job: DoneJob) => node.jobs.status(queen.id, job.job_id).kept;

  it.each([
    ['crashed', CRASHED],
    ['hit a usage limit with no attempts left', { ...RAN, status: 'failed', reason: 'provider_rate_limited' }],
    ['ran out of time', { ...RAN, status: 'timeout', reason: 'wall_time' }],
  ] as const)('keeps its worker on the lease when it %s, takes a follow-up once however often it is sent, and may end done', (_, result) => {
    const world = setup();
    const job = ended(world, result);
    expect(stateOf(world, job.job_id)).toBe('failed');
    expect(leaseOf(world, job)).toBe('idle');

    const envelope = followupEnvelope(job);
    const first = world.node.jobs.followup(envelope);
    const before = trace(world, job.job_id);
    expect(world.node.jobs.followup(envelope)).toEqual(first);
    expect(trace(world, job.job_id)).toEqual(before);
    expect(stateOf(world, job.job_id)).toBe('leased');
    expect(keptOf(world, job)).toBeUndefined();
    expect(beater(world, job.lease_id)().deliveries).toEqual([envelope]);

    // It fails once more, and goes on once more.
    const second = world.node.leases.result(job.lease_id, resultEnvelope(job, { ...CRASHED, seq: 1 }));
    expect(leaseOf(world, job)).toBe('idle');
    world.node.jobs.followup(followupEnvelope({ ...job, last: second.sha256 }, 2));
    world.node.leases.result(job.lease_id, resultEnvelope(job, { ...RAN, seq: 2 }));
    expect(stateOf(world, job.job_id)).toBe('done');
  });

  it.each([
    ['a command job', { ...RAN, status: 'failed', reason: 'command_exit_nonzero' }, commandJob(queen, keys)],
    ['a job that failed before its work began', { ...RAN, timings: {}, status: 'failed', reason: 'worker_error' }, agentJob(queen, keys)],
    ['a job refused', { ...RAN, status: 'refused', reason: 'policy_image' }, agentJob(queen, keys)],
    ['a job whose worker took its queen out', { ...RAN, status: 'failed', reason: 'cancelled' }, agentJob(queen, keys)],
  ] as const)('ends the lease at once for %s: there is no folder to go on in', (_, result, draft) => {
    const world = setup();
    const job = ended(world, result, draft);
    expect(stateOf(world, job.job_id)).toBe('failed');
    expect(leaseOf(world, job)).toBe('ended');
    expect(keptOf(world, job)).toBeUndefined();
    expect(world.clock.pending).toBe(0);
  });

  it('that goes back to the queue is kept nowhere, and the follow-up goes on from the result of the worker that had it last', () => {
    const world = setup();
    const job = ended(world, { ...RAN, status: 'failed', reason: 'provider_rate_limited' }, agentJob(queen, keys, { attempts: 2 }));
    expect(stateOf(world, job.job_id)).toBe('queued');
    expect(leaseOf(world, job)).toBe('ended');
    const { lease_id } = world.node.leases.claim(worker.id, 'once more', offer).lease!;
    const { sha256: last } = world.node.leases.result(lease_id, resultEnvelope(job, { ...CRASHED, message: 'the second try' }));
    expect(() => world.node.jobs.followup(followupEnvelope(job))).toThrow(expect.objectContaining({ code: 'state_conflict' }));
    expect(world.node.jobs.followup(followupEnvelope({ ...job, last })).seq).toBe(1);
  });

  it('says who keeps the folder and until when, as its worker said, and that it is gone once that has passed or the worker went silent', () => {
    const world = setup();
    const { node, clock } = world;
    const job = ended(world, CRASHED);
    expect(keptOf(world, job)).toEqual({ worker: worker.id, until_ms: null });
    const beat = (counter: number, keep_ms: number) => node.leases.heartbeat(worker.id, job.lease_id, { counter, progress: { phase: 'idle', keep_ms } });
    beat(1, 90_000);
    beat(1, 90_000);
    expect(keptOf(world, job)).toEqual({ worker: worker.id, until_ms: T0 + 90_000 });
    clock.advance(50_000);
    beat(2, 40_000);
    clock.advance(39_999);
    expect(keptOf(world, job)).toEqual({ worker: worker.id, until_ms: T0 + 90_000 });
    clock.advance(1);
    expect(leaseOf(world, job)).toBe('idle');
    expect(keptOf(world, job)).toBeNull();
    // Not taken for a worker that has nothing to go on in, only to be lost a lease later.
    expectRefused(world, job.job_id, () => node.jobs.followup(followupEnvelope(job)), 'worker_lost');

    const silent = setup();
    const other = ended(silent, CRASHED);
    silent.clock.advance(DEFAULT_LEASE_MS);
    expect(keptOf(silent, other)).toBeNull();
  });

  it('a time said before the result counts from the result', () => {
    const world = setup();
    const draft = agentJob(queen, keys);
    const { sha256 } = world.node.jobs.submit(sealed('job', draft, queen));
    const { lease_id } = world.node.leases.claim(worker.id, 'c', offer).lease!;
    world.node.leases.heartbeat(worker.id, lease_id, { counter: 1, progress: { phase: 'collecting', keep_ms: 600_000 } });
    world.clock.advance(5_000);
    world.node.leases.result(lease_id, resultEnvelope({ job_id: draft.job_id, sha256 }, CRASHED));
    expect(world.node.jobs.status(queen.id, draft.job_id).kept).toEqual({ worker: worker.id, until_ms: T0 + 605_000 });
  });

  it('is let go by a close, sent once or twice, and a restarted node still takes its follow-up', () => {
    const world = setup();
    const job = ended(world, CRASHED);
    expect(world.node.jobs.close(queen.id, job.job_id)).toEqual(world.node.jobs.close(queen.id, job.job_id));
    expect(leaseOf(world, job)).toBe('ended');
    expect(errorOf(() => beater(world, job.lease_id)()).code).toBe('lease_expired');

    const store = new MemoryStore();
    const kept = ended(setup(store), CRASHED);
    const after = setup(store, new VirtualClock(T0 + 600_000));
    after.node.recover();
    const envelope = followupEnvelope(kept);
    after.node.jobs.followup(envelope);
    expect(beater(after, kept.lease_id)().deliveries).toEqual([envelope]);
    expect(after.node.leases.result(kept.lease_id, resultEnvelope(kept, { ...RAN, seq: 1 })).late).toBe(false);
    expect(stateOf(after, kept.job_id)).toBe('done');
  });
});

describe('follow-up delivery rules', () => {
  it('answers a repeated follow-up the same way, with no new event and no second delivery', () => {
    const world = setup();
    const job = doneJob(world);
    const envelope = followupEnvelope(job);
    const first = world.node.jobs.followup(envelope);
    const before = trace(world, job.job_id);
    expect(world.node.jobs.followup(envelope)).toEqual(first);
    expect(trace(world, job.job_id)).toEqual(before);
    expect(beater(world, job.lease_id)().deliveries).toEqual([envelope]);
  });

  it('refuses a result with a seq no follow-up asked for, with state_conflict', () => {
    const world = setup();
    const job = doneJob(world);
    expectRefused(world, job.job_id, () => world.node.leases.result(job.lease_id, resultEnvelope(job, { seq: 1 })), 'state_conflict');
    world.node.jobs.followup(followupEnvelope(job));
    expectRefused(world, job.job_id, () => world.node.leases.result(job.lease_id, resultEnvelope(job, { seq: 2 })), 'state_conflict');
  });

  it('makes the job lost, never queued, when the worker goes silent after a follow-up, even with attempts left', () => {
    const world = setup();
    const job = doneJob(world, agentJob(queen, keys, { attempts: 3 }));
    world.node.jobs.followup(followupEnvelope(job));
    world.clock.advance(DEFAULT_LEASE_MS);
    expect(stateOf(world, job.job_id)).toBe('lost');
    expect(world.node.leases.claim(worker.id, 'again', offer).lease).toBeNull();
  });

  it('fails the job, never requeues it, when the worker refuses a follow-up, even with attempts left', () => {
    const world = setup();
    const job = doneJob(world, agentJob(queen, keys, { attempts: 3 }));
    world.node.jobs.followup(followupEnvelope(job));
    world.node.leases.result(job.lease_id, resultEnvelope(job, { seq: 1, status: 'refused', reason: 'policy_limits', files: [] }));
    expect(stateOf(world, job.job_id)).toBe('failed');
  });

  it('accepts a late result for a follow-up after the job was lost, and marks it late', () => {
    const world = setup();
    const job = doneJob(world);
    world.node.jobs.followup(followupEnvelope(job));
    world.clock.advance(DEFAULT_LEASE_MS);
    expect(world.node.leases.result(job.lease_id, resultEnvelope(job, { seq: 1 })).late).toBe(true);
    expect(stateOf(world, job.job_id)).toBe('done');
  });

  it('delivers a cancel sent during a follow-up and ends the lease', () => {
    const world = setup();
    const job = doneJob(world);
    const followup = followupEnvelope(job);
    world.node.jobs.followup(followup);
    const cancel = seal('cancel', { job_id: job.job_id, queen: queen.id }, queen);
    world.node.jobs.cancel(cancel);
    expect(world.store.getLease(job.lease_id)?.status).toBe('ended');
    expect(beater(world, job.lease_id)().deliveries).toEqual([followup, cancel]);
    expect(stateOf(world, job.job_id)).toBe('cancelled');
    expect(world.clock.pending).toBe(0);
  });

  it('survives a node restart in the middle of a follow-up: the envelope still arrives and the result is accepted', () => {
    const store = new MemoryStore();
    const before = setup(store);
    const job = doneJob(before);
    const envelope = followupEnvelope(job);
    before.node.jobs.followup(envelope);

    const after = setup(store, new VirtualClock(T0 + 10 * DEFAULT_LEASE_MS));
    after.node.recover();
    expect(beater(after, job.lease_id)().deliveries).toEqual([envelope]);
    expect(after.node.leases.result(job.lease_id, resultEnvelope(job, { seq: 1 })).late).toBe(false);
    expect(stateOf(after, job.job_id)).toBe('done');
  });
});

describe('faults a review found', () => {
  it('leaves the job leased on an idle beat that first carries the follow-up: only a running beat starts it', () => {
    const world = setup();
    const job = doneJob(world);
    const envelope = followupEnvelope(job);
    world.node.jobs.followup(envelope);
    const beat = world.node.leases.heartbeat(worker.id, job.lease_id, { counter: 1, progress: { phase: 'idle' } });
    expect(beat.deliveries).toEqual([envelope]);
    expect(world.node.jobs.status(queen.id, job.job_id).state).toBe('leased');
  });

  it('delivers nothing more for a closed job: a follow-up its worker never fetched is dropped', () => {
    const world = setup();
    const job = doneJob(world);
    world.node.jobs.followup(followupEnvelope(job));
    world.clock.advance(DEFAULT_LEASE_MS);
    expect(world.node.jobs.status(queen.id, job.job_id).state).toBe('lost');
    world.node.jobs.close(queen.id, job.job_id);
    const code = (() => {
      try {
        world.node.leases.heartbeat(worker.id, job.lease_id, { counter: 1, progress: { phase: 'idle' } });
      } catch (error) {
        return (error as NectaryError).code;
      }
      return 'answered';
    })();
    expect(code).toBe('lease_expired');
  });

  it('answers a result sent again after close with lease_expired, not with a request for its blobs', () => {
    const world = setup();
    const draft = agentJob(queen, keys);
    const { sha256 } = world.node.jobs.submit(sealed('job', draft, queen));
    const { lease_id } = world.node.leases.claim(worker.id, 'c', offer).lease!;
    world.store.putBlob(queen.id, outFile.sha256, outBytes);
    const envelope = resultEnvelope({ job_id: draft.job_id, sha256 });
    world.node.leases.result(lease_id, envelope);
    world.node.jobs.close(queen.id, draft.job_id);
    expect(() => world.node.leases.result(lease_id, envelope)).toThrowError(
      expect.objectContaining({ code: 'lease_expired' }) as Error,
    );
  });
});

describe('close', () => {
  it('deletes results and the blobs only this job names, keeps the job record, and leaves no timer', () => {
    const world = setup();
    const { node, store, clock } = world;
    const ownBytes = utf8('only for the closed job');
    const sharedBytes = utf8('shared with an open job');
    const own = sha256Hex(ownBytes);
    const shared = sha256Hex(sharedBytes);
    store.putBlob(queen.id, own, ownBytes);
    store.putBlob(queen.id, shared, sharedBytes);
    const input = (sha256: string, bytes: Uint8Array, path: string) => ({ kind: 'blob' as const, sha256, size: bytes.length, path });

    const job = doneJob(world, agentJob(queen, keys, { inputs: [input(own, ownBytes, 'own.txt'), input(shared, sharedBytes, 'shared.txt')] }));
    node.jobs.submit(sealed('job', agentJob(queen, keys, { inputs: [input(shared, sharedBytes, 'shared.txt')] }), queen));
    const pendingBefore = clock.pending;

    expect(node.jobs.close(queen.id, job.job_id).state).toBe('closed');
    expect(store.listResults(queen.id, job.job_id)).toEqual([]);
    expect(store.getBlob(queen.id, own)).toBeNull();
    expect(store.getBlob(queen.id, outFile.sha256)).toBeNull();
    expect(store.getBlob(queen.id, shared)).toEqual(sharedBytes);
    expect(node.jobs.status(queen.id, job.job_id).state).toBe('closed');
    expect(clock.pending).toBe(pendingBefore - 1);
    expect(errorOf(() => beater(world, job.lease_id)()).code).toBe('lease_expired');
  });

  it('changes nothing on a second close', () => {
    const world = setup();
    const job = doneJob(world);
    world.node.jobs.close(queen.id, job.job_id);
    const before = trace(world, job.job_id);
    expect(world.node.jobs.close(queen.id, job.job_id)).toEqual({ job_id: job.job_id, state: 'closed' });
    expect(trace(world, job.job_id)).toEqual(before);
  });
});
