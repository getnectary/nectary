import { describe, expect, it } from 'vitest';
import { DEFAULT_LEASE_MS, KEPT_LEASES, MemoryStore, Node, type Beat, type Offer } from '../../src/node/index.ts';
import {
  NectaryError,
  seal,
  sha256Hex,
  utf8,
  type Envelope,
  type JobDraft,
  type ResultDraft,
} from '../../src/protocol/index.ts';
import { agentJob, commandJob, doneResult, newKeyPair, SeededRandom, T0, uploadNotes, VirtualClock, sealerFor, type TestKey } from '../../src/testkit/index.ts';

const keys = new SeededRandom(3);
const queenA = newKeyPair(keys);
const queenB = newKeyPair(keys);
const workerA = newKeyPair(keys);
const workerB = newKeyPair(keys);
const sealed = sealerFor(workerA, workerB);

const outBytes = utf8('summary\n');
const outFile = { name: 'summary.md', size: outBytes.length, sha256: sha256Hex(outBytes) };

function setup(store = new MemoryStore(), clock = new VirtualClock(T0)) {
  for (const queen of [queenA, queenB]) uploadNotes(store, queen.id);
  const random = new SeededRandom(7);
  const node = new Node(store, clock, random);
  return { store, clock, random, node };
}

function offer(overrides: Partial<Offer> = {}): Offer {
  return {
    kinds: ['agent', 'command'],
    adapters: ['fake'],
    sandboxes: ['docker'],
    images: [],
    resources: {},
    queens: [queenA.id, queenB.id],
    free_slots: 1,
    ...overrides,
  };
}

function submit(node: Node, overrides: Partial<JobDraft> = {}, queen: TestKey = queenA) {
  const draft = agentJob(queen, keys, overrides);
  const answer = node.jobs.submit(sealed('job', draft, queen));
  return { job_id: draft.job_id, sha256: answer.sha256, queen };
}

function resultEnvelope(worker: TestKey, job: { job_id: string; sha256: string }, overrides: Partial<ResultDraft> = {}): Envelope {
  return sealed('result', doneResult(worker, job, { files: [outFile], ...overrides }), worker);
}

function upload(store: MemoryStore, queen: TestKey = queenA): void {
  store.putBlob(queen.id, outFile.sha256, outBytes);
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

function stateOf(node: Node, job: { job_id: string; queen: TestKey }) {
  return node.jobs.status(job.queen.id, job.job_id).state;
}

describe('claim', () => {
  it('gives the oldest queued job that fits, with a lease, and marks it leased', () => {
    const { clock, node } = setup();
    const first = submit(node);
    clock.advance(1_000);
    submit(node);
    const answer = node.leases.claim(workerA.id, 'c1', offer()).lease;
    expect(answer).not.toBeNull();
    expect(answer!.deadline_ms).toBe(T0 + 1_000 + DEFAULT_LEASE_MS);
    expect(answer!.lease_id).toMatch(/^[0-9a-f]{32}$/);
    expect(node.jobs.status(queenA.id, first.job_id)).toMatchObject({ state: 'leased', attempts_used: 1 });
  });

  it('takes the oldest job across queens', () => {
    const { clock, node } = setup();
    const older = submit(node, {}, queenB);
    clock.advance(1);
    submit(node, {}, queenA);
    node.leases.claim(workerA.id, 'c1', offer()).lease;
    expect(stateOf(node, older)).toBe('leased');
  });

  it('returns the same lease for a second claim with the same claim_id, and takes no second job', () => {
    const { node } = setup();
    submit(node);
    const other = submit(node);
    const first = node.leases.claim(workerA.id, 'c1', offer()).lease;
    expect(node.leases.claim(workerA.id, 'c1', offer()).lease).toEqual(first);
    expect(stateOf(node, other)).toBe('queued');
  });

  it('answers a repeated claim with null once its lease has ended, and takes no other job', () => {
    const { clock, node } = setup();
    submit(node);
    const second = submit(node);
    node.leases.claim(workerA.id, 'c1', offer()).lease;
    clock.advance(DEFAULT_LEASE_MS);
    expect(node.leases.claim(workerA.id, 'c1', offer()).lease).toBeNull();
    expect(stateOf(node, second)).toBe('queued');
  });

  it('answers an empty claim repeated after a submit with null again, and leases nothing', () => {
    const { clock, node } = setup();
    expect(node.leases.claim(workerA.id, 'c1', offer()).lease).toBeNull();
    clock.advance(3_000);
    const job = submit(node);
    expect(node.leases.claim(workerA.id, 'c1', offer()).lease).toBeNull();
    expect(stateOf(node, job)).toBe('queued');
    expect(node.leases.claim(workerA.id, 'c2', offer()).lease).not.toBeNull();
    expect(stateOf(node, job)).toBe('leased');
  });

  it('answers an empty claim repeated after a node restart with null again', () => {
    const store = new MemoryStore();
    const before = setup(store);
    expect(before.node.leases.claim(workerA.id, 'c1', offer()).lease).toBeNull();
    const after = setup(store, new VirtualClock(T0 + 3_000)).node;
    after.recover();
    const job = submit(after);
    expect(after.leases.claim(workerA.id, 'c1', offer()).lease).toBeNull();
    expect(stateOf(after, job)).toBe('queued');
  });

  it('keeps an empty claim apart per worker: another worker may use the same claim_id', () => {
    const { node } = setup();
    expect(node.leases.claim(workerA.id, 'c1', offer()).lease).toBeNull();
    submit(node);
    expect(node.leases.claim(workerB.id, 'c1', offer()).lease).not.toBeNull();
  });

  it('forgets an empty claim after two lease periods: a copy that late takes a job like a new claim', () => {
    const { clock, node } = setup();
    expect(node.leases.claim(workerA.id, 'c1', offer()).lease).toBeNull();
    clock.advance(2 * DEFAULT_LEASE_MS - 1);
    const job = submit(node);
    expect(node.leases.claim(workerA.id, 'c1', offer()).lease).toBeNull();
    clock.advance(2);
    expect(node.leases.claim(workerA.id, 'c1', offer()).lease).not.toBeNull();
    expect(stateOf(node, job)).toBe('leased');
  });

  it('still answers a lease-giving claim with its lease once its record is pruned', () => {
    const { clock, node } = setup();
    submit(node);
    const first = node.leases.claim(workerA.id, 'c1', offer()).lease!;
    for (let counter = 1; counter <= 3; counter++) {
      clock.advance(DEFAULT_LEASE_MS - 1);
      node.leases.heartbeat(workerA.id, first.lease_id, { counter, progress: { phase: 'running' } });
    }
    expect(node.leases.claim(workerA.id, 'c1', offer()).lease?.lease_id).toBe(first.lease_id);
  });

  it.each([
    ['an empty claim_id', '', {}],
    ['a kind that does not exist', 'c1', { kinds: ['render'] }],
    ['a queen that is not a key id', 'c1', { queens: ['everyone'] }],
    ['a fractional free_slots', 'c1', { free_slots: 0.5 }],
  ])('refuses a claim with %s, with bad_request, and leases nothing', (_, claimId, overrides) => {
    const { node } = setup();
    const job = submit(node);
    expect(errorOf(() => node.leases.claim(workerA.id, claimId, offer(overrides as Partial<Offer>)).lease).code).toBe('bad_request');
    expect(stateOf(node, job)).toBe('queued');
  });

  it('returns null when no queued job fits, and when the worker has no free slot', () => {
    const { node } = setup();
    expect(node.leases.claim(workerA.id, 'c1', offer()).lease).toBeNull();
    const job = submit(node);
    expect(node.leases.claim(workerA.id, 'c2', offer({ free_slots: 0 })).lease).toBeNull();
    expect(stateOf(node, job)).toBe('queued');
  });

  it('never gives a job to a worker on its deny list', () => {
    const { node } = setup();
    submit(node, { workers: { deny: [workerA.id] } });
    expect(node.leases.claim(workerA.id, 'c1', offer()).lease).toBeNull();
    expect(node.leases.claim(workerB.id, 'c1', offer()).lease).not.toBeNull();
  });

  it('never gives a job to a worker missing from its non-empty allow list', () => {
    const { node } = setup();
    submit(node, { workers: { allow: [workerB.id] } });
    expect(node.leases.claim(workerA.id, 'c1', offer()).lease).toBeNull();
    expect(node.leases.claim(workerB.id, 'c1', offer()).lease).not.toBeNull();
  });

  it('never gives a job of a queen the worker has not accepted', () => {
    const { node } = setup();
    submit(node);
    expect(node.leases.claim(workerA.id, 'c1', offer({ queens: [queenB.id] })).lease).toBeNull();
  });

  it.each<[string, Partial<JobDraft>, Partial<Offer>]>([
    ['a kind it does not offer', {}, { kinds: ['command'] }],
    ['an adapter it does not have', {}, { adapters: ['other'] }],
    ['a sandbox it does not offer', { needs: { sandbox: 'host' } }, {}],
    ['any sandbox, when it offers none', { needs: { sandbox: 'any' } }, { sandboxes: [] }],
    ['an image it does not have', { needs: { image: `img@sha256:${'1'.repeat(64)}` } }, {}],
    ['more cpu than it has', { needs: { resources: { cpu: 8 } } }, { resources: { cpu: 4 } }],
    ['more memory than it has', { needs: { resources: { memory_mb: 4096 } } }, { resources: { memory_mb: 1024 } }],
    ['a gpu it does not have', { needs: { resources: { gpu: true } } }, {}],
  ])('never gives a job that needs %s', (_, job, workerOffer) => {
    const { node } = setup();
    submit(node, job);
    expect(node.leases.claim(workerA.id, 'c1', offer(workerOffer)).lease).toBeNull();
  });

  it('gives a command job to a worker offering commands only', () => {
    const { node } = setup();
    const draft = commandJob(queenA, keys);
    node.jobs.submit(sealed('job', draft, queenA));
    expect(node.leases.claim(workerA.id, 'c1', offer({ kinds: ['command'], adapters: [] })).lease).not.toBeNull();
  });
});

describe('a worker that still holds the work of a job whose lease ran out', () => {
  it('gets that job back without a free slot, ahead of older jobs', () => {
    const { clock, node } = setup();
    const older = submit(node, { attempts: 2 });
    const held = submit(node, { attempts: 2 });
    node.leases.claim(workerB.id, 'b1', offer()).lease;
    node.leases.claim(workerA.id, 'a1', offer()).lease;
    clock.advance(DEFAULT_LEASE_MS);
    expect([stateOf(node, older), stateOf(node, held)]).toEqual(['queued', 'queued']);
    const back = node.leases.claim(workerA.id, 'a2', offer({ free_slots: 0, holding: [held.job_id] })).lease!;
    expect(node.jobs.status(queenA.id, held.job_id).state).toBe('leased');
    expect(stateOf(node, older)).toBe('queued');
    expect(node.leases.result(back.lease_id, resultEnvelope(workerA, held, { files: [] })).late).toBe(false);
    expect(stateOf(node, held)).toBe('done');
  });

  it('gets nothing for a job it names but never had, when it has no free slot', () => {
    const { node } = setup();
    const job = submit(node);
    expect(node.leases.claim(workerA.id, 'a1', offer({ free_slots: 0, holding: [job.job_id] })).lease).toBeNull();
    expect(stateOf(node, job)).toBe('queued');
  });

  it('gets nothing for a job it named after another worker took it', () => {
    const { clock, node } = setup();
    const job = submit(node, { attempts: 2 });
    node.leases.claim(workerA.id, 'a1', offer()).lease;
    clock.advance((1 + KEPT_LEASES.min) * DEFAULT_LEASE_MS);
    expect(node.leases.claim(workerB.id, 'b1', offer()).lease).not.toBeNull();
    expect(node.leases.claim(workerA.id, 'a2', offer({ free_slots: 0, holding: [job.job_id] })).lease).toBeNull();
  });
});

describe('heartbeat', () => {
  it('moves the lease deadline, so a worker that keeps beating keeps the job', () => {
    const { clock, node } = setup();
    const job = submit(node);
    const { lease_id } = node.leases.claim(workerA.id, 'c1', offer()).lease!;
    for (let counter = 1; counter <= 5; counter++) {
      clock.advance(DEFAULT_LEASE_MS - 1);
      const answer = node.leases.heartbeat(workerA.id, lease_id, { counter, progress: { phase: 'fetching' } });
      expect(answer.deadline_ms).toBe(clock.nowMs() + DEFAULT_LEASE_MS);
    }
    expect(stateOf(node, job)).toBe('leased');
  });

  it('marks the job started on the first beat in the running phase, and only once', () => {
    const { store, node } = setup();
    const job = submit(node);
    const { lease_id } = node.leases.claim(workerA.id, 'c1', offer()).lease!;
    node.leases.heartbeat(workerA.id, lease_id, { counter: 1, progress: { phase: 'starting' } });
    expect(stateOf(node, job)).toBe('leased');
    node.leases.heartbeat(workerA.id, lease_id, { counter: 2, progress: { phase: 'running', tail: 'step 1' } });
    node.leases.heartbeat(workerA.id, lease_id, { counter: 3, progress: { phase: 'running', tail: 'step 2' } });
    expect(stateOf(node, job)).toBe('running');
    expect(store.listEvents(queenA.id, 0).filter((event) => event.kind === 'state' && event.event === 'started')).toHaveLength(1);
    expect(store.getLease(lease_id)?.progress).toEqual({ phase: 'running', tail: 'step 2' });
  });

  it('changes nothing for an old or repeated counter, and answers it normally', () => {
    const { clock, store, node } = setup();
    submit(node);
    const { lease_id } = node.leases.claim(workerA.id, 'c1', offer()).lease!;
    const first = node.leases.heartbeat(workerA.id, lease_id, { counter: 2, progress: { phase: 'fetching' } });
    const lease = store.getLease(lease_id);
    clock.advance(1_000);
    expect(node.leases.heartbeat(workerA.id, lease_id, { counter: 2, progress: { phase: 'running' } })).toEqual(first);
    expect(node.leases.heartbeat(workerA.id, lease_id, { counter: 1, progress: { phase: 'running' } })).toEqual(first);
    expect(store.getLease(lease_id)).toEqual(lease);
  });

  it('says of an ended job what its work last printed, the same when the last beat comes twice, until the job is closed', () => {
    const { store, node } = setup();
    const job = submit(node, { run: { kind: 'command', argv: ['true'] }, needs: { sandbox: 'docker' } });
    const { lease_id } = node.leases.claim(workerA.id, 'c1', offer({ kinds: ['command'] })).lease!;
    node.leases.heartbeat(workerA.id, lease_id, { counter: 1, progress: { phase: 'running', tail: 'step 1\n' } });
    const last = { counter: 2, progress: { phase: 'collecting' as const, tail: 'step 1\nstep 2\n' } };
    const answer = node.leases.heartbeat(workerA.id, lease_id, last);
    expect(node.leases.heartbeat(workerA.id, lease_id, last)).toEqual(answer);
    upload(store);
    node.leases.result(lease_id, resultEnvelope(workerA, job));

    const ended = node.jobs.status(queenA.id, job.job_id);
    expect(ended).toMatchObject({ state: 'done', worker: { worker: workerA.id, stalled: false, progress: { phase: 'collecting', tail: 'step 1\nstep 2\n' } } });
    expect(node.jobs.status(queenA.id, job.job_id).worker).toEqual(ended.worker);

    node.jobs.close(queenA.id, job.job_id);
    expect(node.jobs.status(queenA.id, job.job_id).worker).toBeUndefined();
  });

  it('says nothing of a worker for a job that ended with no worker ever on it', () => {
    const { clock, node } = setup();
    const job = submit(node, { expires_at_ms: T0 + 60_000 });
    clock.advance(60_000);
    expect(node.jobs.status(queenA.id, job.job_id)).toMatchObject({ state: 'expired' });
    expect(node.jobs.status(queenA.id, job.job_id).worker).toBeUndefined();
  });

  it.each([
    ['a counter that is not a number', { counter: Number.NaN, progress: { phase: 'running' } }],
    ['a negative counter', { counter: -5, progress: { phase: 'running' } }],
    ['a phase that does not exist', { counter: 1, progress: { phase: 'napping' } }],
    ['a tail over the limit', { counter: 1, progress: { phase: 'running', tail: 'x'.repeat(8_001) } }],
    ['an ack that is not a sha256', { counter: 1, progress: { phase: 'running' }, acks: ['nope'] }],
  ])('refuses a beat with %s, with bad_request, and leaves the lease as it was', (_, beat) => {
    const { store, node } = setup();
    submit(node);
    const { lease_id } = node.leases.claim(workerA.id, 'c1', offer()).lease!;
    const lease = store.getLease(lease_id);
    expect(errorOf(() => node.leases.heartbeat(workerA.id, lease_id, beat as Beat)).code).toBe('bad_request');
    expect(store.getLease(lease_id)).toEqual(lease);
  });

  it('refuses a beat from another worker with forbidden, and an unknown lease with not_found', () => {
    const { node } = setup();
    submit(node);
    const { lease_id } = node.leases.claim(workerA.id, 'c1', offer()).lease!;
    expect(errorOf(() => node.leases.heartbeat(workerB.id, lease_id, { counter: 1, progress: { phase: 'running' } })).code).toBe('forbidden');
    expect(errorOf(() => node.leases.heartbeat(workerA.id, 'f'.repeat(32), { counter: 1, progress: { phase: 'running' } })).code).toBe('not_found');
  });
});

describe('lease expiry', () => {
  it('makes the job lost when the worker goes silent and no attempts remain', () => {
    const { clock, node } = setup();
    const job = submit(node);
    const { lease_id } = node.leases.claim(workerA.id, 'c1', offer()).lease!;
    clock.advance(DEFAULT_LEASE_MS);
    expect(stateOf(node, job)).toBe('lost');
    expect(errorOf(() => node.leases.heartbeat(workerA.id, lease_id, { counter: 1, progress: { phase: 'running' } })).code).toBe('lease_expired');
  });

  it('puts the job back in the queue while attempts remain, for another worker to take', () => {
    const { clock, node } = setup();
    const job = submit(node, { attempts: 2 });
    node.leases.claim(workerA.id, 'c1', offer()).lease;
    clock.advance(DEFAULT_LEASE_MS);
    expect(stateOf(node, job)).toBe('queued');
    clock.advance(KEPT_LEASES.min * DEFAULT_LEASE_MS);
    expect(node.leases.claim(workerB.id, 'c1', offer()).lease).not.toBeNull();
    expect(node.jobs.status(queenA.id, job.job_id).attempts_used).toBe(2);
  });

  it('lets the worker that went silent take the job back as a new attempt, when it returns', () => {
    const { clock, store, node } = setup();
    const job = submit(node, { attempts: 2 });
    const first = node.leases.claim(workerA.id, 'c1', offer()).lease!;
    clock.advance(DEFAULT_LEASE_MS);
    const second = node.leases.claim(workerA.id, 'c2', offer()).lease!;
    expect(second.lease_id).not.toBe(first.lease_id);
    upload(store);
    expect(node.leases.result(second.lease_id, resultEnvelope(workerA, job)).late).toBe(false);
    expect(stateOf(node, job)).toBe('done');
  });

  it('expires a job that goes back to the queue after its own expiry passed', () => {
    const { clock, node } = setup();
    const job = submit(node, { attempts: 2, expires_at_ms: T0 + 30_000 });
    node.leases.claim(workerA.id, 'c1', offer()).lease;
    clock.advance(DEFAULT_LEASE_MS);
    expect(stateOf(node, job)).toBe('expired');
    expect(node.jobs.status(queenA.id, job.job_id).timeline.map((entry) => entry.event)).toEqual([
      'claim',
      'lease_expired_retry',
      'queue_expired',
    ]);
  });
});

describe('result', () => {
  it('settles the job as done and answers a repeat with the same answer', () => {
    const { store, node } = setup();
    const job = submit(node);
    const { lease_id } = node.leases.claim(workerA.id, 'c1', offer()).lease!;
    upload(store);
    const envelope = resultEnvelope(workerA, job);
    const first = node.leases.result(lease_id, envelope);
    expect(first).toMatchObject({ job_id: job.job_id, seq: 0, late: false });
    expect(stateOf(node, job)).toBe('done');
    const events = store.listEvents(queenA.id, 0);
    expect(node.leases.result(lease_id, envelope)).toEqual(first);
    expect(store.listEvents(queenA.id, 0)).toEqual(events);
    expect(store.listResults(queenA.id, job.job_id)).toHaveLength(1);
  });

  it.each([
    ['failed', { status: 'failed', reason: 'agent_crashed' }],
    ['timeout', { status: 'timeout', reason: 'wall_time' }],
  ] as const)('settles the job as failed on a %s result', (_, overrides) => {
    const { store, node } = setup();
    const job = submit(node);
    const { lease_id } = node.leases.claim(workerA.id, 'c1', offer()).lease!;
    upload(store);
    node.leases.result(lease_id, resultEnvelope(workerA, job, overrides));
    expect(stateOf(node, job)).toBe('failed');
  });

  it('refuses a result not signed by the lease holder, with forbidden', () => {
    const { store, node } = setup();
    const job = submit(node);
    const { lease_id } = node.leases.claim(workerA.id, 'c1', offer()).lease!;
    upload(store);
    expect(errorOf(() => node.leases.result(lease_id, resultEnvelope(workerB, job))).code).toBe('forbidden');
    expect(stateOf(node, job)).toBe('leased');
  });

  it('refuses a result whose job_sha256 is not the job\'s, with bad_request', () => {
    const { store, node } = setup();
    const job = submit(node);
    const { lease_id } = node.leases.claim(workerA.id, 'c1', offer()).lease!;
    upload(store);
    const wrong = resultEnvelope(workerA, { job_id: job.job_id, sha256: 'e'.repeat(64) });
    expect(errorOf(() => node.leases.result(lease_id, wrong)).code).toBe('bad_request');
  });

  it('lists the blobs not uploaded yet with missing_blobs, and accepts the result once they are', () => {
    const { store, node } = setup();
    const job = submit(node);
    const { lease_id } = node.leases.claim(workerA.id, 'c1', offer()).lease!;
    const envelope = resultEnvelope(workerA, job);
    const error = errorOf(() => node.leases.result(lease_id, envelope));
    expect(error.code).toBe('missing_blobs');
    expect(error.details).toEqual({ sha256: [outFile.sha256] });
    expect(stateOf(node, job)).toBe('leased');
    upload(store);
    expect(node.leases.result(lease_id, envelope).late).toBe(false);
  });

  it('refuses a different result for the same lease and seq, with state_conflict', () => {
    const { store, node } = setup();
    const job = submit(node);
    const { lease_id } = node.leases.claim(workerA.id, 'c1', offer()).lease!;
    upload(store);
    node.leases.result(lease_id, resultEnvelope(workerA, job));
    const other = resultEnvelope(workerA, job, { message: 'another answer' });
    expect(errorOf(() => node.leases.result(lease_id, other)).code).toBe('state_conflict');
  });

  it('puts a refused job back in the queue while attempts remain, and never offers it again to the worker that refused', () => {
    const { node } = setup();
    const job = submit(node, { attempts: 2 });
    const { lease_id } = node.leases.claim(workerA.id, 'c1', offer()).lease!;
    node.leases.result(lease_id, resultEnvelope(workerA, job, { status: 'refused', reason: 'policy_kind', files: [] }));
    expect(stateOf(node, job)).toBe('queued');
    expect(node.leases.claim(workerA.id, 'c2', offer()).lease).toBeNull();
    expect(node.leases.claim(workerB.id, 'c1', offer()).lease).not.toBeNull();
  });

  it('fails a refused job when no attempts remain', () => {
    const { node } = setup();
    const job = submit(node);
    const { lease_id } = node.leases.claim(workerA.id, 'c1', offer()).lease!;
    node.leases.result(lease_id, resultEnvelope(workerA, job, { status: 'refused', reason: 'policy_image', files: [] }));
    expect(stateOf(node, job)).toBe('failed');
  });

  it('stores a result that arrives after the job was lost, marks it late, and settles the job', () => {
    const { clock, store, node } = setup();
    const job = submit(node);
    const { lease_id } = node.leases.claim(workerA.id, 'c1', offer()).lease!;
    clock.advance(DEFAULT_LEASE_MS);
    upload(store);
    expect(node.leases.result(lease_id, resultEnvelope(workerA, job)).late).toBe(true);
    expect(stateOf(node, job)).toBe('done');
    expect(store.listResults(queenA.id, job.job_id).map((result) => result.late)).toEqual([true]);
  });

  it('with two attempts: worker A goes silent, worker B takes the job, B\'s result wins and A\'s gets lease_expired', () => {
    const { clock, store, node } = setup();
    const job = submit(node, { attempts: 2 });
    const leaseA = node.leases.claim(workerA.id, 'c1', offer()).lease!.lease_id;
    clock.advance((1 + KEPT_LEASES.min) * DEFAULT_LEASE_MS);
    const leaseB = node.leases.claim(workerB.id, 'c1', offer()).lease!.lease_id;
    upload(store);
    expect(node.leases.result(leaseB, resultEnvelope(workerB, job)).late).toBe(false);
    expect(errorOf(() => node.leases.result(leaseA, resultEnvelope(workerA, job))).code).toBe('lease_expired');
    expect(stateOf(node, job)).toBe('done');
    expect(store.listResults(queenA.id, job.job_id).map((result) => result.worker)).toEqual([workerB.id]);
  });

  it('answers a worker whose lease is over with lease_expired before asking it for any blob', () => {
    const { clock, node } = setup();
    const job = submit(node, { attempts: 2 });
    const { lease_id } = node.leases.claim(workerA.id, 'c1', offer()).lease!;
    clock.advance(DEFAULT_LEASE_MS);
    expect(errorOf(() => node.leases.result(lease_id, resultEnvelope(workerA, job))).code).toBe('lease_expired');
  });

  it('answers a worker that lost its lease to the queue with lease_expired', () => {
    const { clock, store, node } = setup();
    const job = submit(node, { attempts: 2 });
    const { lease_id } = node.leases.claim(workerA.id, 'c1', offer()).lease!;
    clock.advance(DEFAULT_LEASE_MS);
    upload(store);
    expect(errorOf(() => node.leases.result(lease_id, resultEnvelope(workerA, job))).code).toBe('lease_expired');
    expect(stateOf(node, job)).toBe('queued');
  });
});

describe('cancel of a held job', () => {
  it('ends the lease and delivers the signed cancel on heartbeats until the worker acknowledges it', () => {
    const { store, node } = setup();
    const job = submit(node);
    const { lease_id } = node.leases.claim(workerA.id, 'c1', offer()).lease!;
    const cancel = seal('cancel', { job_id: job.job_id, queen: queenA.id }, queenA);
    node.jobs.cancel(cancel);
    expect(store.getLease(lease_id)?.status).toBe('ended');

    const beat = (counter: number, acks?: string[]) =>
      node.leases.heartbeat(workerA.id, lease_id, { counter, progress: { phase: 'running' }, acks });
    expect(beat(1).deliveries).toEqual([cancel]);
    expect(beat(2).deliveries).toEqual([cancel]);
    const sha = store.getLease(lease_id)!.pending[0]!.sha256;
    expect(beat(3, [sha]).deliveries).toEqual([]);
    expect(errorOf(() => beat(4)).code).toBe('lease_expired');
    expect(stateOf(node, job)).toBe('cancelled');
  });

  it('answers the beat that acknowledged the cancel the same way when it is sent again', () => {
    const { store, node } = setup();
    const job = submit(node);
    const { lease_id } = node.leases.claim(workerA.id, 'c1', offer()).lease!;
    node.jobs.cancel(seal('cancel', { job_id: job.job_id, queen: queenA.id }, queenA));
    const sha = store.getLease(lease_id)!.pending[0]!.sha256;
    const ack = { counter: 1, progress: { phase: 'running' as const }, acks: [sha] };
    const first = node.leases.heartbeat(workerA.id, lease_id, ack);
    expect(node.leases.heartbeat(workerA.id, lease_id, ack)).toEqual(first);
  });

  it('answers a result sent after the cancel with lease_expired', () => {
    const { store, node } = setup();
    const job = submit(node);
    const { lease_id } = node.leases.claim(workerA.id, 'c1', offer()).lease!;
    node.jobs.cancel(seal('cancel', { job_id: job.job_id, queen: queenA.id }, queenA));
    upload(store);
    expect(errorOf(() => node.leases.result(lease_id, resultEnvelope(workerA, job))).code).toBe('lease_expired');
  });
});

describe('after a done result', () => {
  function finish(run?: JobDraft['run']) {
    const context = setup();
    const job = submit(context.node, run === undefined ? {} : { run, inputs: [] });
    const { lease_id } = context.node.leases.claim(workerA.id, 'c1', offer()).lease!;
    upload(context.store);
    context.node.leases.result(lease_id, resultEnvelope(workerA, job));
    const beat = (counter: number) =>
      context.node.leases.heartbeat(workerA.id, lease_id, { counter, progress: { phase: 'collecting' } });
    return { ...context, job, lease_id, beat };
  }

  it('keeps the worker of an agent job on its lease, so a follow-up can still reach it', () => {
    const { clock, store, node, job, lease_id, beat } = finish();
    expect(store.getLease(lease_id)?.status).toBe('idle');
    for (let counter = 1; counter <= 3; counter++) {
      clock.advance(DEFAULT_LEASE_MS - 1);
      expect(beat(counter).deadline_ms).toBe(clock.nowMs() + DEFAULT_LEASE_MS);
    }
    expect(store.getLease(lease_id)?.status).toBe('idle');
    expect(stateOf(node, job)).toBe('done');
  });

  it('ends the lease when that worker goes silent, and leaves the job done with nothing new recorded', () => {
    const { clock, store, node, job, lease_id, beat } = finish();
    const events = store.listEvents(queenA.id, 0);
    clock.advance(DEFAULT_LEASE_MS);
    expect(store.getLease(lease_id)?.status).toBe('ended');
    expect(stateOf(node, job)).toBe('done');
    expect(store.listEvents(queenA.id, 0)).toEqual(events);
    expect(clock.pending).toBe(0);
    expect(errorOf(() => beat(1)).code).toBe('lease_expired');
  });

  it('tells the worker to drop the workspace, with lease_expired, once the queen closes the job', () => {
    const { node, job, beat } = finish();
    beat(1);
    node.jobs.close(queenA.id, job.job_id);
    expect(errorOf(() => beat(2)).code).toBe('lease_expired');
  });

  it('ends the lease of a command job at once: it can get no follow-up', () => {
    const { clock, store, lease_id, beat } = finish({ kind: 'command', argv: ['make'] });
    expect(store.getLease(lease_id)?.status).toBe('ended');
    expect(clock.pending).toBe(0);
    expect(errorOf(() => beat(1)).code).toBe('lease_expired');
  });

  it.each([
    ['failed', { status: 'failed', reason: 'agent_crashed' }],
    ['refused', { status: 'refused', reason: 'policy_kind' }],
  ] as const)('ends the lease at once on a %s result of work that never began', (_, overrides) => {
    const { store, node } = setup();
    const job = submit(node);
    const { lease_id } = node.leases.claim(workerA.id, 'c1', offer()).lease!;
    upload(store);
    node.leases.result(lease_id, resultEnvelope(workerA, job, overrides));
    expect(store.getLease(lease_id)?.status).toBe('ended');
  });

  it('does not keep on its lease a worker whose result came late', () => {
    const { clock, store, node } = setup();
    const job = submit(node);
    const { lease_id } = node.leases.claim(workerA.id, 'c1', offer()).lease!;
    clock.advance(DEFAULT_LEASE_MS);
    upload(store);
    node.leases.result(lease_id, resultEnvelope(workerA, job));
    expect(store.getLease(lease_id)?.status).toBe('ended');
    expect(clock.pending).toBe(0);
  });
});

describe('timers', () => {
  it('leaves no timer for a job cancelled while queued', () => {
    const { clock, node } = setup();
    const job = submit(node);
    expect(clock.pending).toBe(1);
    node.jobs.cancel(seal('cancel', { job_id: job.job_id, queen: queenA.id }, queenA));
    expect(clock.pending).toBe(0);
  });

  it('leaves no timer for a job cancelled while a worker holds it', () => {
    const { clock, node } = setup();
    const job = submit(node);
    node.leases.claim(workerA.id, 'c1', offer()).lease;
    // The lease's deadline and its hold.
    expect(clock.pending).toBe(2);
    node.jobs.cancel(seal('cancel', { job_id: job.job_id, queen: queenA.id }, queenA));
    expect(clock.pending).toBe(0);
  });

  it('leaves no timer for a job that finished and was closed', () => {
    const { clock, store, node } = setup();
    const job = submit(node);
    const { lease_id } = node.leases.claim(workerA.id, 'c1', offer()).lease!;
    upload(store);
    node.leases.result(lease_id, resultEnvelope(workerA, job));
    node.jobs.close(queenA.id, job.job_id);
    expect(clock.pending).toBe(0);
  });
});

describe('recover', () => {
  it('settles at once a queued job whose expiry passed while the node was down', () => {
    const store = new MemoryStore();
    const before = setup(store);
    const job = submit(before.node, { expires_at_ms: T0 + 30_000 });
    const later = new VirtualClock(T0 + 40_000);
    const after = setup(store, later).node;
    after.recover();
    expect(stateOf(after, job)).toBe('expired');
  });

  it('gives a held job a full lease again after a restart, however long the node was down', () => {
    const store = new MemoryStore();
    const before = setup(store);
    const job = submit(before.node);
    const { lease_id } = before.node.leases.claim(workerA.id, 'c1', offer()).lease!;
    const clock = new VirtualClock(T0 + 10 * DEFAULT_LEASE_MS);
    const after = setup(store, clock).node;
    after.recover();
    expect(stateOf(after, job)).toBe('leased');
    clock.advance(DEFAULT_LEASE_MS - 1);
    after.leases.heartbeat(workerA.id, lease_id, { counter: 1, progress: { phase: 'running' } });
    expect(stateOf(after, job)).toBe('running');
  });

  it('still loses a held job whose worker stays silent for a full lease after the restart', () => {
    const store = new MemoryStore();
    const before = setup(store);
    const job = submit(before.node);
    before.node.leases.claim(workerA.id, 'c1', offer()).lease;
    const clock = new VirtualClock(T0 + 10 * DEFAULT_LEASE_MS);
    const after = setup(store, clock).node;
    after.recover();
    clock.advance(DEFAULT_LEASE_MS);
    expect(stateOf(after, job)).toBe('lost');
  });

  it('keeps on its lease, after a long outage, a worker that kept a done job', () => {
    const store = new MemoryStore();
    const before = setup(store);
    const job = submit(before.node);
    const { lease_id } = before.node.leases.claim(workerA.id, 'c1', offer()).lease!;
    upload(store);
    before.node.leases.result(lease_id, resultEnvelope(workerA, job));
    const after = setup(store, new VirtualClock(T0 + 10 * DEFAULT_LEASE_MS)).node;
    after.recover();
    expect(store.getLease(lease_id)?.status).toBe('idle');
    expect(stateOf(after, job)).toBe('done');
  });

  it('keeps counting, after a restart, the lease of a worker that keeps a done job', () => {
    const store = new MemoryStore();
    const before = setup(store);
    const job = submit(before.node);
    const { lease_id } = before.node.leases.claim(workerA.id, 'c1', offer()).lease!;
    upload(store);
    before.node.leases.result(lease_id, resultEnvelope(workerA, job));
    const clock = new VirtualClock(T0 + 1_000);
    setup(store, clock).node.recover();
    expect(clock.pending).toBe(1);
    clock.advance(DEFAULT_LEASE_MS);
    expect(store.getLease(lease_id)?.status).toBe('ended');
  });

  it('arms the deadlines that have not passed yet, so they still fire', () => {
    const store = new MemoryStore();
    const before = setup(store);
    const job = submit(before.node);
    before.node.leases.claim(workerA.id, 'c1', offer()).lease;
    const clock = new VirtualClock(T0 + 1_000);
    const after = setup(store, clock).node;
    after.recover();
    expect(stateOf(after, job)).toBe('leased');
    // The lease's deadline and its hold.
    expect(clock.pending).toBe(2);
    clock.advance(DEFAULT_LEASE_MS);
    expect(stateOf(after, job)).toBe('lost');
  });
});
