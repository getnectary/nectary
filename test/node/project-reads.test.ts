import { describe, expect, it } from 'vitest';
import { MemoryStore, Node, type Offer } from '../../src/node/index.ts';
import { NectaryError, sha256Hex, utf8 } from '../../src/protocol/index.ts';
import { agentJob, doneResult, newKeyPair, SeededRandom, T0, uploadNotes, VirtualClock, sealerFor } from '../../src/testkit/index.ts';

const random = new SeededRandom(33);
const projectA = newKeyPair(random);
const projectB = newKeyPair(random);
const donor = newKeyPair(random);
const otherDonor = newKeyPair(random);
const sealed = sealerFor(donor, otherDonor);

function setup() {
  const store = new MemoryStore();
  const clock = new VirtualClock(T0);
  const node = new Node(store, clock, new SeededRandom(4));
  for (const project of [projectA, projectB]) uploadNotes(store, project.id);
  return { store, clock, node };
}

function offer(projects: string[], overrides: Partial<Offer> = {}): Offer {
  return { kinds: ['agent'], adapters: ['fake'], sandboxes: ['docker'], images: [], resources: {}, projects, free_slots: 1, ...overrides };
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

describe('Jobs: what the project reads back', () => {
  it('results returns the signed result envelopes of the job, and nothing of another project', () => {
    const { node } = setup();
    const draft = agentJob(projectA, random);
    const { sha256 } = node.jobs.submit(sealed('job', draft, projectA));
    const lease = node.leases.claim(donor.id, 'c1', offer([projectA.id])).lease!;
    const bytes = utf8('the summary\n');
    node.jobs.putBlob(projectA.id, sha256Hex(bytes), bytes);
    const envelope = sealed(
      'result',
      doneResult(donor, { job_id: draft.job_id, sha256 }, { files: [{ name: 'summary.md', size: bytes.length, sha256: sha256Hex(bytes) }] }),
      donor,
    );
    node.leases.result(lease.lease_id, envelope);

    expect(node.jobs.results(projectA.id, draft.job_id)).toEqual([envelope]);
    expect(codeOf(() => node.jobs.results(projectB.id, draft.job_id))).toBe('not_found');
  });

  it('workers says of a donor that its agents get the context of a job only when the donor does', () => {
    const { node } = setup();
    node.leases.claim(donor.id, 'c1', offer([projectA.id], { context: true }));
    node.leases.claim(otherDonor.id, 'c1', offer([projectA.id]));
    const said = Object.fromEntries(node.jobs.workers(projectA.id).map((worker) => [worker.donor, worker.context]));
    expect(said).toEqual({ [donor.id]: true, [otherDonor.id]: undefined });
  });

  it('workers says that a job finds its caches again only for a project the donor says it of', () => {
    const { node } = setup();
    node.leases.claim(donor.id, 'c1', offer([projectA.id, projectB.id], { caches: [projectA.id] }));
    expect([node.jobs.workers(projectA.id)[0]!.caches, node.jobs.workers(projectB.id)[0]!.caches]).toEqual([true, undefined]);
  });

  it('a blob put twice is stored once and read back; bytes that do not match the hash are refused', () => {
    const { node } = setup();
    const bytes = utf8('input\n');
    const hash = sha256Hex(bytes);
    node.jobs.putBlob(projectA.id, hash, bytes);
    node.jobs.putBlob(projectA.id, hash, bytes);
    expect(node.jobs.getBlob(projectA.id, hash)).toEqual(bytes);
    expect(codeOf(() => node.jobs.getBlob(projectB.id, hash))).toBe('not_found');
    expect(codeOf(() => node.jobs.putBlob(projectA.id, hash, utf8('other')))).toBe('hash_mismatch');
  });

  it('workers lists only the donors that accepted the project, and reads one silent for a lease period as offline', () => {
    const { node, clock } = setup();
    node.leases.claim(donor.id, 'c1', offer([projectA.id], { free_slots: 2 })).lease;
    node.leases.claim(otherDonor.id, 'c2', offer([projectB.id])).lease;
    expect(node.jobs.workers(projectA.id)).toEqual([
      { donor: donor.id, online: true, last_seen_ms: T0, free_slots: 2, kinds: ['agent'], adapters: ['fake'], paused: [], resources: {}, egress: [] },
    ]);
    clock.advance(60_001);
    expect(node.jobs.workers(projectA.id)[0]?.online).toBe(false);
  });
});
