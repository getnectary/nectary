import { describe, expect, it } from 'vitest';
import { DEFAULT_IDLE_CLOSE_MS, DEFAULT_RETENTION_MS, MemoryStore, Node, SqliteStore, type Offer, type Store } from '../../src/node/index.ts';
import { NectaryError, seal } from '../../src/protocol/index.ts';
import { agentJob, commandJob, doneResult, newKeyPair, SeededRandom, T0, uploadNotes, VirtualClock, sealerFor } from '../../src/testkit/index.ts';

const keys = new SeededRandom(733);
const project = newKeyPair(keys);
const donor = newKeyPair(keys);
const sealed = sealerFor(donor);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const OFFER: Offer = { kinds: ['agent', 'command'], adapters: ['fake'], sandboxes: ['docker'], images: [], resources: {}, projects: [project.id], free_slots: 1 };

function world(store: Store) {
  const clock = new VirtualClock(T0);
  const node = new Node(store, clock, new SeededRandom(3));
  const submit = () => {
    const draft = commandJob(project, keys, { expires_at_ms: T0 + 30 * 24 * HOUR });
    node.jobs.submit(sealed('job', draft, project));
    return draft.job_id;
  };
  const closeNow = (jobId: string) => {
    node.jobs.cancel(seal('cancel', { job_id: jobId, project: project.id, reason: '' }, project));
    node.jobs.close(project.id, jobId);
  };
  const exists = (jobId: string) => {
    try {
      node.jobs.status(project.id, jobId);
      return true;
    } catch (error) {
      if (error instanceof NectaryError && error.code === 'not_found') return false;
      throw error;
    }
  };
  return { clock, node, store, submit, closeNow, exists };
}

describe.each([
  ['MemoryStore', () => new MemoryStore()],
  ['SqliteStore', () => new SqliteStore(':memory:')],
] as const)('node pruning on %s', (_name, make) => {
  it('deletes a job a week after it was closed, and keeps open jobs and recently closed ones', () => {
    const w = world(make());
    const old = w.submit();
    w.closeNow(old);
    w.clock.advance(DEFAULT_RETENTION_MS - HOUR);
    const recent = w.submit();
    w.closeNow(recent);
    const open = w.submit();
    expect(w.node.prune()).toBe(0);

    w.clock.advance(HOUR);
    expect(w.node.prune()).toBe(1);
    expect(w.exists(old)).toBe(false);
    expect([w.exists(recent), w.exists(open)]).toEqual([true, true]);
    expect(w.node.prune()).toBe(0);
  });

  it('the event feed goes on from the same cursor after a pass', () => {
    const w = world(make());
    const old = w.submit();
    w.closeNow(old);
    const last = w.store.listEvents(project.id, 0).at(-1)!.cursor;
    w.clock.advance(DEFAULT_RETENTION_MS);
    w.node.prune();
    w.submit();
    expect(w.store.listEvents(project.id, 0).map((event) => event.cursor)).toEqual([last, last + 1]);
  });

  it('runs a pass every hour once started, and stops when told', () => {
    const w = world(make());
    const stop = w.node.startPruning();
    const job = w.submit();
    w.closeNow(job);
    w.clock.advance(DEFAULT_RETENTION_MS + HOUR);
    expect(w.exists(job)).toBe(false);
    stop();
    const later = w.submit();
    w.closeNow(later);
    w.clock.advance(DEFAULT_RETENTION_MS + HOUR);
    expect(w.exists(later)).toBe(true);
  });
});

describe.each([
  ['MemoryStore', () => new MemoryStore()],
  ['SqliteStore', () => new SqliteStore(':memory:')],
] as const)('node closing finished jobs nobody closed, on %s', (_name, make) => {
  /** An agent job taken by the donor and answered done, its lease kept idle for a follow-up. */
  function doneJob(w: ReturnType<typeof world>) {
    const draft = agentJob(project, keys, { expires_at_ms: T0 + 90 * DAY });
    const { sha256 } = w.node.jobs.submit(sealed('job', draft, project));
    const { lease_id } = w.node.leases.claim(donor.id, `claim-${draft.job_id}`, OFFER).lease!;
    const answer = w.node.leases.result(lease_id, sealed('result', doneResult(donor, { job_id: draft.job_id, sha256 }, { files: [] }), donor));
    return { job_id: draft.job_id, sha256, lease_id, last: answer.sha256 };
  }

  it('closes a done job left untouched for 30 days, drops its results, and prunes it a week later', () => {
    const w = world(make());
    uploadNotes(w.store, project.id);
    const job = doneJob(w);
    w.clock.advance(DEFAULT_IDLE_CLOSE_MS - HOUR);
    expect(w.node.closeIdle()).toEqual([]);
    w.clock.advance(HOUR);
    expect(w.node.closeIdle()).toEqual([job.job_id]);
    expect(w.node.jobs.status(project.id, job.job_id).state).toBe('closed');
    expect(w.store.listResults(project.id, job.job_id)).toEqual([]);
    expect(w.node.closeIdle()).toEqual([]);
    w.clock.advance(DEFAULT_RETENTION_MS);
    w.node.prune();
    expect(w.exists(job.job_id)).toBe(false);
  });

  it('a follow-up in between starts the 30 days again', () => {
    const w = world(make());
    uploadNotes(w.store, project.id);
    const job = doneJob(w);
    // While the donor still keeps the workspace, within its lease period.
    w.clock.advance(10_000);
    w.node.leases.heartbeat(donor.id, job.lease_id, { counter: 1, progress: { phase: 'idle' } });
    const followup = { job_id: job.job_id, project: project.id, seq: 1, prev_result: job.last, instructions: 'shorter', expires_at_ms: T0 + 60 * DAY };
    w.node.jobs.followup(sealed('followup', followup, project));
    w.node.leases.result(job.lease_id, sealed('result', doneResult(donor, job, { seq: 1, files: [] }), donor));
    w.clock.advance(DEFAULT_IDLE_CLOSE_MS - 30_000);
    expect(w.node.closeIdle()).toEqual([]);
    w.clock.advance(60_000);
    expect(w.node.closeIdle()).toEqual([job.job_id]);
  });

  it('leaves a queued job alone however long it waits', () => {
    const w = world(make());
    const draft = commandJob(project, keys, { expires_at_ms: T0 + 90 * DAY });
    w.node.jobs.submit(sealed('job', draft, project));
    const queued = draft.job_id;
    w.clock.advance(DEFAULT_IDLE_CLOSE_MS + DAY);
    w.node.prune();
    expect(w.node.jobs.status(project.id, queued).state).toBe('queued');
  });
});
