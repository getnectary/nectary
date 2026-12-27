import { describe, expect, it } from 'vitest';
import { explain } from '../../src/bridge/index.ts';
import { DEFAULT_LEASE_MS, KEPT_LEASES, MemoryStore, Node, type Offer } from '../../src/node/index.ts';
import { agentJob, newKeyPair, SeededRandom, T0, uploadNotes, VirtualClock, sealerFor } from '../../src/testkit/index.ts';

const keys = new SeededRandom(77);
const project = newKeyPair(keys);
const donorA = newKeyPair(keys);
const donorB = newKeyPair(keys);
const sealed = sealerFor(donorA, donorB);
const MIN = KEPT_LEASES.min * DEFAULT_LEASE_MS;
const MAX = KEPT_LEASES.max * DEFAULT_LEASE_MS;

function offer(overrides: Partial<Offer> = {}): Offer {
  return { kinds: ['agent'], adapters: ['fake'], sandboxes: ['docker'], images: [], resources: {}, projects: [project.id], free_slots: 1, ...overrides };
}

/** A job donor A worked on for `workedMs` before it went silent, back in the queue as of now. */
function silent(workedMs = 0) {
  const store = new MemoryStore();
  uploadNotes(store, project.id);
  const clock = new VirtualClock(T0);
  const node = new Node(store, clock, new SeededRandom(5));
  const submit = () => {
    const draft = agentJob(project, keys, { attempts: 3, expires_at_ms: T0 + 86_400_000 });
    node.jobs.submit(sealed('job', draft, project));
    return draft.job_id;
  };
  const jobId = submit();
  const { lease_id } = node.leases.claim(donorA.id, 'a1', offer()).lease!;
  for (let counter = 1; counter * 30_000 <= workedMs; counter += 1) {
    clock.advance(30_000);
    node.leases.heartbeat(donorA.id, lease_id, { counter, progress: { phase: 'running' } });
  }
  clock.advance(DEFAULT_LEASE_MS);
  expect(node.jobs.status(project.id, jobId).state).toBe('queued');
  const claim = (donor: typeof donorA, id: string, overrides: Partial<Offer> = {}) => node.leases.claim(donor.id, id, offer(overrides)).lease;
  return { store, clock, node, jobId, submit, claim };
}

describe('a job whose donor went silent is kept for it for a while', () => {
  it('no other donor gets it before the wait is over, and then any does', () => {
    const { clock, claim } = silent();
    expect(claim(donorB, 'b1')).toBeNull();
    clock.advance(MIN - 1);
    expect(claim(donorB, 'b2')).toBeNull();
    clock.advance(1);
    expect(claim(donorB, 'b3')).not.toBeNull();
  });

  it('the donor that had it gets it back at once, with no free slot when it still holds the work', () => {
    const { jobId, claim } = silent();
    expect(claim(donorA, 'a2', { free_slots: 0, holding: [jobId] })).not.toBeNull();
  });

  it('the longer the work had been going, the longer the wait, up to a limit', () => {
    const half = silent(MAX / 2);
    half.clock.advance(MAX / 2);
    expect(half.claim(donorB, 'b1')).toBeNull();
    half.clock.advance(DEFAULT_LEASE_MS);
    expect(half.claim(donorB, 'b2')).not.toBeNull();

    const long = silent(4 * MAX);
    long.clock.advance(MAX - 1);
    expect(long.claim(donorB, 'b1')).toBeNull();
    long.clock.advance(1);
    expect(long.claim(donorB, 'b2')).not.toBeNull();
  });

  it('it does not hold up the other jobs of the queue', () => {
    const { submit, claim } = silent();
    submit();
    expect(claim(donorB, 'b1')).not.toBeNull();
    expect(claim(donorB, 'b2')).toBeNull();
  });

  it('a node that restarts keeps it for the same donor until the same moment', () => {
    const { store, clock, claim } = silent();
    clock.advance(MIN - 1);
    const next = new Node(store, clock, new SeededRandom(6));
    next.recover();
    expect(next.leases.claim(donorB.id, 'b1', offer()).lease).toBeNull();
    clock.advance(1);
    expect(next.leases.claim(donorB.id, 'b2', offer()).lease).not.toBeNull();
    expect(claim).toBeDefined();
  });

  it('nobody waits for a donor the node no longer admits, or one that is back and cannot take it', () => {
    const removed = silent();
    removed.node.admit({ projects: [project.id], donors: [donorB.id] });
    expect(removed.claim(donorB, 'b1')).not.toBeNull();

    const paused = silent();
    expect(paused.claim(donorA, 'a2', { adapters: [] })).toBeNull();
    expect(paused.claim(donorB, 'b1')).not.toBeNull();
  });

  it('status says for whom, and until when, and the bridge says it in words', () => {
    const { node, clock, jobId, claim } = silent();
    claim(donorB, 'b1');
    clock.advance(20_000);
    const status = node.jobs.status(project.id, jobId);
    expect(status.waiting!.kept_for).toEqual({ donor: donorA.id, until_ms: T0 + DEFAULT_LEASE_MS + MIN });
    const told = explain(status, null, null);
    expect(told.reason).toBe('kept_for_donor');
    expect(told.summary).toMatch(/^Queued for 20s\. worker [0-9a-f]+ had it and went silent, and may still hold the work: the job is kept for it for another 1m 40s, then any worker may take it\. The others: worker [0-9a-f]+ is ready to take it then\.$/);
    clock.advance(MIN);
    expect(node.jobs.status(project.id, jobId).waiting).not.toHaveProperty('kept_for');
  });
});
