import { describe, expect, it } from 'vitest';
import { DEFAULT_LEASE_MS, KEPT_LEASES, MemoryStore, Node, type Offer } from '../../src/node/index.ts';
import { seal, type JobDraft } from '../../src/protocol/index.ts';
import { commandJob, doneResult, newKeyPair, SeededRandom, T0, VirtualClock, sealerFor } from '../../src/testkit/index.ts';

const keys = new SeededRandom(71);
const project = newKeyPair(keys);
const donorA = newKeyPair(keys);
const donorB = newKeyPair(keys);
const sealed = sealerFor(donorA, donorB);

function setup() {
  const clock = new VirtualClock(T0);
  const node = new Node(new MemoryStore(), clock, new SeededRandom(8));
  const submit = (overrides: Partial<JobDraft> = {}) => {
    const draft = commandJob(project, keys, overrides);
    return { job_id: draft.job_id, sha256: node.jobs.submit(sealed('job', draft, project)).sha256 };
  };
  return { clock, node, submit };
}

function offer(overrides: Partial<Offer> = {}): Offer {
  return { kinds: ['command'], adapters: [], sandboxes: ['docker'], images: [], resources: {}, projects: [project.id], free_slots: 1, ...overrides };
}

describe('claim: held jobs that are gone', () => {
  it('names a held job that was cancelled meanwhile as gone', () => {
    const { node, clock, submit } = setup();
    const job = submit({ attempts: 2 });
    node.leases.claim(donorA.id, 'c1', offer());
    clock.advance(DEFAULT_LEASE_MS + 1);
    node.jobs.cancel(seal('cancel', { job_id: job.job_id, project: project.id }, project));
    expect(node.leases.claim(donorA.id, 'c2', offer({ holding: [job.job_id] }))).toEqual({ lease: null, gone: [job.job_id] });
  });

  it('names a held job another donor finished as gone', () => {
    const { node, clock, submit } = setup();
    const job = submit({ attempts: 2 });
    node.leases.claim(donorA.id, 'c1', offer());
    clock.advance((1 + KEPT_LEASES.min) * DEFAULT_LEASE_MS + 1);
    const lease = node.leases.claim(donorB.id, 'b1', offer()).lease!;
    node.leases.result(lease.lease_id, sealed('result', doneResult(donorB, job, { files: [] }), donorB));
    expect(node.leases.claim(donorA.id, 'c2', offer({ holding: [job.job_id] })).gone).toEqual([job.job_id]);
  });

  it('hands a held job that is queued back, and does not name it gone', () => {
    const { node, clock, submit } = setup();
    const job = submit({ attempts: 2 });
    node.leases.claim(donorA.id, 'c1', offer());
    clock.advance(DEFAULT_LEASE_MS + 1);
    const reply = node.leases.claim(donorA.id, 'c2', offer({ holding: [job.job_id], free_slots: 0 }));
    expect(reply.lease?.job).toBeDefined();
    expect(reply.gone).toEqual([]);
  });

  it('does not name a lost job gone, since its late result is still taken', () => {
    const { node, clock, submit } = setup();
    const job = submit();
    node.leases.claim(donorA.id, 'c1', offer());
    clock.advance(DEFAULT_LEASE_MS + 1);
    expect(node.jobs.status(project.id, job.job_id).state).toBe('lost');
    expect(node.leases.claim(donorA.id, 'c2', offer({ holding: [job.job_id] })).gone).toEqual([]);
  });

  it('names gone a job id the node does not know, and a job the donor never had a lease on', () => {
    const { node, submit } = setup();
    const other = submit();
    node.leases.claim(donorB.id, 'b1', offer());
    const unknown = 'f'.repeat(32);
    expect(node.leases.claim(donorA.id, 'c1', offer({ holding: [unknown, other.job_id], free_slots: 0 })).gone).toEqual([
      unknown,
      other.job_id,
    ]);
  });

  it('a repeated claim gets the same lease and the gone of that moment', () => {
    const { node, clock, submit } = setup();
    const held = submit({ attempts: 2 });
    node.leases.claim(donorA.id, 'c1', offer());
    clock.advance((1 + KEPT_LEASES.min) * DEFAULT_LEASE_MS + 1);
    node.leases.claim(donorB.id, 'b1', offer());
    submit();
    const first = node.leases.claim(donorA.id, 'c2', offer({ holding: [held.job_id] }));
    expect(first.gone).toEqual([]);
    expect(first.lease?.job).toBeDefined();
    node.jobs.cancel(seal('cancel', { job_id: held.job_id, project: project.id }, project));
    const again = node.leases.claim(donorA.id, 'c2', offer({ holding: [held.job_id] }));
    expect(again).toEqual({ lease: first.lease, gone: [held.job_id] });
  });
});
