import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DirJournal, MemoryJournal, sealInput, type SavedState } from '../../src/bridge/index.ts';
import { NectaryError, utf8 } from '../../src/protocol/index.ts';
import { donorA, donorB, otherProject, project, SUMMARISE, world } from './world.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function journalDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nectary-journal-'));
  dirs.push(dir);
  return join(dir, 'journal');
}

const NOTES = { path: 'notes.md', bytes: utf8('some notes\n') };
// The journal and the node hold an input as it travels: sealed, under the hash of the sealed bytes.
const NOTES_SEALED = sealInput(project.secrets, NOTES.bytes);
const NOTES_SHA = NOTES_SEALED.ref.stored;

async function codeOf(promise: Promise<unknown> | (() => unknown)): Promise<string> {
  try {
    await (typeof promise === 'function' ? promise() : promise);
  } catch (error) {
    if (error instanceof NectaryError) return error.code;
    throw error;
  }
  return 'resolved';
}

describe('bridge journal: a bridge rebuilt from its directory', () => {
  it('reads and checks the result of a job started before, and a repeated start gets the same job', async () => {
    const dir = journalDir();
    const w = world({ journal: new DirJournal(dir) });
    w.donor(donorA);
    const { job_id } = await w.bridge.start({ run: SUMMARISE, files: [NOTES], requestId: 'summary-1' });
    await w.clock.advanceAsync(120_000);

    const again = w.bridgeOver(new DirJournal(dir));
    expect(await again.result(job_id)).toMatchObject({ status: 'done', message: 'Summary written.', donor: donorA.id });
    expect((await again.getFile(job_id, 'summary.md')).bytes).toEqual(utf8('the summary\n'));
    expect(await again.start({ run: SUMMARISE, requestId: 'summary-1' })).toEqual({ job_id });
    expect(w.store.listJobs(project.id)).toHaveLength(1);
  });

  it('keeps its state and the inputs it passed readable by the owner only', async () => {
    const dir = journalDir();
    const w = world({ journal: new DirJournal(dir) });
    await w.bridge.start({ run: SUMMARISE, files: [NOTES] });
    expect(statSync(join(dir, 'state.json')).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(dir, 'blobs', NOTES_SHA))).toEqual(Buffer.from(NOTES_SEALED.sealed));
    expect(statSync(join(dir, 'blobs', NOTES_SHA)).mode & 0o777).toBe(0o600);
    expect(readdirSync(dir).sort()).toEqual(['blobs', 'state.json']);
  });

  it('submits a job whose start never reached the node when the queen asks again with its request id', async () => {
    const dir = journalDir();
    const w = world({ journal: new DirJournal(dir) });
    w.link.reachable = false;
    const lost = codeOf(w.bridge.start({ run: SUMMARISE, files: [NOTES], requestId: 'summary-1' }));
    await w.clock.advanceAsync(15 * 60_000);
    expect(await lost).toBe('unavailable');
    expect(w.store.listJobs(project.id)).toHaveLength(0);

    w.link.reachable = true;
    const again = w.bridgeOver(new DirJournal(dir));
    const { job_id } = await again.start({ run: SUMMARISE, requestId: 'summary-1' });
    expect(w.store.listJobs(project.id).map((job) => job.job_id)).toEqual([job_id]);
    // The inputs came from the journal: the second call named none.
    expect(w.jobOf(job_id).inputs).toEqual([{ kind: 'blob', sha256: NOTES_SEALED.sha256, size: NOTES.bytes.length, path: NOTES.path }]);
    expect(w.store.getBlob(project.id, NOTES_SHA)).toEqual(NOTES_SEALED.sealed);
  });

  it('carries on a follow-up sent before the restart whose donor was lost after it', async () => {
    const journal = new MemoryJournal();
    const w = world({ journal });
    const a = w.donor(donorA);
    const { job_id } = await w.bridge.start({ run: SUMMARISE, files: [NOTES] });
    await w.during(w.bridge.wait(job_id, 120_000), 120_000);
    a.donor.stop();
    a.link.reachable = false;
    expect(await w.bridge.send(job_id, 'Add a title.')).toEqual({ job_id, seq: 1, restarted: false });
    await w.clock.advanceAsync(120_000);
    expect(w.store.getJob(project.id, job_id)?.state).toBe('lost');

    const again = w.bridgeOver(journal);
    const view = await again.status(job_id);
    expect(view.restarted_as).toBeDefined();
    expect(w.jobOf(view.restarted_as!).run).toMatchObject({ instructions: 'Summarise notes.md into out/summary.md\n\nAdd a title.' });

    // A third bridge knows the restart was made: the same send gets the same new job.
    const third = w.bridgeOver(journal);
    expect(await third.send(job_id, 'Add a title.')).toEqual({ job_id: view.restarted_as, seq: 0, restarted: true });
    expect(w.store.listJobs(project.id)).toHaveLength(2);
    w.donor(donorB);
    expect((await w.during(third.wait(view.restarted_as!, 300_000), 300_000)).state).toBe('done');
    expect((await third.result(view.restarted_as!)).donor).toBe(donorB.id);
  });

  it('close forgets the job and the bytes of inputs no other job uses', async () => {
    const dir = journalDir();
    const w = world({ journal: new DirJournal(dir) });
    const other = { path: 'other.md', bytes: utf8('other\n') };
    const first = await w.bridge.start({ run: SUMMARISE, files: [NOTES, other] });
    await w.bridge.start({ run: SUMMARISE, files: [NOTES] });
    await w.bridge.stop(first.job_id);
    await w.bridge.close(first.job_id);
    expect(readdirSync(join(dir, 'blobs'))).toEqual([NOTES_SHA]);
    const saved = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')) as SavedState;
    expect(saved.jobs.map((job) => job.blobs)).toEqual([[NOTES_SHA]]);
    expect(saved.forgotten).toEqual([first.job_id]);
    expect(await codeOf(w.bridge.result(first.job_id))).toBe('not_found');
    expect(await codeOf(w.bridgeOver(new DirJournal(dir)).result(first.job_id))).toBe('not_found');
  });

  it('reads write nothing: only starts, follow-ups, restarts and closes change the journal', async () => {
    const journal = new MemoryJournal();
    const w = world({ journal });
    w.donor(donorA);
    const { job_id } = await w.bridge.start({ run: SUMMARISE });
    const writes = journal.writes;
    await w.during(w.bridge.wait(job_id, 120_000), 120_000);
    await w.bridge.status(job_id);
    await w.bridge.result(job_id);
    await w.bridge.logs(job_id);
    await w.bridge.workers();
    expect(journal.writes).toBe(writes);
    await w.bridge.start({ run: SUMMARISE });
    expect(journal.writes).toBe(writes + 1);
  });

  it('refuses a journal that holds another project\'s jobs, and leaves aside an envelope that no longer verifies', async () => {
    const journal = new MemoryJournal();
    const w = world({ journal });
    const { job_id } = await w.bridge.start({ run: SUMMARISE });
    expect(await codeOf(() => w.bridgeOver(journal, otherProject))).toBe('bad_request');

    const tampered = journal.read()!;
    const envelope = tampered.jobs[0]!.envelope;
    envelope.sig = envelope.sig.startsWith('A') ? `B${envelope.sig.slice(1)}` : `A${envelope.sig.slice(1)}`;
    journal.write(tampered);
    const again = w.bridgeOver(journal);
    expect(await codeOf(again.result(job_id))).toBe('not_found');
    expect(journal.read()!.jobs).toHaveLength(1);
  });

  it('a directory journal with no state yet starts empty, and an unknown version is refused', () => {
    const dir = journalDir();
    const journal = new DirJournal(dir);
    expect(journal.read()).toBeNull();
    expect(existsSync(join(dir, 'blobs'))).toBe(true);
    writeFileSync(join(dir, 'state.json'), JSON.stringify({ version: 2, jobs: [], requests: [] }));
    expect(() => journal.read()).toThrow(/version 2/);
  });
});

describe('bridge journal: two bridges on one directory', () => {
  it('keeps the jobs of both through interleaved starts and follow-ups, and each reads the other\'s results', async () => {
    const dir = journalDir();
    const w = world({ journal: new DirJournal(dir) });
    w.donor(donorA);
    w.donor(donorB);
    const other = w.bridgeOver(new DirJournal(dir));
    const one = await w.bridge.start({ run: SUMMARISE, files: [NOTES], requestId: 'one' });
    const two = await other.start({ run: SUMMARISE, files: [NOTES], requestId: 'two' });
    await w.clock.advanceAsync(120_000);
    await w.during(w.bridge.send(one.job_id, 'Add a title.'), 120_000);
    const three = await other.start({ run: SUMMARISE, requestId: 'three' });

    const saved = new DirJournal(dir).read()!;
    const ids = saved.jobs.map((job) => JSON.parse(Buffer.from(job.envelope.payload, 'base64url').toString('utf8')).job_id as string);
    expect(ids.sort()).toEqual([one.job_id, two.job_id, three.job_id].sort());
    expect(saved.requests.map((request) => request.request_id).sort()).toEqual(['one', 'three', 'two']);

    expect(await other.result(one.job_id)).toMatchObject({ status: 'done', seq: 1 });
    expect(await w.bridge.result(two.job_id)).toMatchObject({ status: 'done' });
    // A third session over the same directory knows all three, and repeats get the same jobs.
    const third = w.bridgeOver(new DirJournal(dir));
    expect(await third.start({ run: SUMMARISE, requestId: 'two' })).toEqual(two);
    expect(await w.bridge.start({ run: SUMMARISE, requestId: 'three' })).toEqual(three);
    expect(w.store.listJobs(project.id)).toHaveLength(3);
  });

  it('a close by one keeps the input bytes a job of the other still uses', async () => {
    const dir = journalDir();
    const w = world({ journal: new DirJournal(dir) });
    const other = w.bridgeOver(new DirJournal(dir));
    w.donor(donorA);
    w.donor(donorB);
    const one = await w.bridge.start({ run: SUMMARISE, files: [NOTES] });
    const two = await other.start({ run: SUMMARISE, files: [NOTES] });
    await w.clock.advanceAsync(120_000);
    await w.bridge.close(one.job_id);
    expect(existsSync(join(dir, 'blobs', NOTES_SHA))).toBe(true);
    await other.close(two.job_id);
    expect(existsSync(join(dir, 'blobs', NOTES_SHA))).toBe(false);
    // The first bridge's next write does not bring back the closed jobs' inputs.
    await w.bridge.start({ run: SUMMARISE });
    expect(new DirJournal(dir).read()!.jobs.filter((job) => job.blobs.length > 0)).toEqual([]);
  });

  it('a job one closes stays gone after the other\'s next write, request id included', async () => {
    const dir = journalDir();
    const w = world({ journal: new DirJournal(dir) });
    const other = w.bridgeOver(new DirJournal(dir));
    const one = await w.bridge.start({ run: SUMMARISE, files: [NOTES], requestId: 'one' });
    expect(await other.start({ run: SUMMARISE, requestId: 'one' })).toEqual(one); // the other knows it now
    await w.bridge.stop(one.job_id);
    await w.bridge.close(one.job_id);
    await other.start({ run: SUMMARISE, requestId: 'two' });
    const saved = new DirJournal(dir).read()!;
    expect(saved.jobs).toHaveLength(1);
    expect(saved.requests.map((request) => request.request_id)).toEqual(['two']);
    expect(existsSync(join(dir, 'blobs', NOTES_SHA))).toBe(false);
    expect(await codeOf(other.result(one.job_id))).toBe('not_found');
  });

  it('remembers at most the last thousand forgotten jobs', async () => {
    const journal = new MemoryJournal();
    journal.write({ version: 1, jobs: [], requests: [], forgotten: Array.from({ length: 1000 }, (_, i) => i.toString(16).padStart(32, '0')) });
    const w = world({ journal });
    const job = await w.bridge.start({ run: SUMMARISE });
    await w.bridge.stop(job.job_id);
    await w.bridge.close(job.job_id);
    const forgotten = journal.read()!.forgotten!;
    expect(forgotten).toHaveLength(1000);
    expect(forgotten.at(-1)).toBe(job.job_id);
    expect(forgotten[0]).toBe((1).toString(16).padStart(32, '0'));
  });

  it('takes over a lock whose bridge is gone, and leaves no lock behind', async () => {
    const dir = journalDir();
    const w = world({ journal: new DirJournal(dir) });
    writeFileSync(join(dir, 'state.lock'), '999999');
    await w.bridge.start({ run: SUMMARISE, files: [NOTES] });
    expect(readdirSync(dir).sort()).toEqual(['blobs', 'state.json']);
  });

  it('says unavailable when other bridges keep the lock past twice the wait, each hold a new one', () => {
    const dir = journalDir();
    const journal = new DirJournal(dir, { lockWaitMs: 30 });
    const lock = join(dir, 'state.lock');
    writeFileSync(lock, String(process.pid));
    // Another lock each few polls, as bridges that take turns would leave: never the same one for the whole wait.
    const busy = setInterval(() => {
      rmSync(lock, { force: true });
      writeFileSync(lock, String(process.pid));
    }, 1);
    // The wait is synchronous: the other bridges are other processes. Here one stands in for them from inside the hold.
    let turns = 0;
    const real = Atomics.wait;
    Atomics.wait = ((...args: Parameters<typeof Atomics.wait>) => {
      turns += 1;
      if (turns % 3 === 0) {
        rmSync(lock, { force: true });
        writeFileSync(`${lock}.${turns}`, String(process.pid));
        writeFileSync(lock, String(process.pid));
      }
      return real(...args);
    }) as typeof Atomics.wait;
    clearInterval(busy);
    return expect(codeOf(() => journal.locked(() => 'never')))
      .resolves.toBe('unavailable')
      .finally(() => (Atomics.wait = real));
  });

  it('a nested hold joins the outer one', () => {
    const journal = new DirJournal(journalDir());
    expect(journal.locked(() => journal.locked(() => 'inner'))).toBe('inner');
  });
});
