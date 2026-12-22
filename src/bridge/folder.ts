// A folder as the archive `packArchive` (src/protocol) would make of it, read from the disk as it is
// sent on: the same bytes, never more than a piece of them in memory.

import { closeSync, constants, openSync } from 'node:fs';
import { join } from 'node:path';
import { NectaryError, utf8 } from '../protocol/index.ts';
import { readPieces, type Pieces } from '../node/index.ts';

/** What a folder holds, measured and not read. */
export type FolderEntry = { kind: 'folder'; path: string } | { kind: 'file'; path: string; executable: boolean; size: number };

const MAGIC = utf8('NECTARY-ARCHIVE 1\n');
const END = Uint8Array.of(0);

/** `entries` are of `from`, each path once, safe, and none through a file: as a disk gives them. */
export function folderBody(from: string, entries: readonly FolderEntry[]): Pieces {
  const named = entries.map((entry) => ({ entry, name: utf8(entry.path) })).sort((a, b) => Buffer.compare(a.name, b.name));
  const size = named.reduce((sum, { entry, name }) => sum + 3 + name.length + (entry.kind === 'file' ? 8 + entry.size : 0), MAGIC.length + END.length);
  return {
    size,
    *read() {
      yield MAGIC;
      for (const { entry, name } of named) {
        const head = Buffer.alloc(3 + name.length + (entry.kind === 'file' ? 8 : 0));
        head.writeUInt8(entry.kind === 'folder' ? 3 : entry.executable ? 2 : 1, 0);
        head.writeUInt16BE(name.length, 1);
        head.set(name, 3);
        if (entry.kind === 'file') head.writeBigUInt64BE(BigInt(entry.size), 3 + name.length);
        yield new Uint8Array(head);
        if (entry.kind === 'file') yield* content(join(from, entry.path), entry.size);
      }
      yield END;
    },
  };
}

/** Exactly `size` bytes: its header has said so already. */
function* content(path: string, size: number): Generator<Uint8Array> {
  const changed = () => new NectaryError('bad_request', `${path} changed while it was read: try again`, { details: { path } });
  // Measured as a file: a link put in its place since then is not followed to what it names.
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    throw changed();
  }
  let left = size;
  try {
    for (const piece of readPieces(fd)) {
      left -= piece.length;
      if (left < 0) throw changed();
      yield piece;
    }
  } finally {
    closeSync(fd);
  }
  if (left !== 0) throw changed();
}
