// A store that cannot write for a while, as on a full disk: the node says so, goes on, and applies
// what was due once it can write again.

import { describe, expect, it } from 'vitest';
import { DEFAULT_LEASE_MS, DEFAULT_PRUNE_EVERY_MS, DEFAULT_RETENTION_MS, MemoryStore, Node, type JobRecord, type LeaseRecord } from '../../src/node/index.ts';
import { seal } from '../../src/protocol/index.ts';
import { commandJob, newKeyPair, SeededRandom, T0, VirtualClock, sealerFor } from '../../src/testkit/index.ts';

const keys = new SeededRandom(4949);
const project = newKeyPair(keys);
const donor = newKeyPair(keys);
const sealed = sealerFor(donor);

class FullDisk extends MemoryStore {
  full = false;
  /** Fails only for this job, when set. */
  only: string | null = null;

  private write(jobId: string): void {
    if (this.full && (this.only === null || this.only === jobId)) throw new Error('database or disk is full');
  }

  override putJob(job: JobRecord): void {
    this.write(job.job_id);
    super.putJob(job);
  }

  override putLease(lease: LeaseRecord): void {
    this.write(lease.job_id);
    super.putLease(lease);
  }

  override deleteJob(owner: string, jobId: string): void {
    this.write(jobId);
    super.deleteJob(owner, jobId);
  }
}

function setup() {
  const store = new FullDisk();
  const clock = new VirtualClock(T0);
  const problems: string[] = [];
  const start = () => new Node(store, clock, new SeededRandom(3), { onProblem: (text) => problems.push(text) });
  const node = start();
  const submit = (overrides = {}) => {
    const draft = commandJob(project, keys, overrides);
    node.jobs.submit(sealed('job', draft, project));
    return draft.job_id;
  };
  const claim = () =>
    node.leases.claim(donor.id, `c${clock.nowMs()}-${problems.length}-${store.listJobs(project.id).filter((job) => job.state === 'leased').length}`, {
      kinds: ['command'],
      adapters: [],
      sandboxes: ['docker', 'host'],
      images: [],
      resources: {},
      projects: [project.id],
      free_slots: 1,
    }).lease!;
  const stateOf = (jobId: string) => node.jobs.status(project.id, jobId).state;
  return { store, clock, node, start, submit, claim, stateOf, problems };
}

describe('node: a store that fails to write', () => {
  it('a lease deadline that falls meanwhile is said, and applied once it writes again', () => {
    const w = setup();
    const job = w.submit({ attempts: 1 });
    w.claim();
    w.store.full = true;
    w.clock.advance(DEFAULT_LEASE_MS + 60_000);
    expect(w.stateOf(job)).toBe('leased');
    expect(w.problems).toEqual([expect.stringContaining('disk is full')]);
    w.store.full = false;
    w.clock.advance(60_000);
    expect(w.stateOf(job)).toBe('lost');
  });

  it('a heartbeat that arrives before the retry keeps the lease alive', () => {
    const w = setup();
    const job = w.submit({ attempts: 1 });
    const lease = w.claim();
    w.store.full = true;
    w.clock.advance(DEFAULT_LEASE_MS + 1_000);
    w.store.full = false;
    w.node.leases.heartbeat(donor.id, lease.lease_id, { counter: 1, progress: { phase: 'running' } });
    w.clock.advance(DEFAULT_LEASE_MS - 1_000);
    expect(w.stateOf(job)).toBe('running');
  });

  it('a hold and a queue expiry that fall meanwhile are applied after too', () => {
    const w = setup();
    const held = w.submit({ attempts: 1, needs: { max_wall_s: 60 } });
    const lease = w.claim();
    const queued = w.submit();
    let counter = 0;
    for (let at = 0; at < 100_000; at += 20_000) {
      w.node.leases.heartbeat(donor.id, lease.lease_id, { counter: (counter += 1), progress: { phase: 'running' } });
      w.clock.advance(20_000);
    }
    w.store.full = true;
    w.clock.advance(30_000);
    expect(w.stateOf(held)).toBe('running');
    w.clock.advance(3_600_000);
    expect(w.stateOf(queued)).toBe('queued');
    w.store.full = false;
    w.clock.advance(60_000);
    expect(w.stateOf(held)).toBe('lost');
    expect(w.stateOf(queued)).toBe('expired');
  });

  it('a node started while it cannot write leaves no job without a timer', () => {
    const w = setup();
    const first = w.submit({ attempts: 1 });
    w.claim();
    w.clock.advance(1);
    const second = w.submit({ attempts: 1 });
    w.claim();
    // Only the clock of the new node: the old one is gone with its timers.
    const clock = new VirtualClock(w.clock.nowMs());
    const problems: string[] = [];
    const again = new Node(w.store, clock, new SeededRandom(4), { onProblem: (text) => problems.push(text) });
    w.store.full = true;
    w.store.only = first;
    again.recover();
    expect(problems).toHaveLength(1);
    w.store.full = false;
    clock.advance(DEFAULT_LEASE_MS + 1_000);
    expect(again.jobs.status(project.id, first).state).toBe('lost');
    expect(again.jobs.status(project.id, second).state).toBe('lost');
  });

  it('a prune that fails on one job goes on with the rest, and with the next pass', () => {
    const w = setup();
    const [first, second] = [w.submit(), w.submit()];
    for (const job of [first, second]) {
      w.node.jobs.cancel(seal('cancel', { project: project.id, job_id: job }, project));
      w.node.jobs.close(project.id, job);
    }
    w.clock.advance(DEFAULT_RETENTION_MS + 1);
    w.store.full = true;
    w.store.only = first;
    const stop = w.node.startPruning();
    expect(w.store.getJob(project.id, first)).not.toBeNull();
    expect(w.store.getJob(project.id, second)).toBeNull();
    w.store.full = false;
    w.clock.advance(DEFAULT_PRUNE_EVERY_MS);
    expect(w.store.getJob(project.id, first)).toBeNull();
    stop();
  });
});
