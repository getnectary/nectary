import { describe, expect, it } from 'vitest';
import { explain } from '../../src/bridge/index.ts';
import { DEFAULT_LEASE_MS, KEPT_LEASES, MemoryStore, Node, type Offer } from '../../src/node/index.ts';
import { agentJob, newKeyPair, SeededRandom, T0, uploadNotes, VirtualClock, sealerFor } from '../../src/testkit/index.ts';

const keys = new SeededRandom(77);
const queen = newKeyPair(keys);
const workerA = newKeyPair(keys);
const workerB = newKeyPair(keys);
const sealed = sealerFor(workerA, workerB);
const MIN = KEPT_LEASES.min * DEFAULT_LEASE_MS;
const MAX = KEPT_LEASES.max * DEFAULT_LEASE_MS;

function offer(overrides: Partial<Offer> = {}): Offer {
  return { kinds: ['agent'], adapters: ['fake'], sandboxes: ['docker'], images: [], resources: {}, queens: [queen.id], free_slots: 1, ...overrides };
}

/** A job worker A worked on for `workedMs` before it went silent, back in the queue as of now. */
function silent(workedMs = 0) {
  const store = new MemoryStore();
  uploadNotes(store, queen.id);
  const clock = new VirtualClock(T0);
  const node = new Node(store, clock, new SeededRandom(5));
  const submit = () => {
    const draft = agentJob(queen, keys, { attempts: 3, expires_at_ms: T0 + 86_400_000 });
    node.jobs.submit(sealed('job', draft, queen));
    return draft.job_id;
  };
  const jobId = submit();
  const { lease_id } = node.leases.claim(workerA.id, 'a1', offer()).lease!;
  for (let counter = 1; counter * 30_000 <= workedMs; counter += 1) {
    clock.advance(30_000);
    node.leases.heartbeat(workerA.id, lease_id, { counter, progress: { phase: 'running' } });
  }
  clock.advance(DEFAULT_LEASE_MS);
  expect(node.jobs.status(queen.id, jobId).state).toBe('queued');
  const claim = (worker: typeof workerA, id: string, overrides: Partial<Offer> = {}) => node.leases.claim(worker.id, id, offer(overrides)).lease;
  return { store, clock, node, jobId, submit, claim };
}

describe('a job whose worker went silent is kept for it for a while', () => {
  it('no other worker gets it before the wait is over, and then any does', () => {
    const { clock, claim } = silent();
    expect(claim(workerB, 'b1')).toBeNull();
    clock.advance(MIN - 1);
    expect(claim(workerB, 'b2')).toBeNull();
    clock.advance(1);
    expect(claim(workerB, 'b3')).not.toBeNull();
  });

  it('the worker that had it gets it back at once, with no free slot when it still holds the work', () => {
    const { jobId, claim } = silent();
    expect(claim(workerA, 'a2', { free_slots: 0, holding: [jobId] })).not.toBeNull();
  });

  it('the longer the work had been going, the longer the wait, up to a limit', () => {
    const half = silent(MAX / 2);
    half.clock.advance(MAX / 2);
    expect(half.claim(workerB, 'b1')).toBeNull();
    half.clock.advance(DEFAULT_LEASE_MS);
    expect(half.claim(workerB, 'b2')).not.toBeNull();

    const long = silent(4 * MAX);
    long.clock.advance(MAX - 1);
    expect(long.claim(workerB, 'b1')).toBeNull();
    long.clock.advance(1);
    expect(long.claim(workerB, 'b2')).not.toBeNull();
  });

  it('it does not hold up the other jobs of the queue', () => {
    const { submit, claim } = silent();
    submit();
    expect(claim(workerB, 'b1')).not.toBeNull();
    expect(claim(workerB, 'b2')).toBeNull();
  });

  it('a node that restarts keeps it for the same worker until the same moment', () => {
    const { store, clock, claim } = silent();
    clock.advance(MIN - 1);
    const next = new Node(store, clock, new SeededRandom(6));
    next.recover();
    expect(next.leases.claim(workerB.id, 'b1', offer()).lease).toBeNull();
    clock.advance(1);
    expect(next.leases.claim(workerB.id, 'b2', offer()).lease).not.toBeNull();
    expect(claim).toBeDefined();
  });

  it('nobody waits for a worker the node no longer admits, or one that is back and cannot take it', () => {
    const removed = silent();
    removed.node.admit({ queens: [queen.id], workers: [workerB.id] });
    expect(removed.claim(workerB, 'b1')).not.toBeNull();

    const paused = silent();
    expect(paused.claim(workerA, 'a2', { adapters: [] })).toBeNull();
    expect(paused.claim(workerB, 'b1')).not.toBeNull();
  });

  it('status says for whom, and until when, and the bridge says it in words', () => {
    const { node, clock, jobId, claim } = silent();
    claim(workerB, 'b1');
    clock.advance(20_000);
    const status = node.jobs.status(queen.id, jobId);
    expect(status.waiting!.kept_for).toEqual({ worker: workerA.id, until_ms: T0 + DEFAULT_LEASE_MS + MIN });
    const told = explain(status, null, null);
    expect(told.reason).toBe('kept_for_worker');
    expect(told.summary).toMatch(/^Queued for 20s\. worker [0-9a-f]+ had it and went silent, and may still hold the work: the job is kept for it for another 1m 40s, then any worker may take it\. The others: worker [0-9a-f]+ is ready to take it then\.$/);
    clock.advance(MIN);
    expect(node.jobs.status(queen.id, jobId).waiting).not.toHaveProperty('kept_for');
  });
});
