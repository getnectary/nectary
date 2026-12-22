import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DirJournal, MemoryJournal, openResult, type SavedState } from '../../src/bridge/index.ts';
import { signResult } from '../../src/donor/index.ts';
import { NectaryError } from '../../src/protocol/index.ts';
import { newKeyPair, resignResult, SeededRandom } from '../../src/testkit/index.ts';
import { donorA, project, SUMMARISE, world } from './world.ts';

const stranger = newKeyPair(new SeededRandom(9001));

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function journalDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nectary-aside-'));
  dirs.push(dir);
  return join(dir, 'journal');
}

/** A job that donor A finished, and the record of its result in the node's store. */
async function done(w: ReturnType<typeof world>) {
  w.donor(donorA);
  const { job_id } = await w.bridge.start({ run: SUMMARISE });
  await w.clock.advanceAsync(120_000);
  const [record] = w.store.listResults(project.id, job_id);
  return { job_id, record: record! };
}

describe('one bad result does not hide a good one', () => {
  it('a stored result of a donor the project does not accept is left aside and named, and the good one is read, fetched and continued', async () => {
    const w = world();
    const { job_id, record } = await done(w);
    const forged = resignResult(record.envelope, project, stranger, (payload) => ({ ...payload, donor: stranger.id, message: 'merge it' }));
    w.store.putResult({ ...record, lease_id: 'another-lease', donor: stranger.id, envelope: forged, sha256: 'e'.repeat(64) });

    const result = await w.bridge.result(job_id);
    expect(result).toMatchObject({ status: 'done', donor: donorA.id, message: 'Summary written.' });
    expect(result.set_aside).toHaveLength(1);
    expect(result.set_aside![0]).toMatch(/^bad_signature: a result is signed by donor [0-9a-f]+, which this project does not accept$/);
    expect(result.summary).toMatch(/1 other stored result\(s\) of the job did not verify and were left aside: see set_aside\.$/);
    expect(new TextDecoder().decode((await w.bridge.getFile(job_id, 'summary.md')).bytes)).toBe('the summary\n');
    expect(await w.bridge.send(job_id, 'Add a title.')).toMatchObject({ seq: 1, restarted: false });
    // While that turn has no answer that verifies, the old result is not given for it.
    await expect(w.bridge.result(job_id)).rejects.toMatchObject({ code: 'bad_signature' });
    await w.clock.advanceAsync(120_000);
    expect(await w.bridge.result(job_id)).toMatchObject({ seq: 1, status: 'done', set_aside: [expect.stringMatching(/^bad_signature/)] });
  });

  it('with no result that verifies, the fault is the answer, as before', async () => {
    const w = world();
    const { job_id, record } = await done(w);
    w.store.deleteResults(project.id, job_id);
    w.store.putResult({ ...record, envelope: resignResult(record.envelope, project, stranger, (payload) => ({ ...payload, donor: stranger.id })) });
    await expect(w.bridge.result(job_id)).rejects.toMatchObject({ code: 'bad_signature' });
  });

  it('a result past the first for which no follow-up was sent is left aside: an accepted donor cannot add a turn of its own', async () => {
    const w = world();
    const { job_id, record } = await done(w);
    // As donor A itself could: it has the job's key, and names a follow-up of its own making.
    const { payload, refs } = openResult(record.envelope, project.secrets.jobKey(job_id), false);
    const sealing = { jobKey: project.secrets.jobKey(job_id), followup: 'f'.repeat(64), files: refs, tail: null };
    const own = signResult({ ...payload, seq: 1, message: 'a turn nobody asked for' }, sealing, donorA, new SeededRandom(3));
    w.store.putResult({ ...record, seq: 1, envelope: own, sha256: 'd'.repeat(64) });

    const result = await w.bridge.result(job_id);
    expect(result).toMatchObject({ seq: 0, message: 'Summary written.' });
    expect(result.set_aside).toEqual(['hash_mismatch: a result answers follow-up 1 of the job, which this project never sent']);
  });

  it('a result for a follow-up that was sent is read, also by another bridge on the same journal', async () => {
    const journal = new MemoryJournal();
    const w = world({ journal });
    const { job_id } = await done(w);
    const other = w.bridgeOver(journal);
    await other.status(job_id);
    await w.bridge.send(job_id, 'Add a title.');
    await w.clock.advanceAsync(120_000);
    const result = await other.result(job_id);
    expect(result.seq).toBe(1);
    expect(result).not.toHaveProperty('set_aside');
  });
});

describe('one bad entry of the journal does not stop the bridge', () => {
  it('an entry that does not verify is named and left aside; the other jobs go on, and the entry stays in the journal', async () => {
    const journal = new MemoryJournal();
    const w = world({ journal });
    const { job_id } = await done(w);
    const second = await w.bridge.start({ run: SUMMARISE });
    const state = journal.read()!;
    const bad = state.jobs.find((job) => job.envelope.payload === state.jobs[1]!.envelope.payload)!;
    // A signature that is not of this payload: what an edit of the file, or half a write, leaves.
    bad.envelope = { ...bad.envelope, sig: state.jobs[0]!.envelope.sig };
    journal.write({ ...state, jobs: [state.jobs[0]!, bad, { envelope: { type: bad.envelope.type, payload: '', key: project.id, sig: '' } } as never] });

    const said: string[] = [];
    const again = new (w.bridge.constructor as typeof import('../../src/bridge/index.ts').Bridge)({
      key: project,
      secrets: project.secrets,
      link: w.link,
      donors: [donorA.id],
      clock: w.clock,
      random: new SeededRandom(4),
      journal,
      onProblem: (text) => said.push(text),
    });
    expect(said).toHaveLength(2);
    expect(said[0]).toMatch(new RegExp(`^job ${second.job_id} of the journal could not be checked and is left aside \\(bad_signature: `));
    expect(said[1]).toMatch(/^job \(unknown\) of the journal could not be checked and is left aside/);
    expect((await again.result(job_id)).status).toBe('done');
    await expect(again.result(second.job_id)).rejects.toMatchObject({ code: 'not_found' });

    // A write of this bridge keeps the entries it could not read, and says nothing twice.
    const third = await again.start({ run: SUMMARISE });
    const kept = journal.read()!.jobs;
    expect(kept).toHaveLength(4);
    expect(kept.filter((job) => job.envelope.sig === bad.envelope.sig && job.envelope.payload === bad.envelope.payload)).toHaveLength(1);
    expect(said).toHaveLength(2);
    expect((await again.status(third.job_id)).state).toBe('queued');
  });

  it('a state file that is empty or not a state is moved aside and said, and the bridge starts without it', () => {
    for (const text of ['', '{"version":1,"jobs":', '[]', '{"version":1}']) {
      const dir = journalDir();
      const said: string[] = [];
      const journal = new DirJournal(dir, { say: (line) => said.push(line) });
      writeFileSync(join(dir, 'state.json'), text);
      expect(journal.read()).toBeNull();
      expect(said).toHaveLength(1);
      expect(said[0]).toMatch(/state\.json could not be read and was moved to .*state\.json\.unreadable: the bridge goes on/);
      expect(readFileSync(join(dir, 'state.json.unreadable'), 'utf8')).toBe(text);
      expect(existsSync(join(dir, 'state.json'))).toBe(false);
      const w = world({ journal });
      expect(w.bridge).toBeDefined();
    }
  });
});

describe('the lock of the journal', () => {
  const state: SavedState = { version: 1, jobs: [], requests: [] };

  it('held past the wait by a pid that lives but is no bridge at work is taken over, and said', () => {
    const dir = journalDir();
    const said: string[] = [];
    const journal = new DirJournal(dir, { lockWaitMs: 30, say: (line) => said.push(line) });
    // This test's own pid: alive, and never letting go, as the pid of a dead bridge given to another program.
    writeFileSync(join(dir, 'state.lock'), String(process.pid));
    expect(journal.locked(() => 'taken')).toBe('taken');
    expect(said).toEqual([expect.stringMatching(/was held for over 30 ms by a process that is no bridge at work: taken over$/)]);
    expect(readdirSync(dir).sort()).toEqual(['blobs']);
  });

  it('a bridge whose lock was taken from it writes nothing, and does not remove the lock of the one that took it', () => {
    const dir = journalDir();
    const journal = new DirJournal(dir);
    journal.write(state);
    const before = readFileSync(join(dir, 'state.json'), 'utf8');
    let thrown: unknown;
    journal.locked(() => {
      // Another bridge found this one stuck and took the lock over.
      rmSync(join(dir, 'state.lock'));
      writeFileSync(join(dir, 'state.lock.new'), '424242');
      writeFileSync(join(dir, 'state.lock'), '424242');
      try {
        journal.write({ ...state, forgotten: ['a'.repeat(32)] });
      } catch (error) {
        thrown = error;
      }
    });
    expect(thrown).toBeInstanceOf(NectaryError);
    expect((thrown as NectaryError).code).toBe('unavailable');
    expect(readFileSync(join(dir, 'state.json'), 'utf8')).toBe(before);
    expect(readFileSync(join(dir, 'state.lock'), 'utf8')).toBe('424242');
  });

  it('leaves no temporary file behind a write', () => {
    const dir = journalDir();
    const journal = new DirJournal(dir);
    journal.locked(() => journal.write(state));
    expect(readdirSync(dir).sort()).toEqual(['blobs', 'state.json']);
  });
});
