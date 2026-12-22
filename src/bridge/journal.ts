// What a bridge keeps between runs: the jobs it started (their signed envelopes, follow-ups and
// restarts), its request ids, and the bytes of the inputs it passed. A bridge rebuilt from its
// journal still checks the results of jobs started before, and still carries them on.
//
// Two bridges may share one journal (two queen sessions in one repo). Each change is made under
// the journal's lock, on what is on disk at that moment, so neither drops what the other wrote.

import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { NectaryError, sha256Hex, type Envelope } from '../protocol/index.ts';
import { fileBody, FileWriter, type Body } from '../node/index.ts';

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
  /** A place to write bytes to as they come: an input being read, or sealed. */
  newBlob(): Draft;
  getBlob(sha256: string): Body | null;
  /** Forgets the bytes of every hash not in `keep`. */
  dropBlobs(keep: ReadonlySet<string>): void;
}

/** Bytes being written, not part of the journal until `keep`. */
export interface Draft {
  write(bytes: Uint8Array): void;
  /** Ends the writing: the SHA-256 of all of it. */
  finish(): string;
  /** What was written, once finished. */
  body(): Body;
  /** Under its hash. Keeping the same hash again changes nothing. */
  keep(): Body;
  /** Safe to call at any point; after `keep` it changes nothing. */
  drop(): void;
}

/** A draft held in memory. `kept` is told of it when it is kept. */
export function memoryDraft(kept: (sha256: string, bytes: Uint8Array) => void = () => undefined): Draft {
  let bytes: Uint8Array = new Uint8Array(0);
  const parts: Uint8Array[] = [];
  let sha256 = '';
  return {
    write: (part) => void parts.push(part.slice()),
    finish: () => {
      bytes = new Uint8Array(Buffer.concat(parts));
      return (sha256 = sha256Hex(bytes));
    },
    body: () => bytes,
    keep: () => {
      kept(sha256, bytes);
      return bytes;
    },
    drop: () => void parts.splice(0),
  };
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

  newBlob(): Draft {
    return memoryDraft((sha256, bytes) => {
      if (!this.blobs.has(sha256)) this.blobs.set(sha256, bytes);
    });
  }

  getBlob(sha256: string): Body | null {
    return this.blobs.get(sha256) ?? null;
  }

  dropBlobs(keep: ReadonlySet<string>): void {
    for (const sha256 of [...this.blobs.keys()]) if (!keep.has(sha256)) this.blobs.delete(sha256);
  }
}

const STATE_FILE = 'state.json';
const LOCK_FILE = 'state.lock';
const BLOB_DIR = 'blobs';
/** What a bridge is still writing, next to the blobs: named by its pid, so none takes another's for left over. */
const DRAFT = /^\.draft-(\d+)-\d+$/;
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
  private drafts = 0;

  constructor(dir: string, options: { lockWaitMs?: number } = {}) {
    this.dir = dir;
    this.lockWaitMs = options.lockWaitMs ?? LOCK_WAIT_MS;
    mkdirSync(join(dir, BLOB_DIR), { recursive: true, mode: 0o700 });
    for (const name of readdirSync(join(dir, BLOB_DIR))) {
      const pid = DRAFT.exec(name)?.[1];
      if (pid !== undefined && !isAlive(Number(pid))) rmSync(join(dir, BLOB_DIR, name), { force: true });
    }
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

  newBlob(): Draft {
    // Another journal object of this process may be on the same directory: the first free name.
    let temp: string;
    do {
      this.drafts += 1;
      temp = join(this.dir, BLOB_DIR, `.draft-${process.pid}-${this.drafts}`);
    } while (existsSync(temp));
    const file = new FileWriter(temp);
    let sha256 = '';
    return {
      write: (bytes) => file.write(bytes),
      finish: () => (sha256 = file.finish()),
      body: () => file.body(),
      keep: () => {
        const path = this.blobPath(sha256);
        if (existsSync(path)) file.drop();
        else file.keep(path);
        return fileBody(path);
      },
      drop: () => file.drop(),
    };
  }

  getBlob(sha256: string): Body | null {
    const path = this.blobPath(sha256);
    try {
      return fileBody(path);
    } catch (thrown) {
      if ((thrown as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw thrown;
    }
  }

  dropBlobs(keep: ReadonlySet<string>): void {
    for (const name of readdirSync(join(this.dir, BLOB_DIR))) {
      if (!keep.has(name) && !DRAFT.test(name)) rmSync(join(this.dir, BLOB_DIR, name), { force: true });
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
  return isAlive(pid) ? 'alive' : 'gone';
}

function isAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (thrown) {
    return (thrown as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}
