// An archive read as it comes from a file, onto the disk: what `readArchive` (src/protocol) does for
// one held in memory, with the same form and the same refusals, and never more than a piece of it in
// memory. It writes as it reads, so the caller gives it a folder of its own and removes it on a throw.

import { closeSync, mkdirSync, openSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fromUtf8, isSafeRelativePath, MAX_ARCHIVE_ENTRIES, NectaryError, utf8 } from '../protocol/index.ts';
import { piecesOf, type Body } from '../node/index.ts';

const MAGIC = utf8('NECTARY-ARCHIVE 1\n');
const END = 0;
const FILE = 1;
const RUNNABLE = 2;
const FOLDER = 3;
/** Bytes unpacked between one breath and the next: heartbeats go out meanwhile. */
const BREATH_BYTES = 32 * 1024 * 1024;
const BREATH_ENTRIES = 1_000;

function refuse(why: string): never {
  throw new NectaryError('bad_request', `not a valid archive: ${why}`);
}

/** Takes bytes off the front of a body, never past its end. */
class Front {
  left: number;
  private readonly pieces: Iterator<Uint8Array>;
  private held: Uint8Array = new Uint8Array(0);

  constructor(body: Body, size: number) {
    this.left = size;
    this.pieces = piecesOf(body);
  }

  /** A few bytes, together. */
  take(count: number): Uint8Array {
    const out = new Uint8Array(count);
    let at = 0;
    for (const part of this.parts(count)) {
      out.set(part, at);
      at += part.length;
    }
    return out;
  }

  /** Any number of bytes, as they come. */
  *parts(count: number): Generator<Uint8Array> {
    if (count > this.left) refuse('it is cut short');
    while (count > 0) {
      if (this.held.length === 0) {
        const next = this.pieces.next();
        if (next.done === true) refuse('it is cut short');
        this.held = next.value;
      }
      const part = this.held.subarray(0, count);
      this.held = this.held.subarray(part.length);
      this.left -= part.length;
      count -= part.length;
      yield part;
    }
  }

  end(): void {
    this.pieces.return?.();
  }
}

/** Unpacks into `tree`, an empty folder. Throws `bad_request`, saying why, on anything `packArchive` would not have made. */
export async function unpackArchive(body: Body, size: number, tree: string, maxEntries = MAX_ARCHIVE_ENTRIES): Promise<void> {
  const front = new Front(body, size);
  try {
    if (size < MAGIC.length || Buffer.compare(front.take(MAGIC.length), MAGIC) !== 0) refuse('it does not start as one');
    const files = new Set<string>();
    let entries = 0;
    let last: Uint8Array | null = null;
    let breath = front.left;
    for (;;) {
      const kind = front.take(1)[0]!;
      if (kind === END) break;
      if (kind !== FILE && kind !== RUNNABLE && kind !== FOLDER) refuse(`an entry of a kind it does not have (${kind})`);
      if (entries >= maxEntries) refuse(`it has over ${maxEntries} entries`);
      entries += 1;
      const name = front.take(Buffer.from(front.take(2)).readUInt16BE());
      let path: string;
      try {
        path = fromUtf8(name);
      } catch {
        refuse('a path that is not UTF-8');
      }
      // A decoder may drop a mark at the start: two different names must never read as one path.
      if (!isSafeRelativePath(path) || Buffer.compare(utf8(path), name) !== 0) refuse(`${JSON.stringify(path)} is not a safe relative path`);
      if (last !== null && Buffer.compare(last, name) >= 0) refuse(`${path} is out of order or there twice`);
      last = name;
      const steps = path.split('/');
      for (let depth = 1; depth < steps.length; depth += 1) if (files.has(steps.slice(0, depth).join('/'))) refuse(`${path} goes through a file`);
      const target = join(tree, path);
      if (kind === FOLDER) onDisk(() => mkdirSync(target, { recursive: true, mode: 0o700 }));
      else {
        files.add(path);
        const length = Buffer.from(front.take(8)).readBigUInt64BE();
        if (length > BigInt(front.left)) refuse('it is cut short');
        writeEntry(target, front.parts(Number(length)), kind === RUNNABLE);
      }
      if (breath - front.left >= BREATH_BYTES || entries % BREATH_ENTRIES === 0) {
        breath = front.left;
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    }
    if (front.left > 0) refuse('it goes on after its end');
  } finally {
    front.end();
  }
}

function writeEntry(target: string, content: Iterable<Uint8Array>, executable: boolean): void {
  // Never over a file already there: on a disk that takes `A` and `a` for one name, the second is refused.
  const fd = onDisk(() => {
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    return openSync(target, 'wx', executable ? 0o700 : 0o600);
  });
  try {
    for (const part of content) onDisk(() => { for (let at = 0; at < part.length; ) at += writeSync(fd, part, at); });
  } finally {
    closeSync(fd);
  }
}

function onDisk<T>(action: () => T): T {
  try {
    return action();
  } catch (thrown) {
    throw new NectaryError('bad_request', `cannot be unpacked on this disk: ${thrown instanceof Error ? thrown.message : String(thrown)}`);
  }
}
