// A donor that stops and starts again. "Stops" is the machine going down: its timers die, its calls
// get no reply, and only the ledger, the job folders and the node are there for the next one.

import { chmodSync, existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DiskLedger, DiskWorkspaces, Donor, MemoryLedger, NoReply, type DonorEvent, type Ledger, type NodeLink, type Policy, type StoredWork, type Workspaces } from '../../src/donor/index.ts';
import { DEFAULT_LEASE_MS, joined, MemoryStore, Node, type ClaimAnswer } from '../../src/node/index.ts';
import { CLOCK_SKEW_MS, openAs, seal, sha256Hex, utf8, type JobDraft } from '../../src/protocol/index.ts';
import { systemRandom } from '../../src/runtime/index.ts';
import {
  agentJob,
  commandJob,
  DirectLink,
  doneResult,
  FakeRunner,
  MemoryWorkspace,
  newKeyPair,
  ScopedClock,
  SeededRandom,
  T0,
  uploadNotes,
  VirtualClock,
  wrapLink,
  type FakeScript,
  sealerFor,
  clearResult,
  clearFile,
} from '../../src/testkit/index.ts';

const keys = new SeededRandom(5050);
const project = newKeyPair(keys);
const donorKey = newKeyPair(keys);
const sealed = sealerFor(donorKey);

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nectary-ledger-'));
  dirs.push(dir);
  return dir;
}

const POLICY: Policy = {
  projects: { [project.id]: { kinds: ['agent', 'command'], sandboxes: ['docker'] } },
  adapters: ['fake'],
  agent_images: { fake: ['fake-agent'] },
  images: [],
  resources: { cpu: 8, memory_mb: 16_384 },
  egress: [],
  max_wall_s: 7200,
  max_out_bytes: 100_000_000,
  slots: 1,
  keep_idle_ms: 3_600_000,
};

const OUT = utf8('packed\n');
const SCRIPT: FakeScript = { files: [{ name: 'a.pak', content: OUT }], end: { kind: 'finish', at_ms: 10_000, message: 'built' } };

/** Folders that outlive the donor, as those on disk do. */
class Folders implements Workspaces {
  readonly byJob = new Map<string, MemoryWorkspace>();

  create(jobId: string): MemoryWorkspace {
    const space = new MemoryWorkspace();
    this.byJob.set(jobId, space);
    return space;
  }

  reopen(jobId: string): MemoryWorkspace | null {
    return this.byJob.get(jobId) ?? null;
  }

  drop(jobId: string): void {
    this.byJob.delete(jobId);
  }
}

function world(ledger: () => Ledger, script: ConstructorParameters<typeof FakeRunner>[1] = SCRIPT, earlierRunOver: (sandbox: string | undefined) => boolean = () => true) {
  const store = new MemoryStore();
  const clock = new VirtualClock(T0);
  const node = new Node(store, clock, new SeededRandom(5));
  uploadNotes(store, project.id);
  const direct = new DirectLink(node, store, donorKey.id);
  const folders = new Folders();
  const runs: Array<{ job_id: string; seq: number }> = [];
  const events: DonorEvent[] = [];
  const problems: string[] = [];
  const offered: ClaimAnswer[] = [];
  let current: { donor: Donor; scope: ScopedClock } | null = null;
  let started = 0;

  const start = (policy: Policy = POLICY): Donor => {
    const scope = new ScopedClock(clock);
    const link: NodeLink = wrapLink<NodeLink>(direct, (method, _args, call) => {
      if (!scope.alive) return Promise.reject(new NoReply('this donor is down'));
      const next = method === 'claim' ? offered.shift() : undefined;
      return next === undefined ? call() : Promise.resolve({ lease: next, gone: [] });
    });
    const runner = new FakeRunner(scope, script);
    const donor = new Donor({
      key: donorKey,
      box: donorKey.box,
      link,
      runner: {
        run: (job, space, print, followup) => {
          runs.push({ job_id: job.job_id, seq: followup?.seq ?? 0 });
          return runner.run(job, space, print, followup);
        },
      },
      workspaces: folders,
      ledger: ledger(),
      earlierRunOver,
      policy,
      clock: scope,
      random: new SeededRandom(100 + (started += 1)),
      onEvent: (event) => events.push(event),
      onProblem: (text) => problems.push(text),
    });
    donor.start();
    current = { donor, scope };
    return donor;
  };
  const stop = (): void => {
    current?.donor.stop();
    current?.scope.kill();
  };
  const submit = (draft: JobDraft) => {
    const envelope = sealed('job', draft, project);
    const { sha256 } = node.jobs.submit(envelope);
    return { job_id: draft.job_id, sha256, envelope };
  };
  const stateOf = (jobId: string) => node.jobs.status(project.id, jobId).state;
  const results = (jobId: string) => store.listResults(project.id, jobId).map((record) => ({ ...record, payload: clearResult(record.envelope, project) }));
  return { store, clock, node, direct, folders, runs, events, problems, offered, start, stop, submit, stateOf, results };
}

/** Each builds its ledger anew at every start, over what the last one left. */
const LEDGERS: Array<[string, () => () => Ledger]> = [
  ['memory', () => { const kept = new MemoryLedger(); return () => kept; }],
  ['disk', () => { const dir = tempDir(); return () => new DiskLedger(dir); }],
];

describe.each(LEDGERS)('a donor that starts again (%s ledger)', (_name, make) => {
  it('delivers a result it could not send before it stopped, files included, and runs nothing twice', async () => {
    const w = world(make());
    const job = w.submit(commandJob(project, keys));
    w.start();
    await w.clock.advanceAsync(5_000);
    w.direct.reachable = false;
    await w.clock.advanceAsync(20_000);
    w.stop();
    await w.clock.advanceAsync(5 * DEFAULT_LEASE_MS);
    expect(w.stateOf(job.job_id)).toBe('lost');

    w.direct.reachable = true;
    const donor = w.start();
    await w.clock.advanceAsync(1_000);
    expect(w.stateOf(job.job_id)).toBe('done');
    expect(w.results(job.job_id)).toMatchObject([{ late: true, payload: { message: 'built', files: [{ name: 'a.pak' }] } }]);
    expect(clearFile(w.store, w.results(job.job_id)[0]!.envelope, project, 'a.pak')).toEqual(OUT);
    expect(w.runs).toHaveLength(1);
    expect(w.events).toContainEqual(expect.objectContaining({ kind: 'restored', phase: 'sending' }));
    expect(donor.holdings()).toEqual([]);
    expect(w.folders.byJob.size).toBe(0);
  });

  it('delivers it under the lease the node hands back when the job went to the queue meanwhile', async () => {
    const w = world(make());
    const job = w.submit(commandJob(project, keys, { attempts: 2 }));
    w.start();
    await w.clock.advanceAsync(5_000);
    w.direct.reachable = false;
    await w.clock.advanceAsync(20_000);
    w.stop();
    await w.clock.advanceAsync(2 * DEFAULT_LEASE_MS);
    expect(w.stateOf(job.job_id)).toBe('queued');
    w.direct.reachable = true;
    w.start();
    await w.clock.advanceAsync(60_000);
    expect(w.stateOf(job.job_id)).toBe('done');
    expect(w.runs).toHaveLength(1);
  });

  it('sends again a result whose reply was lost as it stopped, and the node keeps one', async () => {
    const w = world(make());
    const job = w.submit(commandJob(project, keys));
    w.start();
    await w.clock.advanceAsync(5_000);
    // The upload and the result go through, and the donor stops before it knows.
    const result = w.direct.result.bind(w.direct);
    w.direct.result = async (...args) => {
      const answer = await result(...args);
      w.stop();
      throw new NoReply(`lost: ${answer.job_id}`);
    };
    await w.clock.advanceAsync(10_000);
    expect(w.stateOf(job.job_id)).toBe('done');
    w.direct.result = result;
    const donor = w.start();
    await w.clock.advanceAsync(1_000);
    expect(donor.holdings()).toEqual([]);
    expect(w.results(job.job_id)).toHaveLength(1);
  });

  it('with one attempt never runs again a job it had begun: a replay is answered as failed, saying why', async () => {
    const w = world(make());
    const job = w.submit(commandJob(project, keys));
    w.start();
    await w.clock.advanceAsync(5_000);
    w.stop();
    w.offered.push({ lease_id: 'e'.repeat(32), deadline_ms: 0, job: job.envelope });
    const sent: string[] = [];
    const result = w.direct.result.bind(w.direct);
    w.direct.result = (leaseId, envelope) => {
      const payload = clearResult(envelope, project);
      sent.push(`${leaseId[0]} ${payload.status} ${payload.reason}: ${payload.message}`);
      return result(leaseId, envelope);
    };
    w.start();
    await w.clock.advanceAsync(30_000);
    expect(w.runs).toHaveLength(1);
    expect(sent).toEqual([expect.stringMatching(/^e failed donor_error: this worker began the job before/)]);
  });

  it('begins again a job its own restart cut short while the project left attempts, and it ends done once', async () => {
    const w = world(make());
    const job = w.submit(commandJob(project, keys, { attempts: 2 }));
    w.start();
    await w.clock.advanceAsync(5_000);
    w.stop();
    await w.clock.advanceAsync(2 * DEFAULT_LEASE_MS);
    expect(w.stateOf(job.job_id)).toBe('queued');
    w.start();
    await w.clock.advanceAsync(60_000);
    expect(w.stateOf(job.job_id)).toBe('done');
    expect(w.runs).toHaveLength(2);
    expect(w.results(job.job_id)).toHaveLength(1);

    // Its result is known now: a replay after one more restart runs nothing.
    w.stop();
    w.offered.push({ lease_id: 'e'.repeat(32), deadline_ms: 0, job: job.envelope });
    w.start();
    await w.clock.advanceAsync(60_000);
    expect(w.runs).toHaveLength(2);
  });

  it('stops at the attempts the project signed, however often the node hands the job back', async () => {
    const w = world(make());
    const job = w.submit(commandJob(project, keys, { attempts: 3 }));
    for (let round = 0; round < 6; round += 1) {
      if (round > 0) w.offered.push({ lease_id: String(round).repeat(32), deadline_ms: 0, job: job.envelope });
      w.start();
      await w.clock.advanceAsync(5_000);
      w.stop();
    }
    expect(w.runs).toHaveLength(3);
  });

  it('does not begin it again where the earlier run may still be going, and says so', async () => {
    const w = world(make(), SCRIPT, () => false);
    const job = w.submit(commandJob(project, keys, { attempts: 2 }));
    w.start();
    await w.clock.advanceAsync(5_000);
    w.stop();
    await w.clock.advanceAsync(2 * DEFAULT_LEASE_MS);
    w.start();
    await w.clock.advanceAsync(60_000);
    expect(w.runs).toHaveLength(1);
    expect(w.results(job.job_id)).toMatchObject([{ payload: { status: 'failed', reason: 'donor_error', message: expect.stringContaining('may still be running') } }]);
  });

  it('does not begin again a job that was cancelled while it ran', async () => {
    const w = world(make());
    const job = w.submit(commandJob(project, keys, { attempts: 3 }));
    w.start();
    await w.clock.advanceAsync(5_000);
    w.node.jobs.cancel(seal('cancel', { job_id: job.job_id, project: project.id }, project));
    await w.clock.advanceAsync(20_000);
    w.stop();
    w.offered.push({ lease_id: 'e'.repeat(32), deadline_ms: 0, job: job.envelope });
    w.start();
    await w.clock.advanceAsync(30_000);
    expect(w.runs).toHaveLength(1);
  });

  it('keeps the workspace of a done agent job, and a follow-up carries on in it', async () => {
    const w = world(make());
    const job = w.submit(agentJob(project, keys));
    w.start();
    await w.clock.advanceAsync(12_000);
    expect(w.stateOf(job.job_id)).toBe('done');
    const space = w.folders.byJob.get(job.job_id);
    w.stop();
    await w.clock.advanceAsync(30_000);
    const donor = w.start();
    // Longer than a lease since the last beat of the first donor: only new beats keep it.
    await w.clock.advanceAsync(3 * DEFAULT_LEASE_MS);
    expect(donor.holdings()).toMatchObject([{ job_id: job.job_id, phase: 'idle' }]);

    const prev = w.results(job.job_id)[0]!.sha256;
    w.node.jobs.followup(sealed('followup', { job_id: job.job_id, project: project.id, seq: 1, prev_result: prev, instructions: 'more', expires_at_ms: w.clock.nowMs() + 600_000 }, project));
    await w.clock.advanceAsync(60_000);
    expect(w.results(job.job_id).map((result) => result.seq)).toEqual([0, 1]);
    expect(w.runs.map((run) => run.seq)).toEqual([0, 1]);
    expect(w.folders.byJob.get(job.job_id)).toBe(space);

    // And once more, after the follow-up: it is not run again.
    w.stop();
    w.start();
    await w.clock.advanceAsync(2 * DEFAULT_LEASE_MS);
    expect(w.runs).toHaveLength(2);
    expect(w.stateOf(job.job_id)).toBe('done');
  });

  it('keeps the workspace of a failed agent job too, until the same moment, and a follow-up carries on in it and ends done', async () => {
    const LIMITED: FakeScript = { end: { kind: 'crash', at_ms: 10_000, error: 'usage limit', reason: 'provider_rate_limited' } };
    const w = world(make(), (_job, followup) => (followup === undefined ? LIMITED : SCRIPT));
    const job = w.submit(agentJob(project, keys));
    w.start();
    await w.clock.advanceAsync(12_000);
    expect(w.stateOf(job.job_id)).toBe('failed');
    const kept = w.node.jobs.status(project.id, job.job_id).kept;
    expect(kept).toEqual({ donor: donorKey.id, until_ms: T0 + 10_000 + POLICY.keep_idle_ms });
    const space = w.folders.byJob.get(job.job_id);
    expect(space).toBeDefined();
    w.stop();
    await w.clock.advanceAsync(30_000);
    const donor = w.start();
    await w.clock.advanceAsync(3 * DEFAULT_LEASE_MS);
    expect(donor.holdings()).toMatchObject([{ job_id: job.job_id, phase: 'idle' }]);
    expect(w.node.jobs.status(project.id, job.job_id).kept).toEqual(kept);

    const prev = w.results(job.job_id)[0]!.sha256;
    w.node.jobs.followup(sealed('followup', { job_id: job.job_id, project: project.id, seq: 1, prev_result: prev, instructions: 'more', expires_at_ms: w.clock.nowMs() + 600_000 }, project));
    await w.clock.advanceAsync(60_000);
    expect(w.stateOf(job.job_id)).toBe('done');
    expect(w.runs.map((run) => run.seq)).toEqual([0, 1]);
    expect(w.folders.byJob.get(job.job_id)).toBe(space);
  });

  it('drops a kept workspace whose lease ended, whose time is up, or whose project was withdrawn', async () => {
    for (const [downMs, policy] of [
      [2 * DEFAULT_LEASE_MS, POLICY],
      [30_000, { ...POLICY, keep_idle_ms: 20_000 }],
      [1_000, { ...POLICY, projects: {} }],
    ] as Array<[number, Policy]>) {
      const w = world(make());
      w.submit(agentJob(project, keys));
      w.start();
      await w.clock.advanceAsync(12_000);
      expect(w.folders.byJob.size).toBe(1);
      w.stop();
      await w.clock.advanceAsync(downMs);
      const donor = w.start(policy);
      await w.clock.advanceAsync(1_000);
      expect(donor.holdings()).toEqual([]);
      expect(w.folders.byJob.size).toBe(0);
    }
  });

  it('a follow-up cut in the middle by the restart is not taken for the finished turn before it', async () => {
    const w = world(make());
    const job = w.submit(agentJob(project, keys));
    w.start();
    await w.clock.advanceAsync(12_000);
    const prev = w.results(job.job_id)[0]!.sha256;
    w.node.jobs.followup(sealed('followup', { job_id: job.job_id, project: project.id, seq: 1, prev_result: prev, instructions: 'more', expires_at_ms: w.clock.nowMs() + 600_000 }, project));
    await w.clock.advanceAsync(12_000);
    expect(w.runs).toHaveLength(2);
    w.stop();
    const donor = w.start();
    expect(donor.holdings()).toEqual([]);
    await w.clock.advanceAsync(3 * DEFAULT_LEASE_MS);
    expect(w.stateOf(job.job_id)).toBe('lost');
    expect(w.runs).toHaveLength(2);
  });
});

describe('what the donor remembers does not grow for ever', () => {
  it('forgets a job once it has expired, on disk too, and its files as soon as the node has them', async () => {
    const dir = tempDir();
    const w = world(() => new DiskLedger(dir));
    for (let i = 0; i < 5; i += 1) w.submit(commandJob(project, keys));
    const donor = w.start();
    await w.clock.advanceAsync(120_000);
    expect(w.runs).toHaveLength(5);
    expect(readdirSync(join(dir, 'work'))).toEqual([]);
    expect(readdirSync(join(dir, 'seen'))).toHaveLength(5);
    expect([...donor['answers'].values()].every((kept) => kept !== null && kept.unsaved.size === 0)).toBe(true);
    await w.clock.advanceAsync(3_600_000 + CLOCK_SKEW_MS);
    expect(readdirSync(join(dir, 'seen'))).toEqual([]);
    expect([donor['answers'].size, donor['jobShas'].size, donor['rememberUntil'].size]).toEqual([0, 0, 0]);
  });

  it('still delivers a result, files included, when the ledger cannot be written, and says so', async () => {
    const dir = tempDir();
    const w = world(() => new DiskLedger(dir));
    const job = w.submit(commandJob(project, keys));
    w.start();
    for (const name of ['seen', 'work']) chmodSync(join(dir, name), 0o500);
    await w.clock.advanceAsync(20_000);
    for (const name of ['seen', 'work']) chmodSync(join(dir, name), 0o700);
    expect(w.stateOf(job.job_id)).toBe('done');
    expect(clearFile(w.store, w.results(job.job_id)[0]!.envelope, project, 'a.pak')).toEqual(OUT);
    expect(w.problems[0]).toContain('the ledger could not be written');
  });
});

describe('the ledger on disk', () => {
  const work = (jobId: string, phase: StoredWork['phase']): StoredWork => {
    const draft = { ...commandJob(project, keys), job_id: jobId };
    const job = sealed('job', draft, project);
    const result = sealed('result', doneResult(donorKey, { job_id: jobId, sha256: openAs('sealed_job', job).sha256 }), donorKey);
    return { job_id: jobId, job, lease_id: 'l', seq: 0, phase, at_ms: T0, result, handled: [] };
  };

  it('gives back what it was given, and no files once the node has them', () => {
    const dir = tempDir();
    const id = 'a'.repeat(32);
    const ledger = new DiskLedger(dir);
    ledger.see({ job_id: id, sha256: 'x', until_ms: 5 });
    expect(ledger.putFile(id, [OUT])).toBe(sha256Hex(OUT));
    ledger.putWork(work(id, 'sending'));
    const again = new DiskLedger(dir);
    expect(again.seen()).toEqual([{ job_id: id, sha256: 'x', until_ms: 5 }]);
    expect(again.works()).toMatchObject([{ job_id: id, phase: 'sending' }]);
    expect(joined(again.getFile(id, sha256Hex(OUT))!)).toEqual(OUT);
    writeFileSync(join(dir, 'work', id, sha256Hex(OUT)), 'other bytes');
    expect(again.getFile(id, sha256Hex(OUT))).toBeNull();
    again.putWork(work(id, 'idle'));
    expect(readdirSync(join(dir, 'work', id))).toEqual(['work.json']);
    again.dropWork(id);
    again.forget(id);
    expect([again.seen(), again.works()]).toEqual([[], []]);
  });

  it('drops work half stored, and one broken record does not keep it from the rest', () => {
    const dir = tempDir();
    const problems: string[] = [];
    const ledger = new DiskLedger(dir, (text) => problems.push(text));
    ledger.putFile('b'.repeat(32), [OUT]);
    ledger.putWork(work('c'.repeat(32), 'sending'));
    ledger.putWork(work('d'.repeat(32), 'sending'));
    writeFileSync(join(dir, 'work', 'c'.repeat(32), 'work.json'), '{');
    expect(ledger.works().map((stored) => stored.job_id)).toEqual(['d'.repeat(32)]);
    expect(problems).toHaveLength(1);
    expect(existsSync(join(dir, 'work', 'b'.repeat(32)))).toBe(false);
  });

  it('a record of a job begun that cannot be read still says the job was begun', () => {
    const dir = tempDir();
    const problems: string[] = [];
    const ledger = new DiskLedger(dir, (text) => problems.push(text));
    ledger.see({ job_id: 'a'.repeat(32), sha256: 'x', until_ms: 5 });
    ledger.see({ job_id: 'b'.repeat(32), sha256: 'y', until_ms: 6, starts: 1 });
    writeFileSync(join(dir, 'seen', 'b'.repeat(32)), '');
    expect(ledger.seen()).toEqual([
      { job_id: 'a'.repeat(32), sha256: 'x', until_ms: 5 },
      { job_id: 'b'.repeat(32), sha256: '', until_ms: 0, unreadable: true },
    ]);
    expect(problems).toHaveLength(1);
  });

  it('a job whose record cannot be read is refused when handed back, not begun again, and its record is whole again', async () => {
    const dir = tempDir();
    const unread: string[] = [];
    const w = world(() => new DiskLedger(dir, (text) => unread.push(text)));
    // Two attempts: with its record forgotten, or read as cut short, it would run a second time.
    const job = w.submit(commandJob(project, keys, { attempts: 2 }));
    w.start();
    await w.clock.advanceAsync(5_000);
    w.stop();
    writeFileSync(join(dir, 'seen', job.job_id), '{"job_id":');
    w.offered.push({ lease_id: 'e'.repeat(32), deadline_ms: 0, job: job.envelope });
    const sent: string[] = [];
    const result = w.direct.result.bind(w.direct);
    w.direct.result = (leaseId, envelope) => {
      const payload = clearResult(envelope, project);
      sent.push(`${leaseId[0]} ${payload.status} ${payload.reason}: ${payload.message}`);
      return result(leaseId, envelope);
    };
    w.start();
    await w.clock.advanceAsync(30_000);
    expect(w.runs).toHaveLength(1);
    expect(sent).toEqual([expect.stringMatching(/^e failed donor_error: this worker began the job before/)]);
    expect(unread).toEqual([expect.stringContaining('could not read')]);
    expect(new DiskLedger(dir).seen()).toEqual([{ job_id: job.job_id, sha256: job.sha256, until_ms: expect.any(Number) }]);
  });

  it('job folders the ledger names are spared at start, and can be opened again', () => {
    const root = tempDir();
    const make = () => new DiskWorkspaces({ root, blobs: () => Promise.reject(new Error('none')), random: systemRandom });
    const [kept, other] = ['e'.repeat(32), 'f'.repeat(32)];
    make().create(kept).writeOut('left.txt', OUT);
    make().create(other);
    const after = make();
    expect(after.removeLeftovers([kept])).toEqual([other]);
    expect(after.reopen(kept)?.readOut('left.txt')).toEqual(OUT);
    expect(after.reopen(other)).toBeNull();
  });
});
