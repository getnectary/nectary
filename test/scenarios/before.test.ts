// Messages of an earlier version, in clear or with their fields by other names: nobody takes one, and what that
// version left on a disk is named and gone on from.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Bridge, MemoryJournal, openResult } from '../../src/bridge/index.ts';
import { MemoryLedger, Worker, type Policy } from '../../src/worker/index.ts';
import { DEFAULT_LEASE_MS, MemoryStore, Node, SqliteStore, type Store } from '../../src/node/index.ts';
import { NectaryError, signBytes, utf8, type Envelope, type KeyPair } from '../../src/protocol/index.ts';
import { commandJob, DirectLink, DirectQueenLink, FakeRunner, MemoryWorkspace, newJobId, newKeyPair, SeededRandom, sealerFor, T0, VirtualClock } from '../../src/testkit/index.ts';

const keys = new SeededRandom(6100);
const queen = newKeyPair(keys);
const worker = newKeyPair(keys);
const sealed = sealerFor(worker);

const clear = (kind: string, payload: object, signer: KeyPair): Envelope => signBytes(`nectary/${kind}.v1`, utf8(JSON.stringify(payload)), signer);
const clearJob = () => {
  const draft = { ...commandJob(queen, keys), inputs: [], needs: {}, workers: {}, attempts: 1 };
  return { job_id: draft.job_id, envelope: clear('job', draft, queen) };
};

/** The same message as an older Nectary signed it: `project` and `donor` in its fields, and the type of then. */
const WORDS: Record<string, string> = { queen: 'project', worker: 'donor', workers: 'donors' };
function older(envelope: Envelope, signer: KeyPair): Envelope {
  const renamed = (value: unknown): unknown =>
    Array.isArray(value) ? value.map(renamed) : typeof value !== 'object' || value === null ? value : Object.fromEntries(Object.entries(value).map(([name, one]) => [WORDS[name] ?? name, renamed(one)]));
  const payload = renamed(JSON.parse(Buffer.from(envelope.payload, 'base64url').toString('utf8')));
  return signBytes(envelope.type.replace('.v3', '.v2'), utf8(JSON.stringify(payload)), signer);
}
const olderJob = () => {
  const draft = commandJob(queen, keys);
  return { job_id: draft.job_id, envelope: older(sealed('job', draft, queen), queen) };
};
const KEPT = [['in clear', clearJob], ['by the older names', olderJob]] as const;

function codeOf(fn: () => unknown): string {
  try {
    fn();
    return 'taken';
  } catch (error) {
    if (error instanceof NectaryError) return error.code;
    throw error;
  }
}

const OFFER = { kinds: ['command' as const], adapters: [], sandboxes: ['docker' as const], images: [], resources: {}, queens: [queen.id], free_slots: 1 };

describe('a message in clear, signed by whom it should be', () => {
  it('is refused by the node: a job, a follow-up and a result', () => {
    const store = new MemoryStore();
    const node = new Node(store, new VirtualClock(T0), new SeededRandom(1));
    expect(codeOf(() => node.jobs.submit(clearJob().envelope))).toBe('unsupported_version');
    const draft = commandJob(queen, keys);
    const { sha256 } = node.jobs.submit(sealed('job', draft, queen));
    const { lease } = node.leases.claim(worker.id, 'c', OFFER);
    const result = { job_id: draft.job_id, job_sha256: sha256, seq: 0, worker: worker.id, status: 'done', started_at_ms: T0, finished_at_ms: T0 };
    expect(codeOf(() => node.leases.result(lease!.lease_id, clear('result', result, worker)))).toBe('unsupported_version');
    const followup = { job_id: draft.job_id, queen: queen.id, seq: 1, prev_result: 'a'.repeat(64), instructions: 'more', expires_at_ms: T0 + 1000 };
    expect(codeOf(() => node.jobs.followup(clear('followup', followup, queen)))).toBe('unsupported_version');
    expect(store.listResults(queen.id, draft.job_id)).toEqual([]);
  });

  it('is run by no worker, and nothing is answered to it', async () => {
    const store = new MemoryStore();
    const clock = new VirtualClock(T0);
    const link = new DirectLink(new Node(store, clock, new SeededRandom(1)), store, worker.id);
    const runner = new FakeRunner(clock, { end: { kind: 'finish', at_ms: 1_000, message: 'ran' } });
    const sent: Envelope[] = [];
    let handed = 0;
    const policy: Policy = { queens: { [queen.id]: { kinds: ['command'], sandboxes: ['docker'] } }, adapters: [], images: [], resources: { cpu: 1, memory_mb: 1 }, egress: [], max_wall_s: 7200, max_out_bytes: 100_000_000, slots: 1, keep_idle_ms: 1 };
    const daemon = new Worker({
      key: worker,
      box: worker.box,
      link: {
        claim: () => Promise.resolve({ gone: [], lease: handed++ > 0 ? null : { lease_id: 'l'.repeat(32), deadline_ms: T0 + DEFAULT_LEASE_MS, job: clearJob().envelope } }),
        heartbeat: (lease, beat) => link.heartbeat(lease, beat),
        putBlob: (of, sha256, body) => link.putBlob(of, sha256, body),
        getBlob: (of, sha256) => link.getBlob(of, sha256),
        result: (lease, envelope) => (sent.push(envelope), link.result(lease, envelope)),
      },
      runner,
      workspaces: { create: () => new MemoryWorkspace(), drop: () => undefined },
      policy,
      clock,
      random: new SeededRandom(2),
      claimEveryMs: 1_000,
      beatEveryMs: 1_000,
    });
    daemon.start();
    await clock.advanceAsync(10_000);
    daemon.stop();
    expect(handed).toBeGreaterThan(1);
    expect(runner.runs).toEqual([]);
    expect(sent).toEqual([]);
  });

  it('is no result to the bridge', () => {
    const job_id = newJobId(keys);
    const result = { job_id, job_sha256: 'a'.repeat(64), seq: 0, worker: worker.id, status: 'done', message: 'done', files: [], refs: [], claimed: {}, timings: {}, started_at_ms: T0, finished_at_ms: T0 };
    expect(codeOf(() => openResult(clear('result', result, worker), queen.secrets.jobKey(job_id)))).toBe('bad_signature');
  });
});

describe('what an earlier version left', () => {
  it.each(KEPT)('in a journal with a job %s and one of now: names the first, and carries on with the second', async (_how, make) => {
    const clock = new VirtualClock(T0);
    const node = new Node(new MemoryStore(), clock, new SeededRandom(1));
    const journal = new MemoryJournal();
    const said: string[] = [];
    let seed = 3;
    const bridge = () =>
      new Bridge({ key: queen, secrets: queen.secrets, link: new DirectQueenLink(node, queen.id), workers: [worker.id], clock, random: new SeededRandom(seed++), journal, onProblem: (text) => said.push(text) });
    const { job_id } = await bridge().start({ run: { kind: 'command', argv: ['make'] }, requestId: 'kept' });
    const old = make();
    const saved = journal.read()!;
    journal.write({ ...saved, jobs: [{ envelope: old.envelope, blobs: [], followups: [], restarts: [], successors: [] }, ...saved.jobs], requests: [{ request_id: 'old', job_id: old.job_id }, ...saved.requests] });

    const again = bridge();
    expect(said).toEqual([expect.stringContaining(old.job_id)]);
    expect((await again.status(job_id)).state).toBe('queued');
    expect(await again.start({ run: { kind: 'command', argv: ['make'] }, requestId: 'kept' })).toEqual({ job_id });
    // Its next write leaves the old one out, so it is named once and not at every start.
    await again.start({ run: { kind: 'command', argv: ['make', 'more'] } });
    said.length = 0;
    bridge();
    expect(said).toEqual([]);
  });

  it.each(['memory', 'sqlite'].flatMap((kind) => KEPT.map(([how, make]) => [kind, how, make] as const)))('in the %s store of a node, a job %s: it is taken out and named, and the rest go on', (kind, _how, make) => {
    const dir = mkdtempSync(join(tmpdir(), 'nectary-before-'));
    const store: Store = kind === 'memory' ? new MemoryStore() : new SqliteStore(join(dir, 'node.db'));
    try {
      const clock = new VirtualClock(T0);
      const draft = commandJob(queen, keys);
      new Node(store, clock, new SeededRandom(1)).jobs.submit(sealed('job', draft, queen));
      const old = make();
      store.putJob({ ...store.getJob(queen.id, draft.job_id)!, job_id: old.job_id, envelope: old.envelope });
      const said: string[] = [];
      const node = new Node(store, clock, new SeededRandom(2), { onProblem: (text) => said.push(text) });
      node.recover();
      expect(said).toEqual([expect.stringContaining(old.job_id)]);
      expect(store.getJob(queen.id, old.job_id)).toBeNull();
      expect(node.leases.claim(worker.id, 'c', OFFER).lease).not.toBeNull();
    } finally {
      if (store instanceof SqliteStore) store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(['sending', 'idle'] as const)('in the folder of a worker, a job by the older names whose work was %s: it is named and dropped, once, and the worker takes the next', async (phase) => {
    const clock = new VirtualClock(T0);
    const store = new MemoryStore();
    const node = new Node(store, clock, new SeededRandom(1));
    const old = commandJob(queen, keys);
    const result = signBytes('nectary/result.v2', utf8(JSON.stringify({ job_id: old.job_id, job_sha256: 'a'.repeat(64), seq: 0, donor: worker.id, status: 'done', started_at_ms: T0, finished_at_ms: T0 })), worker);
    const ledger = new MemoryLedger();
    ledger.see({ job_id: old.job_id, sha256: 'a'.repeat(64), until_ms: T0 + 1_000_000, over: true });
    ledger.putWork({ job_id: old.job_id, job: older(sealed('job', old, queen), queen), lease_id: 'l'.repeat(32), seq: 0, phase, at_ms: T0, result, handled: [] });
    const next = commandJob(queen, keys);
    node.jobs.submit(sealed('job', next, queen));
    const policy: Policy = { queens: { [queen.id]: { kinds: ['command'], sandboxes: ['docker'] } }, adapters: [], images: [], resources: { cpu: 1, memory_mb: 1 }, egress: [], max_wall_s: 7200, max_out_bytes: 100_000_000, slots: 1, keep_idle_ms: 1 };
    const said: string[] = [];
    const runner = new FakeRunner(clock, { end: { kind: 'finish', at_ms: 1_000, message: 'ran' } });
    const start = () =>
      new Worker({ key: worker, box: worker.box, link: new DirectLink(node, store, worker.id), runner, workspaces: { create: () => new MemoryWorkspace(), drop: () => undefined }, policy, ledger, clock, random: new SeededRandom(2), claimEveryMs: 1_000, beatEveryMs: 1_000, onProblem: (text) => said.push(text) });
    const first = start();
    first.start();
    expect(said).toEqual([expect.stringMatching(new RegExp(`${old.job_id}, kept from before the worker stopped, cannot be taken up: .*older than this one`))]);
    expect(ledger.works()).toEqual([]);
    // That it was run here is still known, so it is never run again.
    expect(ledger.seen().map(({ job_id }) => job_id)).toContain(old.job_id);
    await clock.advanceAsync(10_000);
    expect(store.getJob(queen.id, next.job_id)!.state).toBe('done');
    first.stop();
    said.length = 0;
    const second = start();
    second.start();
    second.stop();
    expect(said).toEqual([]);
  });
});
