// A claim with nothing to get waits at the node until a job that fits is queued.

import { describe, expect, it } from 'vitest';
import { MAX_WAIT_MS, MemoryStore, Node, type ClaimReply, type Offer } from '../../src/node/index.ts';
import { NectaryError, type JobDraft } from '../../src/protocol/index.ts';
import { agentJob, commandJob, doneResult, newKeyPair, sealerFor, SeededRandom, T0, uploadNotes, VirtualClock, type TestKey } from '../../src/testkit/index.ts';

const keys = new SeededRandom(8100);
const queen = newKeyPair(keys);
const workerA = newKeyPair(keys);
const workerB = newKeyPair(keys);
const sealed = sealerFor(workerA, workerB);
const LEASE_MS = 60_000;
const WAIT_MS = 25_000;
const NOTHING: ClaimReply = { lease: null, gone: [] };

function offer(overrides: Partial<Offer> = {}): Offer {
  return { kinds: ['agent', 'command'], adapters: ['fake'], sandboxes: ['docker'], images: [], resources: {}, queens: [queen.id], free_slots: 1, ...overrides };
}

function setup() {
  const store = new MemoryStore();
  uploadNotes(store, queen.id);
  const clock = new VirtualClock(T0);
  const problems: string[] = [];
  const node = new Node(store, clock, new SeededRandom(5), { leaseMs: LEASE_MS, onProblem: (text) => problems.push(text) });
  const submit = (draft: JobDraft = commandJob(queen, keys)) => {
    const { sha256 } = node.jobs.submit(sealed('job', draft, queen));
    return { job_id: draft.job_id, sha256 };
  };
  /** A claim that waits, and what it has been answered so far. */
  const wait = (worker: TestKey, claimId: string, more: Partial<Offer> = {}, waitMs = WAIT_MS) => {
    const line = new AbortController();
    const call = { reply: null as ClaimReply | null, error: null as unknown, cut: () => line.abort() };
    node.claims.claim(worker.id, claimId, offer(more), waitMs, line.signal).then(
      (reply) => (call.reply = reply),
      (error: unknown) => (call.error = error),
    );
    return call;
  };
  const now = () => clock.advanceAsync(0);
  const stateOf = (jobId: string) => node.jobs.status(queen.id, jobId).state;
  return { store, clock, node, problems, submit, wait, now, stateOf };
}

describe('a claim held at the node', () => {
  it('gets a job the moment it is submitted, and the submit has its own answer first', async () => {
    const w = setup();
    const call = w.wait(workerA, 'c1');
    await w.clock.advanceAsync(7_000);
    expect(call.reply).toBeNull();
    const { job_id } = w.submit();
    expect(w.stateOf(job_id)).toBe('queued');
    await w.now();
    expect(call.reply?.lease).toMatchObject({ deadline_ms: T0 + 7_000 + LEASE_MS });
    expect(w.node.jobs.status(queen.id, job_id)).toMatchObject({ state: 'leased', attempts_used: 1, in_state_ms: 0 });
  });

  it('is answered with nothing when its time is up, never later than the node\'s own limit, and that is its answer for good', async () => {
    const w = setup();
    const call = w.wait(workerA, 'c1');
    const long = w.wait(workerB, 'c2', {}, 10 * MAX_WAIT_MS);
    await w.clock.advanceAsync(WAIT_MS - 1);
    expect(call.reply).toBeNull();
    await w.clock.advanceAsync(1);
    expect(call.reply).toEqual(NOTHING);
    await w.clock.advanceAsync(MAX_WAIT_MS - WAIT_MS);
    expect(long.reply).toEqual(NOTHING);
    w.submit();
    const again = w.wait(workerA, 'c1');
    await w.now();
    expect(again.reply).toEqual(NOTHING);
    expect(w.clock.pending).toBe(1);
  });

  it('waits on when the job that came is not for it', async () => {
    const w = setup();
    const agents = w.wait(workerA, 'c1', { kinds: ['agent'] });
    const elsewhere = w.wait(workerB, 'c2', { queens: [workerA.id] });
    w.submit();
    await w.now();
    expect([agents.reply, elsewhere.reply]).toEqual([null, null]);
    w.submit(agentJob(queen, keys));
    await w.now();
    expect(agents.reply?.lease).not.toBeNull();
    expect(elsewhere.reply).toBeNull();
  });

  it('one job goes to one worker, the one that has waited longest, and the next job to the next', async () => {
    const w = setup();
    const [first, second] = [w.wait(workerB, 'b1'), w.wait(workerA, 'a1')];
    w.submit();
    await w.now();
    expect(first.reply?.lease).not.toBeNull();
    expect(second.reply).toBeNull();
    w.submit();
    await w.now();
    expect(second.reply?.lease).not.toBeNull();
    expect(second.reply?.lease?.job).not.toEqual(first.reply?.lease?.job);
  });

  it('asked not to wait, answers at once, as a worker of before is', async () => {
    const w = setup();
    const call = w.wait(workerA, 'c1', {}, 0);
    await w.now();
    expect(call.reply).toEqual(NOTHING);
    expect(() => w.node.claims.claim(workerA.id, 'c2', offer(), -1)).toThrow(NectaryError);
    expect(() => w.node.claims.claim(workerA.id, '', offer(), 5)).toThrow(NectaryError);
    expect(() => w.node.claims.claim(workerA.id, 'c3', { ...offer(), free_slots: -1 }, 5)).toThrow(NectaryError);
  });
});

describe('every way a job gets back to the queue wakes the claims held', () => {
  it('a refusal: another worker has it at once, and not the one that refused', async () => {
    const w = setup();
    const job = w.submit(commandJob(queen, keys, { attempts: 3 }));
    const { lease_id } = w.node.leases.claim(workerA.id, 'a1', offer()).lease!;
    const [own, other] = [w.wait(workerA, 'a2'), w.wait(workerB, 'b1')];
    w.node.leases.result(lease_id, sealed('result', doneResult(workerA, job, { files: [], status: 'refused', reason: 'policy_kind' }), workerA));
    await w.now();
    expect(own.reply).toBeNull();
    expect(other.reply?.lease).not.toBeNull();
  });

  it('a lease that ran out: at once for the worker that had it, and for the others the moment it is no longer kept for that one', async () => {
    const back = setup();
    back.submit(commandJob(queen, keys, { attempts: 3 }));
    back.node.leases.claim(workerA.id, 'a1', offer());
    await back.clock.advanceAsync(LEASE_MS - 5_000);
    const own = back.wait(workerA, 'a2');
    await back.clock.advanceAsync(5_000);
    expect(own.reply?.lease).not.toBeNull();

    const w = setup();
    const { job_id } = w.submit(commandJob(queen, keys, { attempts: 3 }));
    w.node.leases.claim(workerA.id, 'a1', offer());
    await w.clock.advanceAsync(LEASE_MS);
    const { kept_for } = w.node.jobs.status(queen.id, job_id).waiting!;
    expect(kept_for).toMatchObject({ worker: workerA.id });
    await w.clock.advanceAsync(kept_for!.until_ms - w.clock.nowMs() - 5_000);
    const other = w.wait(workerB, 'b1');
    await w.clock.advanceAsync(4_999);
    expect(other.reply).toBeNull();
    await w.clock.advanceAsync(1);
    expect(other.reply?.lease).not.toBeNull();
  });

  it('a queen the operator lets in again', async () => {
    const w = setup();
    const workers = [workerA.id, workerB.id];
    w.node.admit({ queens: [], workers });
    const { job_id } = w.submit();
    const call = w.wait(workerA, 'c1');
    await w.now();
    expect(call.reply).toBeNull();
    w.node.admit({ queens: [queen.id], workers });
    await w.now();
    expect(call.reply?.lease).not.toBeNull();
    expect(w.stateOf(job_id)).toBe('leased');
  });
});

describe('a held claim and the worker behind it', () => {
  it('is dropped with its line: the job stays for another, and the same claim sent again gets it', async () => {
    const w = setup();
    const call = w.wait(workerA, 'c1');
    await w.now();
    call.cut();
    const { job_id } = w.submit();
    await w.now();
    expect(call.reply).toEqual(NOTHING);
    expect(w.node.jobs.status(queen.id, job_id)).toMatchObject({ state: 'queued', attempts_used: 0 });
    const again = w.wait(workerA, 'c1');
    await w.now();
    expect(again.reply?.lease).not.toBeNull();
  });

  it('is not looked at when its line was gone before it was read', async () => {
    const w = setup();
    const { job_id } = w.submit();
    const line = new AbortController();
    line.abort();
    expect(await w.node.claims.claim(workerA.id, 'c1', offer(), WAIT_MS, line.signal)).toEqual(NOTHING);
    expect(w.stateOf(job_id)).toBe('queued');
  });

  it('sent again while it waits, both get the one answer, by the last offer; one line cut leaves the other', async () => {
    const w = setup();
    const first = w.wait(workerA, 'c1', { kinds: ['agent'] });
    const second = w.wait(workerA, 'c1', { kinds: ['command'] });
    const third = w.wait(workerA, 'c1', { kinds: ['command'] });
    await w.now();
    second.cut();
    w.submit();
    await w.now();
    expect(first.reply?.lease).not.toBeNull();
    expect(third.reply).toEqual(first.reply);
    expect(second.reply).toEqual(NOTHING);
    expect(w.store.listJobs(queen.id)[0]!.attempts_used).toBe(1);
  });

  it('gives way to a new claim of the same worker, and not to a late copy of an old one', async () => {
    const w = setup();
    const old = w.wait(workerA, 'c0', {}, 0);
    const before = w.wait(workerA, 'c1');
    await w.now();
    const copy = w.wait(workerA, 'c0');
    await w.now();
    expect([old.reply, copy.reply, before.reply]).toEqual([NOTHING, NOTHING, null]);
    const after = w.wait(workerA, 'c2');
    await w.now();
    expect(before.reply).toEqual(NOTHING);
    w.submit();
    await w.now();
    expect(after.reply?.lease).not.toBeNull();
  });

  it('gives way too when the new claim gets a job by itself, so the next job is not given to a line nobody reads', async () => {
    const w = setup();
    const before = w.wait(workerA, 'c1', { kinds: ['agent'] });
    w.submit();
    const after = w.wait(workerA, 'c2');
    await w.now();
    expect([before.reply, after.reply?.lease === null]).toEqual([NOTHING, false]);
    const { job_id } = w.submit(agentJob(queen, keys));
    await w.now();
    expect(w.stateOf(job_id)).toBe('queued');
  });

  it('says at once which jobs the worker holds for nothing', async () => {
    const w = setup();
    const call = w.wait(workerA, 'c1', { holding: ['f'.repeat(32)] });
    await w.now();
    expect(call.reply).toEqual({ lease: null, gone: ['f'.repeat(32)] });
  });

  it('ends when the operator takes the worker out, and no job goes to it', async () => {
    const w = setup();
    const call = w.wait(workerA, 'c1');
    await w.now();
    w.node.admit({ queens: [queen.id], workers: [workerB.id] });
    const { job_id } = w.submit();
    await w.now();
    expect(call.reply).toEqual(NOTHING);
    expect(w.stateOf(job_id)).toBe('queued');
  });

  it('shows the worker online with what it offers while it waits, and full once it has the job', async () => {
    const w = setup();
    w.wait(workerA, 'c1');
    await w.clock.advanceAsync(WAIT_MS - 1);
    expect(w.node.jobs.workers(queen.id)).toMatchObject([{ worker: workerA.id, online: true, free_slots: 1 }]);
    w.submit();
    await w.now();
    expect(w.node.jobs.workers(queen.id)).toMatchObject([{ free_slots: 0, last_seen_ms: T0 + WAIT_MS - 1 }]);
  });
});

describe('a store that fails while claims are held', () => {
  it('is an error of that call, and the job is still there for the next claim', async () => {
    const w = setup();
    const call = w.wait(workerA, 'c1');
    await w.now();
    const { job_id } = w.submit();
    const putLease = w.store.putLease.bind(w.store);
    w.store.putLease = () => {
      throw new Error('disk full');
    };
    await w.now();
    expect(call.error).toMatchObject({ message: 'disk full' });
    w.store.putLease = putLease;
    expect(w.stateOf(job_id)).toBe('queued');
    expect(w.node.leases.claim(workerA.id, 'c2', offer()).lease).not.toBeNull();
  });

  it('while it looks for who waits, is told to the operator, and the claims still end in their time', async () => {
    const w = setup();
    const call = w.wait(workerA, 'c1');
    await w.now();
    w.submit();
    const getJob = w.store.getJob.bind(w.store);
    w.store.getJob = () => {
      throw new Error('disk gone');
    };
    await w.now();
    w.store.getJob = getJob;
    expect(w.problems).toEqual(['looking for a worker that waits for a job: disk gone']);
    await w.clock.advanceAsync(WAIT_MS);
    expect(call.reply).toEqual(NOTHING);
  });
});
