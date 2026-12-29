import { describe, expect, it } from 'vitest';
import { MemoryStore, Node, type Offer } from '../../src/node/index.ts';
import { NectaryError, sha256Hex, utf8 } from '../../src/protocol/index.ts';
import { agentJob, doneResult, newKeyPair, SeededRandom, T0, uploadNotes, VirtualClock, sealerFor } from '../../src/testkit/index.ts';

const random = new SeededRandom(33);
const queenA = newKeyPair(random);
const queenB = newKeyPair(random);
const worker = newKeyPair(random);
const otherWorker = newKeyPair(random);
const sealed = sealerFor(worker, otherWorker);

function setup() {
  const store = new MemoryStore();
  const clock = new VirtualClock(T0);
  const node = new Node(store, clock, new SeededRandom(4));
  for (const queen of [queenA, queenB]) uploadNotes(store, queen.id);
  return { store, clock, node };
}

function offer(queens: string[], overrides: Partial<Offer> = {}): Offer {
  return { kinds: ['agent'], adapters: ['fake'], sandboxes: ['docker'], images: [], resources: {}, queens, free_slots: 1, ...overrides };
}

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    if (error instanceof NectaryError) return error.code;
    throw error;
  }
  return 'returned';
}

describe('Jobs: what the queen reads back', () => {
  it('results returns the signed result envelopes of the job, and nothing of another queen', () => {
    const { node } = setup();
    const draft = agentJob(queenA, random);
    const { sha256 } = node.jobs.submit(sealed('job', draft, queenA));
    const lease = node.leases.claim(worker.id, 'c1', offer([queenA.id])).lease!;
    const bytes = utf8('the summary\n');
    node.jobs.putBlob(queenA.id, sha256Hex(bytes), bytes);
    const envelope = sealed(
      'result',
      doneResult(worker, { job_id: draft.job_id, sha256 }, { files: [{ name: 'summary.md', size: bytes.length, sha256: sha256Hex(bytes) }] }),
      worker,
    );
    node.leases.result(lease.lease_id, envelope);

    expect(node.jobs.results(queenA.id, draft.job_id)).toEqual([envelope]);
    expect(codeOf(() => node.jobs.results(queenB.id, draft.job_id))).toBe('not_found');
  });

  it('workers says of a worker that its agents get the context of a job only when the worker does', () => {
    const { node } = setup();
    node.leases.claim(worker.id, 'c1', offer([queenA.id], { context: true }));
    node.leases.claim(otherWorker.id, 'c1', offer([queenA.id]));
    const said = Object.fromEntries(node.jobs.workers(queenA.id).map((worker) => [worker.worker, worker.context]));
    expect(said).toEqual({ [worker.id]: true, [otherWorker.id]: undefined });
  });

  it('workers says that a job finds its caches again only for a queen the worker says it of', () => {
    const { node } = setup();
    node.leases.claim(worker.id, 'c1', offer([queenA.id, queenB.id], { caches: [queenA.id] }));
    expect([node.jobs.workers(queenA.id)[0]!.caches, node.jobs.workers(queenB.id)[0]!.caches]).toEqual([true, undefined]);
  });

  it('a blob put twice is stored once and read back; bytes that do not match the hash are refused', () => {
    const { node } = setup();
    const bytes = utf8('input\n');
    const hash = sha256Hex(bytes);
    node.jobs.putBlob(queenA.id, hash, bytes);
    node.jobs.putBlob(queenA.id, hash, bytes);
    expect(node.jobs.getBlob(queenA.id, hash)).toEqual(bytes);
    expect(codeOf(() => node.jobs.getBlob(queenB.id, hash))).toBe('not_found');
    expect(codeOf(() => node.jobs.putBlob(queenA.id, hash, utf8('other')))).toBe('hash_mismatch');
  });

  it('workers lists only the workers that accepted the queen, and reads one silent for a lease period as offline', () => {
    const { node, clock } = setup();
    node.leases.claim(worker.id, 'c1', offer([queenA.id], { free_slots: 2 })).lease;
    node.leases.claim(otherWorker.id, 'c2', offer([queenB.id])).lease;
    expect(node.jobs.workers(queenA.id)).toEqual([
      { worker: worker.id, online: true, last_seen_ms: T0, free_slots: 2, kinds: ['agent'], adapters: ['fake'], paused: [], resources: {}, egress: [] },
    ]);
    clock.advance(60_001);
    expect(node.jobs.workers(queenA.id)[0]?.online).toBe(false);
  });
});
