// Keys taken out of a node, and let back in, while it runs: over real HTTP, on a virtual clock.

import { afterEach, describe, expect, it } from 'vitest';
import { HttpQueenLink } from '../../src/bridge/index.ts';
import { HttpNodeLink } from '../../src/worker/index.ts';
import { DEFAULT_LEASE_MS, MemoryStore, Node, NodeServer, type Admitted, type Offer } from '../../src/node/index.ts';
import { type JobDraft } from '../../src/protocol/index.ts';
import { agentJob, commandJob, doneResult, newKeyPair, SeededRandom, T0, VirtualClock, sealerFor, type TestKey } from '../../src/testkit/index.ts';

const keys = new SeededRandom(5801);
const queenA = newKeyPair(keys);
const queenB = newKeyPair(keys);
const workerA = newKeyPair(keys);
const workerB = newKeyPair(keys);
const sealed = sealerFor(workerA, workerB);
const ALL: Admitted = { queens: [queenA.id, queenB.id], workers: [workerA.id, workerB.id] };

const OFFER: Offer = {
  kinds: ['agent', 'command'],
  adapters: ['fake'],
  sandboxes: ['docker'],
  images: [],
  resources: { cpu: 8, memory_mb: 16_384 },
  queens: ALL.queens,
  free_slots: 1,
};

const servers: NodeServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

async function world() {
  const store = new MemoryStore();
  const clock = new VirtualClock(T0);
  const node = new Node(store, clock, new SeededRandom(7));
  const server = new NodeServer({ node, clock, random: new SeededRandom(8), admitted: ALL });
  servers.push(server);
  const url = await server.listen();
  const admit = (admitted: Admitted): void => {
    server.admit(admitted);
    node.admit(admitted);
  };
  const submit = (draft: JobDraft, key: TestKey) => {
    const { job_id, sha256 } = node.jobs.submit(sealed('job', { ...draft, inputs: [] }, key));
    return { job_id, sha256 };
  };
  return {
    store,
    clock,
    node,
    server,
    admit,
    submit,
    worker: (key: TestKey) => new HttpNodeLink({ url, key }),
    queen: (key: TestKey) => new HttpQueenLink({ url, key }),
  };
}

describe('a worker taken out of the node', () => {
  it('is refused at its next call, and its job goes to another worker and ends done once', async () => {
    const w = await world();
    const job = w.submit(commandJob(queenA, keys, { attempts: 2 }), queenA);
    const [a, b] = [w.worker(workerA), w.worker(workerB)];
    const { lease } = await a.claim('a1', OFFER);
    await a.heartbeat(lease!.lease_id, { counter: 1, progress: { phase: 'running' } });

    const without: Admitted = { ...ALL, workers: [workerB.id] };
    w.admit(without);
    const after = w.node.jobs.status(queenA.id, job.job_id);
    expect(after.state).toBe('queued');
    // Said twice, it changes nothing.
    w.admit(without);
    expect(w.node.jobs.status(queenA.id, job.job_id)).toEqual(after);

    const mine = sealed('result', { ...doneResult(workerA, job), files: [] }, workerA);
    await expect(a.heartbeat(lease!.lease_id, { counter: 2, progress: { phase: 'running' } })).rejects.toMatchObject({ code: 'forbidden' });
    await expect(a.result(lease!.lease_id, mine)).rejects.toMatchObject({ code: 'forbidden' });
    await expect(a.claim('a2', OFFER)).rejects.toMatchObject({ code: 'forbidden' });

    const next = await b.claim('b1', OFFER);
    expect(next.lease).not.toBeNull();
    await b.result(next.lease!.lease_id, sealed('result', { ...doneResult(workerB, job), files: [] }, workerB));
    expect(w.node.jobs.status(queenA.id, job.job_id).state).toBe('done');
    expect(w.store.listResults(queenA.id, job.job_id).map((result) => result.worker)).toEqual([workerB.id]);
  });

  it('is no longer shown to queens, nor counted among those that could take a job', async () => {
    const w = await world();
    await w.worker(workerA).claim('a1', OFFER);
    const job = w.submit(commandJob(queenA, keys), queenA);
    expect(w.node.jobs.workers(queenA.id)).toHaveLength(1);
    w.admit({ ...ALL, workers: [] });
    expect(w.node.jobs.workers(queenA.id)).toEqual([]);
    expect(w.node.jobs.status(queenA.id, job.job_id).waiting).toEqual({ runnable_by: 0, workers: [] });
  });

  it('loses the workspace it kept: the done job stays done, and a follow-up finds no worker', async () => {
    const w = await world();
    const job = w.submit(agentJob(queenA, keys), queenA);
    const a = w.worker(workerA);
    const { lease } = await a.claim('a1', OFFER);
    const { sha256 } = await a.result(lease!.lease_id, sealed('result', { ...doneResult(workerA, job), files: [] }, workerA));
    w.admit({ ...ALL, workers: [workerB.id] });
    expect(w.node.jobs.status(queenA.id, job.job_id).state).toBe('done');
    const followup = { job_id: job.job_id, queen: queenA.id, seq: 1, prev_result: sha256, instructions: 'more', expires_at_ms: T0 + 600_000 };
    expect(() => w.node.jobs.followup(sealed('followup', followup, queenA))).toThrow(expect.objectContaining({ code: 'worker_lost' }));
  });

  it('works again once let back in, with a new session', async () => {
    const w = await world();
    const a = w.worker(workerA);
    await a.claim('a1', OFFER);
    w.admit({ ...ALL, workers: [] });
    await expect(a.claim('a2', OFFER)).rejects.toMatchObject({ code: 'forbidden' });
    w.admit(ALL);
    w.submit(commandJob(queenA, keys), queenA);
    expect((await a.claim('a3', OFFER)).lease).not.toBeNull();
    expect(w.server.opened).toBe(2);
  });
});

describe('a queen taken out of the node', () => {
  it('has its queued jobs handed to nobody while the other queens go on, and handed out once it is back', async () => {
    const w = await world();
    const waits = w.submit(commandJob(queenA, keys), queenA);
    const goes = w.submit(commandJob(queenB, keys), queenB);
    w.admit({ ...ALL, queens: [queenB.id] });
    const a = w.worker(workerA);
    const first = await a.claim('a1', OFFER);
    expect(w.store.getLease(first.lease!.lease_id)?.job_id).toBe(goes.job_id);
    expect((await w.worker(workerB).claim('b1', OFFER)).lease).toBeNull();
    await expect(w.queen(queenA).status(waits.job_id)).rejects.toMatchObject({ code: 'forbidden' });
    w.admit(ALL);
    const next = await w.worker(workerB).claim('b2', OFFER);
    expect(w.store.getLease(next.lease!.lease_id)?.job_id).toBe(waits.job_id);
  });

  it('gets no events from a long poll it had open', async () => {
    const w = await world();
    const poll = w.queen(queenA).events(0, 20_000);
    const answer = expect(poll).rejects.toMatchObject({ code: 'forbidden' });
    await expect.poll(() => w.server.parked).toBe(1);
    w.admit({ ...ALL, queens: [] });
    w.submit(commandJob(queenA, keys), queenA);
    await answer;
  });
});

it('a node started again without a worker ends the lease that worker had, without waiting for it', async () => {
  const w = await world();
  const job = w.submit(commandJob(queenA, keys, { attempts: 2 }), queenA);
  await w.worker(workerA).claim('a1', OFFER);
  const again = new Node(w.store, w.clock, new SeededRandom(9));
  again.recover();
  again.admit({ ...ALL, workers: [workerB.id] });
  expect(again.jobs.status(queenA.id, job.job_id).state).toBe('queued');
  await w.clock.advanceAsync(3 * DEFAULT_LEASE_MS);
  expect(again.jobs.status(queenA.id, job.job_id).state).toBe('queued');
});
