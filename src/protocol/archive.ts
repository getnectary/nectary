// A folder as one blob: each file with its path, its content and whether it may be run, and each
// folder, in one fixed order, so the same folder always gives the same bytes and the same hash.
// It holds nothing else: no link, no owner, no date. Nothing is compressed, so what it unpacks to
// is never larger than the archive itself.
//
//   "NECTARY-ARCHIVE 1\n"
//   for each entry:
//     kind         1 byte: 1 a file, 2 a file that may be run, 3 a folder
//     path length  2 bytes, big endian
//     path         UTF-8, a safe relative path
//     for a file:  size, 8 bytes, big endian; then the content
//   0              1 byte, and nothing after it
//
// Entries go by path in the order of its UTF-8 bytes, each path once, and no path goes through a
// file. A reader takes an archive whole or not at all: anything else than the above is refused.

import { fromUtf8, utf8 } from './bytes.ts';
import { NectaryError } from './errors.ts';
import { MAX_ARCHIVE_ENTRIES } from './limits.ts';
import { isSafeRelativePath } from './messages.ts';

export type ArchiveEntry =
  | { kind: 'folder'; path: string }
  | { kind: 'file'; path: string; executable: boolean; bytes: Uint8Array };

const MAGIC = utf8('NECTARY-ARCHIVE 1\n');
const END = 0;
const FILE = 1;
const RUNNABLE = 2;
const FOLDER = 3;

function refuse(why: string): never {
  throw new NectaryError('bad_request', `not a valid archive: ${why}`);
}

/** Refuses a path used twice and one that goes through a file. `paths` are in archive order. */
function checkTree(entries: readonly ArchiveEntry[]): void {
  if (entries.length > MAX_ARCHIVE_ENTRIES) refuse(`it has over ${MAX_ARCHIVE_ENTRIES} entries`);
  const files = new Set<string>();
  for (const entry of entries) {
    const parts = entry.path.split('/');
    for (let depth = 1; depth < parts.length; depth += 1) {
      if (files.has(parts.slice(0, depth).join('/'))) refuse(`${entry.path} goes through a file`);
    }
    if (entry.kind === 'file') files.add(entry.path);
  }
}

/** The archive of these entries, whatever order they come in. Throws `bad_request` on a path that is not safe, used twice or under a file. */
export function packArchive(entries: readonly ArchiveEntry[]): Uint8Array {
  const named = entries.map((entry) => {
    if (!isSafeRelativePath(entry.path)) refuse(`${JSON.stringify(entry.path)} is not a safe relative path`);
    return { entry, name: utf8(entry.path) };
  });
  named.sort((a, b) => Buffer.compare(a.name, b.name));
  named.forEach((current, index) => {
    if (index > 0 && Buffer.compare(named[index - 1]!.name, current.name) === 0) refuse(`${current.entry.path} is there twice`);
  });
  checkTree(named.map(({ entry }) => entry));

  const parts: Uint8Array[] = [MAGIC];
  for (const { entry, name } of named) {
    const head = new DataView(new ArrayBuffer(entry.kind === 'file' ? 11 : 3));
    head.setUint8(0, entry.kind === 'folder' ? FOLDER : entry.executable ? RUNNABLE : FILE);
    head.setUint16(1, name.length);
    if (entry.kind === 'file') head.setBigUint64(3, BigInt(entry.bytes.length));
    parts.push(new Uint8Array(head.buffer, 0, 3), name);
    if (entry.kind === 'file') parts.push(new Uint8Array(head.buffer, 3, 8), entry.bytes);
  }
  parts.push(Uint8Array.of(END));
  // Not spread into a call: a folder may have more parts than a call takes arguments.
  return new Uint8Array(Buffer.concat(parts));
}

/**
 * The entries of an archive, in its order. A file's bytes are a view of `bytes`, not a copy.
 * Throws `bad_request`, saying why, on anything `packArchive` would not have made.
 */
export function readArchive(bytes: Uint8Array): ArchiveEntry[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < MAGIC.length || Buffer.compare(bytes.subarray(0, MAGIC.length), MAGIC) !== 0) refuse('it does not start as one');
  const entries: ArchiveEntry[] = [];
  let at = MAGIC.length;
  let last: Uint8Array | null = null;
  const need = (count: number): void => {
    if (count > bytes.length - at) refuse('it is cut short');
  };
  for (;;) {
    need(1);
    const kind = view.getUint8(at);
    at += 1;
    if (kind === END) break;
    if (kind !== FILE && kind !== RUNNABLE && kind !== FOLDER) refuse(`an entry of a kind it does not have (${kind})`);
    if (entries.length >= MAX_ARCHIVE_ENTRIES) refuse(`it has over ${MAX_ARCHIVE_ENTRIES} entries`);
    need(2);
    const length = view.getUint16(at);
    at += 2;
    need(length);
    const name = bytes.subarray(at, at + length);
    at += length;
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
    if (kind === FOLDER) {
      entries.push({ kind: 'folder', path });
      continue;
    }
    need(8);
    const size = view.getBigUint64(at);
    at += 8;
    if (size > BigInt(bytes.length - at)) refuse('it is cut short');
    const end = at + Number(size);
    entries.push({ kind: 'file', path, executable: kind === RUNNABLE, bytes: bytes.subarray(at, end) });
    at = end;
  }
  if (at !== bytes.length) refuse('it goes on after its end');
  checkTree(entries);
  return entries;
}
