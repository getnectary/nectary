// What a bridge keeps between runs: the jobs it started (their signed envelopes, follow-ups and
// restarts), its request ids, and the bytes of the inputs it passed. A bridge rebuilt from its
// journal still checks the results of jobs started before, and still carries them on.
//
// Two bridges may share one journal (two queen sessions in one repo). Each change is made under
// the journal's lock, on what is on disk at that moment, so neither drops what the other wrote.

import { closeSync, existsSync, fstatSync, fsyncSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeSync } from 'node:fs';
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
  /** When each entry of `jobs` that could not be checked was first left aside, by the id the bridge gives it. */
  aside?: Array<{ id: string; since_ms: number }>;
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
  private readonly say: (text: string) => void;
  private depth = 0;
  private drafts = 0;
  /** The lock file this journal made and holds, as the disk numbers it; null when it holds none. */
  private held: number | null = null;

  /** `say` is told of what was wrong on the disk and was gone on from. */
  constructor(dir: string, options: { lockWaitMs?: number; say?: (text: string) => void } = {}) {
    this.dir = dir;
    this.lockWaitMs = options.lockWaitMs ?? LOCK_WAIT_MS;
    this.say = options.say ?? (() => undefined);
    mkdirSync(join(dir, BLOB_DIR), { recursive: true, mode: 0o700 });
    for (const name of readdirSync(join(dir, BLOB_DIR))) {
      const pid = DRAFT.exec(name)?.[1];
      if (pid !== undefined && !isAlive(Number(pid))) rmSync(join(dir, BLOB_DIR, name), { force: true });
    }
  }

  /**
   * The lock is a file made with O_EXCL that holds the holder's pid. One whose process is gone is
   * stale (a bridge killed mid-write) and is taken over; so is one that stayed the very same file for
   * the whole wait, whatever its pid: a hold is a few file operations long, and a pid may by now be
   * another program's. The wait is a real one: bridges are separate processes. A holder whose lock
   * was taken from it writes nothing (`write`).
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
    this.held = this.acquire(path);
    this.depth = 1;
    try {
      return fn();
    } finally {
      this.depth = 0;
      // Only its own: one taken over in the meantime is another's now.
      if (inoOf(path) === this.held) rmSync(path, { force: true });
      this.held = null;
    }
  }

  /** Waits by polls, not by reading the clock: the count of polls bounds the wait. */
  private acquire(path: string): number {
    const polls = Math.max(1, Math.ceil(this.lockWaitMs / LOCK_POLL_MS));
    let emptyFor = 0;
    let seen: number | null = null;
    let sameFor = 0;
    for (let poll = 0; ; poll += 1) {
      try {
        const fd = openSync(path, 'wx', 0o600);
        try {
          writeSync(fd, String(process.pid));
          return fstatSync(fd).ino;
        } finally {
          closeSync(fd);
        }
      } catch (thrown) {
        if ((thrown as NodeJS.ErrnoException).code !== 'EEXIST') throw thrown;
      }
      const holder = holderOf(path);
      const ino = inoOf(path);
      emptyFor = holder === 'empty' ? emptyFor + 1 : 0;
      sameFor = ino !== null && ino === seen ? sameFor + 1 : 0;
      seen = ino;
      // A file with no pid for a second: its maker died between making it and writing to it.
      const dead = holder === 'gone' || emptyFor * LOCK_POLL_MS > 1_000;
      // The very same lock through the whole wait: no bridge holds one that long, so its pid is another program's now, or its bridge is stuck.
      const stuck = !dead && sameFor >= polls;
      if ((dead || stuck) && ino !== null) {
        if (this.steal(path, ino) && stuck) this.say(`the lock of the bridge journal ${this.dir} was held for over ${this.lockWaitMs} ms by a process that is no bridge at work: taken over`);
        seen = null;
        sameFor = 0;
        continue;
      }
      if (poll >= 2 * polls) {
        throw new NectaryError('unavailable', `the bridge journal ${this.dir} stays locked by other bridges (${path})`);
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, LOCK_POLL_MS);
    }
  }

  /**
   * Takes the lock file numbered `ino` away. Two bridges that both found it stale cannot both do it,
   * and neither takes a lock made since: the file is moved to a name of this process's own in one
   * step, looked at there, and put back if it is not the one that was found.
   */
  private steal(path: string, ino: number): boolean {
    const mine = `${path}.${process.pid}.stale`;
    try {
      renameSync(path, mine);
    } catch {
      // Another bridge took it first.
      return false;
    }
    if (inoOf(mine) === ino) {
      rmSync(mine, { force: true });
      return true;
    }
    try {
      linkSync(mine, path);
    } catch {
      // A third made its own lock in that instant: it holds, and the one moved away has lost its hold (`write` refuses it).
    }
    rmSync(mine, { force: true });
    return false;
  }

  read(): SavedState | null {
    let text: string;
    try {
      text = readFileSync(join(this.dir, STATE_FILE), 'utf8');
    } catch (thrown) {
      if ((thrown as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw thrown;
    }
    let state: SavedState;
    try {
      state = JSON.parse(text) as SavedState;
      if (typeof state !== 'object' || state === null || !Array.isArray(state.jobs) || !Array.isArray(state.requests)) throw new Error('not a state');
    } catch {
      // Cut short by a crash, or edited: kept under another name for whoever wants to look, and the bridge starts without it.
      return this.setAside();
    }
    if (state.version !== 1) throw new Error(`${join(this.dir, STATE_FILE)} has version ${String(state.version)}, not 1`);
    return state;
  }

  private setAside(): null {
    const path = join(this.dir, STATE_FILE);
    let aside = `${path}.unreadable`;
    for (let n = 2; existsSync(aside); n += 1) aside = `${path}.unreadable-${n}`;
    try {
      renameSync(path, aside);
      this.say(`the bridge journal ${path} could not be read and was moved to ${aside}: the bridge goes on without the jobs it listed`);
    } catch {
      // Another bridge moved it first.
    }
    return null;
  }

  write(state: SavedState): void {
    const lock = join(this.dir, LOCK_FILE);
    if (this.depth > 0 && inoOf(lock) !== this.held) {
      throw new NectaryError('unavailable', `the lock of the bridge journal ${this.dir} was taken from this bridge while it held it: nothing was written, try again`);
    }
    const path = join(this.dir, STATE_FILE);
    const temp = `${path}.${process.pid}.tmp`;
    const fd = openSync(temp, 'w', 0o600);
    try {
      const bytes = Buffer.from(JSON.stringify(state));
      for (let at = 0; at < bytes.length; ) at += writeSync(fd, bytes, at);
      // On the disk before it takes the name: a power cut leaves the state of before or this one, never an empty file.
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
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

/** The number the disk gives the file at `path`, or null when there is none. */
function inoOf(path: string): number | null {
  try {
    return statSync(path).ino;
  } catch {
    return null;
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
