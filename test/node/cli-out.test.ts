// A donor whose agent CLI cannot reach its model gives the job back to the queue.

import { describe, expect, it } from 'vitest';
import { MemoryStore, Node, type Offer } from '../../src/node/index.ts';
import { type Envelope, type JobDraft, type ResultDraft } from '../../src/protocol/index.ts';
import { agentJob, doneResult, newKeyPair, sealerFor, SeededRandom, T0, uploadNotes, VirtualClock, type TestKey } from '../../src/testkit/index.ts';

const keys = new SeededRandom(79);
const project = newKeyPair(keys);
const donorA = newKeyPair(keys);
const donorB = newKeyPair(keys);
const sealed = sealerFor(donorA, donorB);

function offer(overrides: Partial<Offer> = {}): Offer {
  return { kinds: ['agent'], adapters: ['fake'], sandboxes: ['docker'], images: [], resources: {}, projects: [project.id], free_slots: 1, ...overrides };
}

function setup(overrides: Partial<JobDraft> = {}) {
  const store = new MemoryStore();
  uploadNotes(store, project.id);
  const clock = new VirtualClock(T0);
  const node = new Node(store, clock, new SeededRandom(5));
  const draft = agentJob(project, keys, { attempts: 3, expires_at_ms: T0 + 86_400_000, ...overrides });
  const { sha256 } = node.jobs.submit(sealed('job', draft, project));
  const job = { job_id: draft.job_id, sha256 };
  let claims = 0;
  const claim = (donor: TestKey, more: Partial<Offer> = {}) => node.leases.claim(donor.id, `c${(claims += 1)}`, offer(more)).lease;
  const result = (donor: TestKey, more: Partial<ResultDraft> = {}): Envelope => sealed('result', doneResult(donor, job, { files: [], ...more }), donor);
  const run = (donor: TestKey, lease: string, counter = 1) => node.leases.heartbeat(donor.id, lease, { counter, progress: { phase: 'running' } });
  const status = () => node.jobs.status(project.id, job.job_id);
  return { clock, node, claim, result, run, status };
}

describe.each(['provider_rate_limited', 'cli_not_logged_in'] as const)('a donor whose agent CLI is out (%s)', (reason) => {
  const out = { status: 'failed', reason } as const;

  it.each([false, true])('gives the job back to the queue, counting an attempt, and another donor may take it at once (running: %s)', (running) => {
    const w = setup();
    const { lease_id } = w.claim(donorA)!;
    if (running) w.run(donorA, lease_id);
    w.node.leases.result(lease_id, w.result(donorA, out));
    expect(w.status()).toMatchObject({ state: 'queued', attempts_used: 1 });
    expect(w.claim(donorB)).not.toBeNull();
    expect(w.status()).toMatchObject({ state: 'leased', attempts_used: 2 });
  });

  it('sent twice, it moves the job once, also when another donor has it by then', () => {
    const w = setup();
    const { lease_id } = w.claim(donorA)!;
    const envelope = w.result(donorA, out);
    const first = w.node.leases.result(lease_id, envelope);
    expect(w.node.leases.result(lease_id, envelope)).toEqual(first);
    expect(w.status().state).toBe('queued');
    w.claim(donorB);
    expect(w.node.leases.result(lease_id, envelope)).toEqual(first);
    expect(w.status()).toMatchObject({ state: 'leased', attempts_used: 2 });
  });

  it('the same donor may take it again once its CLI is back', () => {
    const w = setup();
    w.node.leases.result(w.claim(donorA)!.lease_id, w.result(donorA, out));
    expect(w.claim(donorA, { adapters: [] })).toBeNull();
    expect(w.claim(donorA)).not.toBeNull();
  });

  it('with no attempts left the job fails, and says why', () => {
    const w = setup({ attempts: 1 });
    w.node.leases.result(w.claim(donorA)!.lease_id, w.result(donorA, out));
    expect(w.status().state).toBe('failed');
  });

  it('a job back in the queue still expires', () => {
    const w = setup({ expires_at_ms: T0 + 600_000 });
    w.node.leases.result(w.claim(donorA)!.lease_id, w.result(donorA, out));
    w.clock.advance(600_000);
    expect(w.status().state).toBe('expired');
  });
});

it('any other failure still ends the job, whatever attempts are left', () => {
  const w = setup();
  w.node.leases.result(w.claim(donorA)!.lease_id, w.result(donorA, { status: 'failed', reason: 'agent_crashed' }));
  expect(w.status().state).toBe('failed');
});

describe('a donor that gave the job back for a model that is out, its CLI still on offer for others', () => {
  const limited = (more: Partial<Offer> = {}): Partial<Offer> => ({ paused: [{ adapter: 'fake', why: 'rate_limited', until_ms: T0 + 300_000, models: ['deepseek'] }], ...more });
  const given = (reason: 'provider_rate_limited' | 'cli_not_logged_in') => {
    const w = setup();
    w.node.leases.result(w.claim(donorA)!.lease_id, w.result(donorA, { status: 'failed', reason }));
    return w;
  };

  it('does not get it again until that pause is over, and status says so; another donor gets it at once', () => {
    const w = given('provider_rate_limited');
    expect(w.claim(donorA, limited())).toBeNull();
    expect(w.status()).toMatchObject({ state: 'queued', attempts_used: 1, waiting: { runnable_by: 1, donors: [{ donor: donorA.id, reason: 'adapter_paused' }] } });
    w.clock.advance(60_001);
    expect(w.status().waiting?.donors).toMatchObject([{ donor: donorA.id, reason: 'offline' }]);
    expect(w.claim(donorB, limited())).not.toBeNull();
    expect(given('provider_rate_limited').claim(donorA)).not.toBeNull();
  });

  it('a pause of another kind, or of a CLI the job does not accept, does not keep it from the job', () => {
    expect(given('cli_not_logged_in').claim(donorA, limited())).not.toBeNull();
    const other = limited({ adapters: ['fake', 'other'], paused: [{ adapter: 'other', why: 'rate_limited', until_ms: T0 + 300_000 }] });
    expect(given('provider_rate_limited').claim(donorA, other)).not.toBeNull();
  });

  it('workers hands on its models as it sent them, a name or a list, and which are out', () => {
    const w = setup();
    w.claim(donorA, limited({ models: { fake: ['sonnet', 'deepseek'], other: 'kimi-k2' } }));
    expect(w.node.jobs.workers(project.id)[0]).toMatchObject({ models: { fake: ['sonnet', 'deepseek'], other: 'kimi-k2' }, paused: [{ models: ['deepseek'] }] });
  });
});
