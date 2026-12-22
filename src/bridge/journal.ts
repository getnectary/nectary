// What a bridge keeps between runs: the jobs it started (their signed envelopes, follow-ups and
// restarts), its request ids, and the bytes of the inputs it passed. A bridge rebuilt from its
// journal still checks the results of jobs started before, and still carries them on.
//
// Two bridges may share one journal (two queen sessions in one repo). Each change is made under
// the journal's lock, on what is on disk at that moment, so neither drops what the other wrote.

import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { NectaryError, type Envelope } from '../protocol/index.ts';

export interface SavedSend {
  job_id: string;
  seq: number;
  restarted: boolean;
}

export interface SavedJob {
  envelope: Envelope;
  /** Hashes of the blob inputs whose bytes the journal holds. */
  blobs: string[];
  followups: Array<{ seq: number; text: string; envelope: Envelope }>;
  restarts: Array<{ key: string; answer: SavedSend }>;
  /** The new job made for a restart, by its key, before or after it was submitted. */
  successors: Array<{ key: string; job_id: string }>;
  restarted_as?: string;
  /** Written by bridges before forgotten ids: read as forgotten. */
  closed?: boolean;
}

export interface SavedState {
  version: 1;
  jobs: SavedJob[];
  requests: Array<{ request_id: string; job_id: string }>;
  /** Jobs closed and forgotten, newest last, at most `MAX_FORGOTTEN`: no merge brings them back. */
  forgotten?: string[];
}

export const MAX_FORGOTTEN = 1000;

/** Writes are synchronous and whole: a crash leaves the state before or after, never half. */
export interface Journal {
  /**
   * Runs `fn` while no other bridge on this journal changes it: read, merge and write inside.
   * Nested calls from inside `fn` join the same hold.
   */
  locked<T>(fn: () => T): T;
  read(): SavedState | null;
  write(state: SavedState): void;
  /** Keeps the bytes of an input under its hash. Writing the same hash again changes nothing. */
  putBlob(sha256: string, bytes: Uint8Array): void;
  getBlob(sha256: string): Uint8Array | null;
  /** Forgets the bytes of every hash not in `keep`. */
  dropBlobs(keep: ReadonlySet<string>): void;
}

export class MemoryJournal implements Journal {
  state: SavedState | null = null;
  readonly blobs = new Map<string, Uint8Array>();
  writes = 0;

  locked<T>(fn: () => T): T {
    return fn();
  }

  read(): SavedState | null {
    return this.state === null ? null : (JSON.parse(JSON.stringify(this.state)) as SavedState);
  }

  write(state: SavedState): void {
    this.state = JSON.parse(JSON.stringify(state)) as SavedState;
    this.writes += 1;
  }

  putBlob(sha256: string, bytes: Uint8Array): void {
    if (!this.blobs.has(sha256)) this.blobs.set(sha256, new Uint8Array(bytes));
  }

  getBlob(sha256: string): Uint8Array | null {
    return this.blobs.get(sha256) ?? null;
  }

  dropBlobs(keep: ReadonlySet<string>): void {
    for (const sha256 of [...this.blobs.keys()]) if (!keep.has(sha256)) this.blobs.delete(sha256);
  }
}

const STATE_FILE = 'state.json';
const LOCK_FILE = 'state.lock';
const BLOB_DIR = 'blobs';
/** A hold lasts one read and one write: past this the other bridge is stuck, not busy. */
export const LOCK_WAIT_MS = 10_000;
const LOCK_POLL_MS = 5;

/**
 * A journal in a directory of its own: `state.json`, replaced whole on each write, and `blobs/`,
 * one file per hash. Readable by the owner only: the envelopes say what the project asked for.
 */
export class DirJournal implements Journal {
  readonly dir: string;
  private readonly lockWaitMs: number;
  private depth = 0;

  constructor(dir: string, options: { lockWaitMs?: number } = {}) {
    this.dir = dir;
    this.lockWaitMs = options.lockWaitMs ?? LOCK_WAIT_MS;
    mkdirSync(join(dir, BLOB_DIR), { recursive: true, mode: 0o700 });
  }

  /**
   * The lock is a file made with O_EXCL that holds the holder's pid. One whose process is gone is
   * stale (a bridge killed mid-write) and is taken over. The wait is a real one: bridges are
   * separate processes, and the hold is a few file operations long.
   */
  locked<T>(fn: () => T): T {
    if (this.depth > 0) {
      this.depth += 1;
      try {
        return fn();
      } finally {
        this.depth -= 1;
      }
    }
    const path = join(this.dir, LOCK_FILE);
    this.acquire(path);
    this.depth = 1;
    try {
      return fn();
    } finally {
      this.depth = 0;
      rmSync(path, { force: true });
    }
  }

  /** Waits by polls, not by reading the clock: the count of polls bounds the wait. */
  private acquire(path: string): void {
    const polls = Math.max(1, Math.ceil(this.lockWaitMs / LOCK_POLL_MS));
    let emptyFor = 0;
    for (let poll = 0; ; poll += 1) {
      try {
        const fd = openSync(path, 'wx', 0o600);
        writeSync(fd, String(process.pid));
        closeSync(fd);
        return;
      } catch (thrown) {
        if ((thrown as NodeJS.ErrnoException).code !== 'EEXIST') throw thrown;
      }
      const holder = holderOf(path);
      emptyFor = holder === 'empty' ? emptyFor + 1 : 0;
      // A file with no pid for a second: its maker died between making it and writing to it.
      if (holder === 'gone' || emptyFor * LOCK_POLL_MS > 1_000) {
        try {
          unlinkSync(path);
        } catch {
          // Another bridge took it over first: try again like anyone else.
        }
        continue;
      }
      if (poll >= polls) {
        throw new NectaryError('unavailable', `the bridge journal ${this.dir} stays locked by another bridge (${path})`);
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, LOCK_POLL_MS);
    }
  }

  read(): SavedState | null {
    let text: string;
    try {
      text = readFileSync(join(this.dir, STATE_FILE), 'utf8');
    } catch (thrown) {
      if ((thrown as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw thrown;
    }
    const state = JSON.parse(text) as SavedState;
    if (state.version !== 1) throw new Error(`${join(this.dir, STATE_FILE)} has version ${String(state.version)}, not 1`);
    return state;
  }

  write(state: SavedState): void {
    const path = join(this.dir, STATE_FILE);
    const temp = `${path}.tmp`;
    writeFileSync(temp, JSON.stringify(state), { mode: 0o600 });
    renameSync(temp, path);
  }

  putBlob(sha256: string, bytes: Uint8Array): void {
    const path = this.blobPath(sha256);
    if (existsSync(path)) return;
    const temp = `${path}.tmp`;
    writeFileSync(temp, bytes, { mode: 0o600 });
    renameSync(temp, path);
  }

  getBlob(sha256: string): Uint8Array | null {
    try {
      return new Uint8Array(readFileSync(this.blobPath(sha256)));
    } catch (thrown) {
      if ((thrown as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw thrown;
    }
  }

  dropBlobs(keep: ReadonlySet<string>): void {
    for (const name of readdirSync(join(this.dir, BLOB_DIR))) {
      if (!keep.has(name)) rmSync(join(this.dir, BLOB_DIR, name), { force: true });
    }
  }

  private blobPath(sha256: string): string {
    if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error(`not a sha256: ${sha256}`);
    return join(this.dir, BLOB_DIR, sha256);
  }
}

/** Whether the lock's holder still runs. `empty`: the file has no pid yet, or could not be read. */
function holderOf(path: string): 'alive' | 'gone' | 'empty' {
  let pid: number;
  try {
    pid = Number(readFileSync(path, 'utf8'));
  } catch {
    return 'empty';
  }
  if (!Number.isInteger(pid) || pid <= 0) return 'empty';
  try {
    process.kill(pid, 0);
    return 'alive';
  } catch (thrown) {
    return (thrown as NodeJS.ErrnoException).code === 'ESRCH' ? 'gone' : 'alive';
  }
}
