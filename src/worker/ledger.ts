// What a worker must still know after it stops and starts again: which jobs it ran, so none is run
// again but one its own stop cut short, and the work it still owes, so none is lost.
//
//   <root>/seen/<job_id>              a job whose run began: its hash, how often, and until when it matters
//   <root>/work/<job_id>/work.json    a result not yet taken by the node, or a workspace kept for a
//                                     follow-up; written last, so a folder without it is half made
//   <root>/work/<job_id>/<sha256>     the files of that result, until the node has them
//
// The worker decides everything; this only keeps what it is given.

import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { sha256Hex, utf8, type Envelope } from '../protocol/index.ts';
import { fileBody, FileWriter, hashBody, type Body } from '../node/index.ts';

export interface SeenJob {
  job_id: string;
  /** SHA-256 of the job's payload. */
  sha256: string;
  /** Past this the job is refused as expired anyway, so it need not be remembered. */
  until_ms: number;
  /** Times this worker began the job's first turn. Missing in records of before it was counted. */
  starts?: number;
  /** The run ended here, whatever came of it. Missing: it was still going when the worker stopped. */
  over?: boolean;
  /**
   * That run ended because its agent CLI could not reach the model. The node may hand the job back, and
   * then it is begun again, as often as its attempts allow.
   */
  cli_out?: boolean;
  /** Where the last of those runs went, when the runner says. */
  sandbox?: 'docker' | 'host';
  /**
   * The record is there and cannot be read: the job was begun here, and nothing more is known of it. It is
   * never begun again. `sha256` and `until_ms` are empty until the job is handed back and says them.
   */
  unreadable?: true;
}

export interface StoredWork {
  job_id: string;
  job: Envelope;
  /** The last lease the worker had on it. */
  lease_id: string;
  seq: number;
  /** `sending`: the node has not taken the result. `idle`: it has, and the workspace is kept. */
  phase: 'sending' | 'idle';
  /** When it entered that phase. */
  at_ms: number;
  result: Envelope;
  /** Hashes of the follow-ups already run: one the node repeats is not run again. */
  handled: string[];
}

export interface Ledger {
  seen(): SeenJob[];
  works(): StoredWork[];
  see(job: SeenJob): void;
  forget(jobId: string): void;
  /**
   * A file of a result about to be stored, taken as it is read. Gives its SHA-256, which is its name
   * here. Kept until the work is `idle` or dropped.
   */
  putFile(jobId: string, content: Iterable<Uint8Array>): string;
  /** Null when it is not there or its bytes are no longer those. */
  getFile(jobId: string, sha256: string): Body | null;
  /** Replaces what was kept of the job. An `idle` one keeps no files: the node has them. */
  putWork(work: StoredWork): void;
  dropWork(jobId: string): void;
}

/** Lasts as long as the object: a worker whose runs are over when it stops, and tests of a restart. */
export class MemoryLedger implements Ledger {
  private readonly jobs = new Map<string, SeenJob>();
  private readonly kept = new Map<string, StoredWork>();
  private readonly files = new Map<string, Map<string, Uint8Array>>();

  seen(): SeenJob[] {
    return [...this.jobs.values()];
  }

  works(): StoredWork[] {
    return [...this.kept.values()];
  }

  see(job: SeenJob): void {
    this.jobs.set(job.job_id, job);
  }

  forget(jobId: string): void {
    this.jobs.delete(jobId);
  }

  putFile(jobId: string, content: Iterable<Uint8Array>): string {
    const files = this.files.get(jobId) ?? new Map<string, Uint8Array>();
    const bytes = new Uint8Array(Buffer.concat([...content]));
    const sha256 = sha256Hex(bytes);
    files.set(sha256, bytes);
    this.files.set(jobId, files);
    return sha256;
  }

  getFile(jobId: string, sha256: string): Body | null {
    return this.files.get(jobId)?.get(sha256) ?? null;
  }

  putWork(work: StoredWork): void {
    this.kept.set(work.job_id, work);
    if (work.phase === 'idle') this.files.delete(work.job_id);
  }

  dropWork(jobId: string): void {
    this.kept.delete(jobId);
    this.files.delete(jobId);
  }
}

const WORK_FILE = 'work.json';
const JOB_ID = /^[0-9a-f]{32}$/;

export class DiskLedger implements Ledger {
  private readonly seenDir: string;
  private readonly workDir: string;
  private readonly onProblem: (text: string) => void;

  constructor(root: string, onProblem: (text: string) => void = () => undefined) {
    this.seenDir = join(root, 'seen');
    this.workDir = join(root, 'work');
    this.onProblem = onProblem;
    for (const dir of [this.seenDir, this.workDir]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  /** A record that cannot be read still says its job was begun: its name is the job's. */
  seen(): SeenJob[] {
    return this.readAll(
      this.seenDir,
      (path) => {
        const record = JSON.parse(readFileSync(path, 'utf8')) as SeenJob;
        if (typeof record.sha256 !== 'string' || typeof record.until_ms !== 'number') throw new Error('not a record of a job');
        const { unreadable: _never, ...read } = record;
        return read;
      },
      (job_id) => ({ job_id, sha256: '', until_ms: 0, unreadable: true }),
    );
  }

  works(): StoredWork[] {
    return this.readAll(this.workDir, (path) => {
      const file = join(path, WORK_FILE);
      // The worker stopped while it was storing it: the run counts as lost, as one cut in the middle.
      if (!existsSync(file)) {
        rmSync(path, { recursive: true, force: true });
        return null;
      }
      const work = JSON.parse(readFileSync(file, 'utf8')) as StoredWork;
      if (!Array.isArray(work.handled) || typeof work.lease_id !== 'string') throw new Error('not a record of work');
      return work;
    });
  }

  see(job: SeenJob): void {
    writeWhole(join(this.seenDir, job.job_id), utf8(JSON.stringify(job)));
  }

  forget(jobId: string): void {
    rmSync(join(this.seenDir, jobId), { force: true });
  }

  putFile(jobId: string, content: Iterable<Uint8Array>): string {
    const dir = join(this.workDir, jobId);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const temp = join(dir, 'file.tmp');
    // Left by a worker that stopped in the middle of one.
    rmSync(temp, { force: true });
    const file = new FileWriter(temp);
    try {
      for (const piece of content) file.write(piece);
      const sha256 = file.finish();
      file.keep(join(dir, sha256));
      return sha256;
    } finally {
      file.drop();
    }
  }

  getFile(jobId: string, sha256: string): Body | null {
    try {
      const body = fileBody(join(this.workDir, jobId, sha256));
      return hashBody(body) === sha256 ? body : null;
    } catch {
      return null;
    }
  }

  putWork(work: StoredWork): void {
    const dir = join(this.workDir, work.job_id);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeWhole(join(dir, WORK_FILE), utf8(JSON.stringify(work)));
    if (work.phase !== 'idle') return;
    for (const name of readdirSync(dir)) if (name !== WORK_FILE) rmSync(join(dir, name), { force: true });
  }

  dropWork(jobId: string): void {
    rmSync(join(this.workDir, jobId), { recursive: true, force: true });
  }

  /** One record that cannot be read is said and left there: it must not keep the worker from the rest. */
  private readAll<T extends { job_id: string }>(dir: string, read: (path: string) => T | null, unread?: (jobId: string) => T): T[] {
    return readdirSync(dir).flatMap((name) => {
      if (!JOB_ID.test(name)) return [];
      const path = join(dir, name);
      try {
        const record = read(path);
        if (record === null) return [];
        if (record.job_id !== name) throw new Error('it names another job');
        return [record];
      } catch (thrown) {
        this.onProblem(`could not read ${path}: ${thrown instanceof Error ? thrown.message : String(thrown)}`);
        return unread === undefined ? [] : [unread(name)];
      }
    });
  }
}

/** Whole or not at all, also if the machine goes down in the middle. */
function writeWhole(path: string, bytes: Uint8Array): void {
  const temp = `${path}.tmp`;
  const fd = openSync(temp, 'w', 0o600);
  try {
    for (let at = 0; at < bytes.length; ) at += writeSync(fd, bytes, at);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temp, path);
}
