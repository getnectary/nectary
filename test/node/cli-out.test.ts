// A worker whose agent CLI cannot reach its model gives the job back to the queue.

import { describe, expect, it } from 'vitest';
import { MemoryStore, Node, type Offer } from '../../src/node/index.ts';
import { type Envelope, type JobDraft, type ResultDraft } from '../../src/protocol/index.ts';
import { agentJob, doneResult, newKeyPair, sealerFor, SeededRandom, T0, uploadNotes, VirtualClock, type TestKey } from '../../src/testkit/index.ts';

const keys = new SeededRandom(79);
const queen = newKeyPair(keys);
const workerA = newKeyPair(keys);
const workerB = newKeyPair(keys);
const sealed = sealerFor(workerA, workerB);

function offer(overrides: Partial<Offer> = {}): Offer {
  return { kinds: ['agent'], adapters: ['fake'], sandboxes: ['docker'], images: [], resources: {}, queens: [queen.id], free_slots: 1, ...overrides };
}

function setup(overrides: Partial<JobDraft> = {}) {
  const store = new MemoryStore();
  uploadNotes(store, queen.id);
  const clock = new VirtualClock(T0);
  const node = new Node(store, clock, new SeededRandom(5));
  const draft = agentJob(queen, keys, { attempts: 3, expires_at_ms: T0 + 86_400_000, ...overrides });
  const { sha256 } = node.jobs.submit(sealed('job', draft, queen));
  const job = { job_id: draft.job_id, sha256 };
  let claims = 0;
  const claim = (worker: TestKey, more: Partial<Offer> = {}) => node.leases.claim(worker.id, `c${(claims += 1)}`, offer(more)).lease;
  const result = (worker: TestKey, more: Partial<ResultDraft> = {}): Envelope => sealed('result', doneResult(worker, job, { files: [], ...more }), worker);
  const run = (worker: TestKey, lease: string, counter = 1) => node.leases.heartbeat(worker.id, lease, { counter, progress: { phase: 'running' } });
  const status = () => node.jobs.status(queen.id, job.job_id);
  return { clock, node, claim, result, run, status };
}

describe.each(['provider_rate_limited', 'cli_not_logged_in'] as const)('a worker whose agent CLI is out (%s)', (reason) => {
  const out = { status: 'failed', reason } as const;

  it.each([false, true])('gives the job back to the queue, counting an attempt, and another worker may take it at once (running: %s)', (running) => {
    const w = setup();
    const { lease_id } = w.claim(workerA)!;
    if (running) w.run(workerA, lease_id);
    w.node.leases.result(lease_id, w.result(workerA, out));
    expect(w.status()).toMatchObject({ state: 'queued', attempts_used: 1 });
    expect(w.claim(workerB)).not.toBeNull();
    expect(w.status()).toMatchObject({ state: 'leased', attempts_used: 2 });
  });

  it('sent twice, it moves the job once, also when another worker has it by then', () => {
    const w = setup();
    const { lease_id } = w.claim(workerA)!;
    const envelope = w.result(workerA, out);
    const first = w.node.leases.result(lease_id, envelope);
    expect(w.node.leases.result(lease_id, envelope)).toEqual(first);
    expect(w.status().state).toBe('queued');
    w.claim(workerB);
    expect(w.node.leases.result(lease_id, envelope)).toEqual(first);
    expect(w.status()).toMatchObject({ state: 'leased', attempts_used: 2 });
  });

  it('the same worker may take it again once its CLI is back', () => {
    const w = setup();
    w.node.leases.result(w.claim(workerA)!.lease_id, w.result(workerA, out));
    expect(w.claim(workerA, { adapters: [] })).toBeNull();
    expect(w.claim(workerA)).not.toBeNull();
  });

  it('with no attempts left the job fails, and says why', () => {
    const w = setup({ attempts: 1 });
    w.node.leases.result(w.claim(workerA)!.lease_id, w.result(workerA, out));
    expect(w.status().state).toBe('failed');
  });

  it('a job back in the queue still expires', () => {
    const w = setup({ expires_at_ms: T0 + 600_000 });
    w.node.leases.result(w.claim(workerA)!.lease_id, w.result(workerA, out));
    w.clock.advance(600_000);
    expect(w.status().state).toBe('expired');
  });
});

it('any other failure still ends the job, whatever attempts are left', () => {
  const w = setup();
  w.node.leases.result(w.claim(workerA)!.lease_id, w.result(workerA, { status: 'failed', reason: 'agent_crashed' }));
  expect(w.status().state).toBe('failed');
});

describe('a worker that gave the job back for a model that is out, its CLI still on offer for others', () => {
  const limited = (more: Partial<Offer> = {}): Partial<Offer> => ({ paused: [{ adapter: 'fake', why: 'rate_limited', until_ms: T0 + 300_000, models: ['deepseek'] }], ...more });
  const given = (reason: 'provider_rate_limited' | 'cli_not_logged_in') => {
    const w = setup();
    w.node.leases.result(w.claim(workerA)!.lease_id, w.result(workerA, { status: 'failed', reason }));
    return w;
  };

  it('does not get it again until that pause is over, and status says so; another worker gets it at once', () => {
    const w = given('provider_rate_limited');
    expect(w.claim(workerA, limited())).toBeNull();
    expect(w.status()).toMatchObject({ state: 'queued', attempts_used: 1, waiting: { runnable_by: 1, workers: [{ worker: workerA.id, reason: 'adapter_paused' }] } });
    w.clock.advance(60_001);
    expect(w.status().waiting?.workers).toMatchObject([{ worker: workerA.id, reason: 'offline' }]);
    expect(w.claim(workerB, limited())).not.toBeNull();
    expect(given('provider_rate_limited').claim(workerA)).not.toBeNull();
  });

  it('a pause of another kind, or of a CLI the job does not accept, does not keep it from the job', () => {
    expect(given('cli_not_logged_in').claim(workerA, limited())).not.toBeNull();
    const other = limited({ adapters: ['fake', 'other'], paused: [{ adapter: 'other', why: 'rate_limited', until_ms: T0 + 300_000 }] });
    expect(given('provider_rate_limited').claim(workerA, other)).not.toBeNull();
  });

  it('workers hands on its models as it sent them, a name or a list, and which are out', () => {
    const w = setup();
    w.claim(workerA, limited({ models: { fake: ['sonnet', 'deepseek'], other: 'kimi-k2' } }));
    expect(w.node.jobs.workers(queen.id)[0]).toMatchObject({ models: { fake: ['sonnet', 'deepseek'], other: 'kimi-k2' }, paused: [{ models: ['deepseek'] }] });
  });
});
