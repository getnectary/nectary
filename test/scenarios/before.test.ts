// Messages in clear, as they travelled before they were sealed: nobody takes one, and what an earlier
// version left on a disk is named and gone on from.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Bridge, MemoryJournal, openResult } from '../../src/bridge/index.ts';
import { Donor, type Policy } from '../../src/donor/index.ts';
import { DEFAULT_LEASE_MS, MemoryStore, Node, SqliteStore, type Store } from '../../src/node/index.ts';
import { NectaryError, signBytes, utf8, type Envelope, type KeyPair } from '../../src/protocol/index.ts';
import { commandJob, DirectLink, DirectProjectLink, FakeRunner, MemoryWorkspace, newJobId, newKeyPair, SeededRandom, sealerFor, T0, VirtualClock } from '../../src/testkit/index.ts';

const keys = new SeededRandom(6100);
const project = newKeyPair(keys);
const donor = newKeyPair(keys);
const sealed = sealerFor(donor);

const clear = (kind: string, payload: object, signer: KeyPair): Envelope => signBytes(`nectary/${kind}.v1`, utf8(JSON.stringify(payload)), signer);
const clearJob = () => {
  const draft = { ...commandJob(project, keys), inputs: [], needs: {}, donors: {}, attempts: 1 };
  return { job_id: draft.job_id, envelope: clear('job', draft, project) };
};

function codeOf(fn: () => unknown): string {
  try {
    fn();
    return 'taken';
  } catch (error) {
    if (error instanceof NectaryError) return error.code;
    throw error;
  }
}

const OFFER = { kinds: ['command' as const], adapters: [], sandboxes: ['docker' as const], images: [], resources: {}, projects: [project.id], free_slots: 1 };

describe('a message in clear, signed by whom it should be', () => {
  it('is refused by the node: a job, a follow-up and a result', () => {
    const store = new MemoryStore();
    const node = new Node(store, new VirtualClock(T0), new SeededRandom(1));
    expect(codeOf(() => node.jobs.submit(clearJob().envelope))).toBe('unsupported_version');
    const draft = commandJob(project, keys);
    const { sha256 } = node.jobs.submit(sealed('job', draft, project));
    const { lease } = node.leases.claim(donor.id, 'c', OFFER);
    const result = { job_id: draft.job_id, job_sha256: sha256, seq: 0, donor: donor.id, status: 'done', started_at_ms: T0, finished_at_ms: T0 };
    expect(codeOf(() => node.leases.result(lease!.lease_id, clear('result', result, donor)))).toBe('unsupported_version');
    const followup = { job_id: draft.job_id, project: project.id, seq: 1, prev_result: 'a'.repeat(64), instructions: 'more', expires_at_ms: T0 + 1000 };
    expect(codeOf(() => node.jobs.followup(clear('followup', followup, project)))).toBe('unsupported_version');
    expect(store.listResults(project.id, draft.job_id)).toEqual([]);
  });

  it('is run by no donor, and nothing is answered to it', async () => {
    const store = new MemoryStore();
    const clock = new VirtualClock(T0);
    const link = new DirectLink(new Node(store, clock, new SeededRandom(1)), store, donor.id);
    const runner = new FakeRunner(clock, { end: { kind: 'finish', at_ms: 1_000, message: 'ran' } });
    const sent: Envelope[] = [];
    let handed = 0;
    const policy: Policy = { projects: { [project.id]: { kinds: ['command'], sandboxes: ['docker'] } }, adapters: [], images: [], resources: { cpu: 1, memory_mb: 1 }, egress: [], max_wall_s: 7200, max_out_bytes: 100_000_000, slots: 1, keep_idle_ms: 1 };
    const daemon = new Donor({
      key: donor,
      box: donor.box,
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
    const result = { job_id, job_sha256: 'a'.repeat(64), seq: 0, donor: donor.id, status: 'done', message: 'done', files: [], refs: [], claimed: {}, timings: {}, started_at_ms: T0, finished_at_ms: T0 };
    expect(codeOf(() => openResult(clear('result', result, donor), project.secrets.jobKey(job_id)))).toBe('bad_signature');
  });
});

describe('what an earlier version left', () => {
  it('in a journal with a clear job and a sealed one: names the first, and carries on with the second', async () => {
    const clock = new VirtualClock(T0);
    const node = new Node(new MemoryStore(), clock, new SeededRandom(1));
    const journal = new MemoryJournal();
    const said: string[] = [];
    let seed = 3;
    const bridge = () =>
      new Bridge({ key: project, secrets: project.secrets, link: new DirectProjectLink(node, project.id), donors: [donor.id], clock, random: new SeededRandom(seed++), journal, onProblem: (text) => said.push(text) });
    const { job_id } = await bridge().start({ run: { kind: 'command', argv: ['make'] }, requestId: 'kept' });
    const old = clearJob();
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

  it.each(['memory', 'sqlite'])('in the %s store of a node: the job is taken out and named, and the rest go on', (kind) => {
    const dir = mkdtempSync(join(tmpdir(), 'nectary-before-'));
    const store: Store = kind === 'memory' ? new MemoryStore() : new SqliteStore(join(dir, 'node.db'));
    try {
      const clock = new VirtualClock(T0);
      const draft = commandJob(project, keys);
      new Node(store, clock, new SeededRandom(1)).jobs.submit(sealed('job', draft, project));
      const old = clearJob();
      store.putJob({ ...store.getJob(project.id, draft.job_id)!, job_id: old.job_id, envelope: old.envelope });
      const said: string[] = [];
      const node = new Node(store, clock, new SeededRandom(2), { onProblem: (text) => said.push(text) });
      node.recover();
      expect(said).toEqual([expect.stringContaining(old.job_id)]);
      expect(store.getJob(project.id, old.job_id)).toBeNull();
      expect(node.leases.claim(donor.id, 'c', OFFER).lease).not.toBeNull();
    } finally {
      if (store instanceof SqliteStore) store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
