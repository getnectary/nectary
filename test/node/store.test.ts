import { describe, expect, it } from 'vitest';
import { MemoryStore, SqliteStore, type JobRecord, type Store, type LeaseRecord, type NewEvent, type ResultRecord } from '../../src/node/index.ts';
import { NectaryError, sha256Hex, utf8 } from '../../src/protocol/index.ts';
import { agentJob, doneResult, newKeyPair, SeededRandom, T0, sealerFor } from '../../src/testkit/index.ts';

const random = new SeededRandom(1);
const queenA = newKeyPair(random);
const queenB = newKeyPair(random);
const worker = newKeyPair(random);
const sealed = sealerFor(worker);

function jobRecord(queen = queenA): JobRecord {
  const draft = agentJob(queen, random);
  const envelope = sealed('job', draft, queen);
  return {
    queen: queen.id,
    job_id: draft.job_id,
    envelope,
    sha256: 'c'.repeat(64),
    state: 'queued',
    submitted_at_ms: T0,
    attempts_used: 0,
    timeline: [],
  };
}

function leaseRecord(job: JobRecord, overrides: Partial<LeaseRecord> = {}): LeaseRecord {
  return {
    queen: job.queen,
    lease_id: 'lease-1',
    job_id: job.job_id,
    worker: worker.id,
    claim_id: 'claim-1',
    attempt: 1,
    deadline_ms: T0 + 60_000,
    counter: 0,
    progress: null,
    beat_at_ms: null,
    output_at_ms: null,
    stalled: false,
    hold_until_ms: null,
    status: 'active',
    pending: [],
    ...overrides,
  };
}

function resultRecord(job: JobRecord, overrides: Partial<ResultRecord> = {}): ResultRecord {
  const envelope = sealed('result', doneResult(worker, { job_id: job.job_id, sha256: job.sha256 }), worker);
  return {
    queen: job.queen,
    job_id: job.job_id,
    lease_id: 'lease-1',
    seq: 0,
    envelope,
    sha256: 'd'.repeat(64),
    worker: worker.id,
    status: 'done',
    late: false,
    ...overrides,
  };
}

function stateEvent(jobId: string): NewEvent {
  return { at_ms: T0, job_id: jobId, kind: 'state', event: 'claim', from: 'queued', to: 'leased' };
}

const STORES: Array<[string, () => Store]> = [
  ['MemoryStore', () => new MemoryStore()],
  ['SqliteStore', () => new SqliteStore(':memory:')],
];

describe.each(STORES)('%s', (_name, make) => {
  describe('deleting a job', () => {
    it('forgets the job, its leases, results, follow-ups and events, and leaves other jobs alone', () => {
      const store = make();
      const gone = jobRecord();
      const kept = jobRecord();
      store.putJob(gone);
      store.putJob(kept);
      store.putLease(leaseRecord(gone));
      store.putLease(leaseRecord(kept, { lease_id: 'lease-2', claim_id: 'claim-2' }));
      store.putResult(resultRecord(gone));
      store.putFollowup({ queen: queenA.id, job_id: gone.job_id, seq: 1, envelope: gone.envelope, sha256: 'e'.repeat(64) });
      store.appendEvent(queenA.id, stateEvent(gone.job_id));
      store.appendEvent(queenA.id, stateEvent(kept.job_id));

      store.deleteJob(queenA.id, gone.job_id);
      expect(store.getJob(queenA.id, gone.job_id)).toBeNull();
      expect(store.listLeases(queenA.id, gone.job_id)).toEqual([]);
      expect(store.getLease('lease-1')).toBeNull();
      expect(store.listResults(queenA.id, gone.job_id)).toEqual([]);
      expect(store.listFollowups(queenA.id, gone.job_id)).toEqual([]);
      expect(store.listEvents(queenA.id, 0).map((event) => event.job_id)).toEqual([kept.job_id]);
      expect(store.listJobs(queenA.id)).toEqual([kept]);
      expect(store.getLease('lease-2')).not.toBeNull();
    });

    it('keeps the cursor numbers going: the queen\'s latest event stays, and the next takes the next number', () => {
      const store = make();
      const job = jobRecord();
      store.putJob(job);
      for (let i = 0; i < 3; i += 1) store.appendEvent(queenA.id, stateEvent(job.job_id));
      store.deleteJob(queenA.id, job.job_id);
      expect(store.listEvents(queenA.id, 0).map((event) => event.cursor)).toEqual([3]);
      expect(store.appendEvent(queenA.id, stateEvent('next')).cursor).toBe(4);
    });

    it('a queen with no job left is no longer listed, and a second delete changes nothing', () => {
      const store = make();
      const job = jobRecord(queenB);
      store.putJob(job);
      store.deleteJob(queenB.id, job.job_id);
      store.deleteJob(queenB.id, job.job_id);
      expect(store.listQueens()).toEqual([]);
    });
  });

  describe('jobs', () => {
    it('returns a stored job as it was put', () => {
      const store = make();
      const job = jobRecord();
      store.putJob(job);
      expect(store.getJob(queenA.id, job.job_id)).toEqual(job);
      expect(store.listJobs(queenA.id)).toEqual([job]);
    });

    it('replaces a job put again with the same queen and job_id', () => {
      const store = make();
      const job = jobRecord();
      store.putJob(job);
      store.putJob({ ...job, state: 'leased', attempts_used: 1 });
      expect(store.getJob(queenA.id, job.job_id)?.state).toBe('leased');
      expect(store.listJobs(queenA.id)).toHaveLength(1);
    });

    it('never lets a queen read another queen\'s job', () => {
      const store = make();
      const job = jobRecord(queenA);
      store.putJob(job);
      expect(store.getJob(queenB.id, job.job_id)).toBeNull();
      expect(store.listJobs(queenB.id)).toEqual([]);
    });

    it('lists each queen once, in the order its first job arrived', () => {
      const store = make();
      store.putJob(jobRecord(queenB));
      store.putJob(jobRecord(queenA));
      store.putJob(jobRecord(queenB));
      expect(store.listQueens()).toEqual([queenB.id, queenA.id]);
    });

    it('is not changed by a caller mutating a job it put or got back', () => {
      const store = make();
      const job = jobRecord();
      store.putJob(job);
      job.state = 'closed';
      const read = store.getJob(queenA.id, job.job_id)!;
      read.timeline.push({ at_ms: T0, event: 'claim', from: 'queued', to: 'leased' });
      expect(store.getJob(queenA.id, job.job_id)).toMatchObject({ state: 'queued', timeline: [] });
    });

    it('returns null for a job that was never stored', () => {
      expect(make().getJob(queenA.id, 'f'.repeat(32))).toBeNull();
    });
  });

  describe('leases', () => {
    it('finds a lease by its id, by the worker\'s claim id, and by its job', () => {
      const store = make();
      const job = jobRecord();
      const lease = leaseRecord(job);
      store.putLease(lease);
      expect(store.getLease('lease-1')).toEqual(lease);
      expect(store.findLeaseByClaim(worker.id, 'claim-1')).toEqual(lease);
      expect(store.listLeases(queenA.id, job.job_id)).toEqual([lease]);
    });

    it('does not find a claim id made by another worker', () => {
      const store = make();
      store.putLease(leaseRecord(jobRecord()));
      expect(store.findLeaseByClaim(queenB.id, 'claim-1')).toBeNull();
    });

    it('keeps the first answer to a claim, per worker, until it is pruned', () => {
      const store = make();
      const empty = { worker: worker.id, claim_id: 'claim-1', lease_id: null, at_ms: 1_000 };
      expect(store.putClaim(empty)).toEqual(empty);
      expect(store.putClaim({ ...empty, lease_id: 'lease-1', at_ms: 2_000 })).toEqual(empty);
      expect(store.getClaim(worker.id, 'claim-1')).toEqual(empty);
      expect(store.getClaim(queenB.id, 'claim-1')).toBeNull();
      store.pruneClaims(1_000);
      expect(store.getClaim(worker.id, 'claim-1')).toEqual(empty);
      store.pruneClaims(1_001);
      expect(store.getClaim(worker.id, 'claim-1')).toBeNull();
    });

    it('undoes a claim put inside a transaction that failed', () => {
      const store = make();
      expect(() =>
        store.transaction(() => {
          store.putClaim({ worker: worker.id, claim_id: 'claim-1', lease_id: null, at_ms: 0 });
          throw new Error('boom');
        }),
      ).toThrow('boom');
      expect(store.getClaim(worker.id, 'claim-1')).toBeNull();
    });

    it('never lists a lease to another queen', () => {
      const store = make();
      const job = jobRecord(queenA);
      store.putLease(leaseRecord(job));
      expect(store.listLeases(queenB.id, job.job_id)).toEqual([]);
    });

    it('replaces a lease put again with the same lease_id', () => {
      const store = make();
      const lease = leaseRecord(jobRecord());
      store.putLease(lease);
      store.putLease({ ...lease, counter: 3, status: 'ended' });
      expect(store.getLease('lease-1')).toMatchObject({ counter: 3, status: 'ended' });
    });
  });

  describe('results', () => {
    it('lists the results stored for a job', () => {
      const store = make();
      const job = jobRecord();
      const first = resultRecord(job);
      const second = resultRecord(job, { seq: 1, sha256: 'e'.repeat(64) });
      expect(store.putResult(first)).toEqual(first);
      store.putResult(second);
      expect(store.listResults(queenA.id, job.job_id)).toEqual([first, second]);
    });

    it('keeps the first result when a second one comes with the same lease and seq, and returns it', () => {
      const store = make();
      const job = jobRecord();
      const first = resultRecord(job);
      store.putResult(first);
      expect(store.putResult({ ...first, sha256: 'e'.repeat(64) })).toEqual(first);
      expect(store.listResults(queenA.id, job.job_id)).toEqual([first]);
    });

    it('never lists a result to another queen', () => {
      const store = make();
      const job = jobRecord(queenA);
      store.putResult(resultRecord(job));
      expect(store.listResults(queenB.id, job.job_id)).toEqual([]);
    });
  });

  it('lists the jobs of the states asked for, oldest first', () => {
    const store = make();
    const jobs = (['queued', 'closed', 'running', 'queued'] as const).map((state) => ({ ...jobRecord(), state }));
    for (const job of jobs) store.putJob(job);
    expect(store.listJobs(queenA.id, ['queued', 'running']).map((job) => job.job_id)).toEqual([0, 2, 3].map((index) => jobs[index]!.job_id));
    store.putJob({ ...jobs[0]!, state: 'closed' });
    expect(store.listJobs(queenA.id, ['queued'])).toEqual([jobs[3]]);
    expect(store.listJobs(queenB.id, ['queued'])).toEqual([]);
  });

  it('counts the jobs it would list', () => {
    const store = make();
    for (const state of ['queued', 'closed', 'running', 'queued'] as const) store.putJob({ ...jobRecord(), state });
    expect([store.countJobs(queenA.id), store.countJobs(queenA.id, ['queued', 'running']), store.countJobs(queenA.id, ['done'])]).toEqual([4, 3, 0]);
    expect([store.countJobs(queenB.id), store.countJobs(queenB.id, ['queued'])]).toEqual([0, 0]);
  });

  describe('blobs', () => {
    const bytes = utf8('hello world\n');
    const name = sha256Hex(bytes);

    it('returns stored bytes by their SHA-256', () => {
      const store = make();
      store.putBlob(queenA.id, name, bytes);
      expect(store.getBlob(queenA.id, name)).toEqual(bytes);
    });

    it('rejects bytes whose SHA-256 is not the name given, with hash_mismatch', () => {
      const store = make();
      const attempt = () => store.putBlob(queenA.id, 'a'.repeat(64), bytes);
      expect(attempt).toThrow(NectaryError);
      expect(attempt).toThrow(expect.objectContaining({ code: 'hash_mismatch' }));
      expect(store.getBlob(queenA.id, 'a'.repeat(64))).toBeNull();
    });

    it('treats storing the same blob twice as a no-op', () => {
      const store = make();
      store.putBlob(queenA.id, name, bytes);
      store.putBlob(queenA.id, name, bytes);
      expect(store.getBlob(queenA.id, name)).toEqual(bytes);
    });

    it('never returns a blob to another queen', () => {
      const store = make();
      store.putBlob(queenA.id, name, bytes);
      expect(store.getBlob(queenB.id, name)).toBeNull();
    });

    it('is not changed by a caller mutating the bytes it put or got back', () => {
      const store = make();
      const own = new Uint8Array(bytes);
      store.putBlob(queenA.id, name, own);
      own[0] = 0;
      store.getBlob(queenA.id, name)![1] = 0;
      expect(store.getBlob(queenA.id, name)).toEqual(bytes);
    });
  });

  describe('events', () => {
    it('gives each event the next cursor number, starting at 1', () => {
      const store = make();
      const cursors = [1, 2, 3].map(() => store.appendEvent(queenA.id, stateEvent('x')).cursor);
      expect(cursors).toEqual([1, 2, 3]);
    });

    it('only grows: appending never changes events already listed', () => {
      const store = make();
      store.appendEvent(queenA.id, stateEvent('first'));
      const before = store.listEvents(queenA.id, 0);
      store.appendEvent(queenA.id, stateEvent('second'));
      const after = store.listEvents(queenA.id, 0);
      expect(after.slice(0, before.length)).toEqual(before);
      expect(after.map((event) => event.job_id)).toEqual(['first', 'second']);
    });

    it('lists only the events after the cursor given', () => {
      const store = make();
      ['a', 'b', 'c'].forEach((id) => store.appendEvent(queenA.id, stateEvent(id)));
      expect(store.listEvents(queenA.id, 1).map((event) => event.job_id)).toEqual(['b', 'c']);
      expect(store.listEvents(queenA.id, 3)).toEqual([]);
    });

    it('keeps one list per queen, each with its own cursors, and never mixes them', () => {
      const store = make();
      store.appendEvent(queenA.id, stateEvent('a1'));
      store.appendEvent(queenA.id, stateEvent('a2'));
      expect(store.appendEvent(queenB.id, stateEvent('b1')).cursor).toBe(1);
      expect(store.listEvents(queenB.id, 0).map((event) => event.job_id)).toEqual(['b1']);
      expect(store.listEvents(queenA.id, 0).map((event) => event.job_id)).toEqual(['a1', 'a2']);
    });

    it('is not changed by a caller mutating an event it got back', () => {
      const store = make();
      store.appendEvent(queenA.id, stateEvent('a')).job_id = 'changed';
      store.listEvents(queenA.id, 0)[0]!.job_id = 'changed';
      expect(store.listEvents(queenA.id, 0)[0]?.job_id).toBe('a');
    });
  });

  describe('transactions', () => {
    it('keeps none of the writes of a transaction that throws', () => {
      const store = make();
      const job = jobRecord();
      expect(() =>
        store.transaction(() => {
          store.putJob(job);
          store.putLease(leaseRecord(job));
          store.appendEvent(queenA.id, stateEvent(job.job_id));
          throw new Error('stop');
        }),
      ).toThrow('stop');
      expect(store.getJob(queenA.id, job.job_id)).toBeNull();
      expect(store.getLease('lease-1')).toBeNull();
      expect(store.listEvents(queenA.id, 0)).toEqual([]);
      expect(store.listQueens()).toEqual([]);
    });

    it('keeps all the writes of a transaction that returns, and gives back its value', () => {
      const store = make();
      const job = jobRecord();
      const value = store.transaction(() => {
        store.putJob(job);
        return store.appendEvent(queenA.id, stateEvent(job.job_id)).cursor;
      });
      expect(value).toBe(1);
      expect(store.getJob(queenA.id, job.job_id)).toEqual(job);
    });

    it('joins a transaction started inside another, so the outer failure undoes the inner writes', () => {
      const store = make();
      const job = jobRecord();
      expect(() =>
        store.transaction(() => {
          store.transaction(() => store.putJob(job));
          throw new Error('stop');
        }),
      ).toThrow('stop');
      expect(store.getJob(queenA.id, job.job_id)).toBeNull();
    });

    it('undoes only its own writes, not those made before it', () => {
      const store = make();
      store.appendEvent(queenA.id, stateEvent('before'));
      expect(() =>
        store.transaction(() => {
          store.appendEvent(queenA.id, stateEvent('inside'));
          throw new Error('stop');
        }),
      ).toThrow('stop');
      expect(store.listEvents(queenA.id, 0).map((event) => event.job_id)).toEqual(['before']);
    });
  });

  describe('workers', () => {
    const offer = {
      kinds: ['agent' as const],
      adapters: ['fake'],
      sandboxes: ['docker' as const],
      images: [],
      resources: {},
      queens: [queenA.id],
      free_slots: 1,
      holding: [],
      egress: [],
    };

    it('replaces a worker record on a second put and lists workers in the order they first called', () => {
      const store = make();
      const other = newKeyPair(random);
      store.putWorker({ worker: worker.id, offer, seen_ms: T0 });
      store.putWorker({ worker: other.id, offer, seen_ms: T0 + 1 });
      store.putWorker({ worker: worker.id, offer: { ...offer, free_slots: 0 }, seen_ms: T0 + 2 });
      expect(store.getWorker(worker.id)).toEqual({ worker: worker.id, offer: { ...offer, free_slots: 0 }, seen_ms: T0 + 2 });
      expect(store.listWorkers().map((record) => record.worker)).toEqual([worker.id, other.id]);
    });

    it('undoes a worker write made in a transaction that failed', () => {
      const store = make();
      store.putWorker({ worker: worker.id, offer, seen_ms: T0 });
      expect(() =>
        store.transaction(() => {
          store.putWorker({ worker: worker.id, offer, seen_ms: T0 + 5 });
          throw new Error('stop');
        }),
      ).toThrow('stop');
      expect(store.getWorker(worker.id)!.seen_ms).toBe(T0);
    });
  });
});
