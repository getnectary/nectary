import { describe, expect, it } from 'vitest';
import { MAX_ARCHIVE_ENTRIES, NectaryError, concatBytes, packArchive, readArchive, sha256Hex, utf8, type ArchiveEntry } from '../../src/protocol/index.ts';

const file = (path: string, text = '', executable = false): ArchiveEntry => ({ kind: 'file', path, executable, bytes: utf8(text) });
const folder = (path: string): ArchiveEntry => ({ kind: 'folder', path });

const TREE: ArchiveEntry[] = [
  file('gradlew', '#!/bin/sh\necho build\n', true),
  file('src/main.txt', 'main'),
  file('src/deep/ñandú 🐦.txt', 'bird'),
  file('empty.txt'),
  folder('src'),
  folder('nothing/in/here'),
];

function why(action: () => unknown): string {
  try {
    action();
  } catch (error) {
    if (error instanceof NectaryError && error.code === 'bad_request') return error.message;
    throw error;
  }
  return 'no error';
}

/** An archive written by hand, entry by entry, as given: `packArchive` would refuse or reorder most of these. */
function raw(entries: Array<{ kind: number; path: string | Uint8Array; bytes?: Uint8Array; size?: bigint }>, tail: Uint8Array = Uint8Array.of(0)): Uint8Array {
  const parts: Uint8Array[] = [utf8('NECTARY-ARCHIVE 1\n')];
  for (const entry of entries) {
    const name = typeof entry.path === 'string' ? utf8(entry.path) : entry.path;
    const head = new DataView(new ArrayBuffer(3));
    head.setUint8(0, entry.kind);
    head.setUint16(1, name.length);
    parts.push(new Uint8Array(head.buffer), name);
    if (entry.bytes !== undefined) {
      const size = new DataView(new ArrayBuffer(8));
      size.setBigUint64(0, entry.size ?? BigInt(entry.bytes.length));
      parts.push(new Uint8Array(size.buffer), entry.bytes);
    }
  }
  return new Uint8Array(Buffer.concat([...parts, tail]));
}

describe('an archive', () => {
  it('goes round: every file with its path, its bytes and whether it may be run, and every folder', () => {
    const read = readArchive(packArchive(TREE));
    expect(read).toHaveLength(TREE.length);
    for (const entry of TREE) expect(read).toContainEqual(entry);
    expect(readArchive(packArchive([]))).toEqual([]);
  });

  it('is the same bytes for the same folder, whatever order its entries come in', () => {
    const packed = packArchive(TREE);
    expect(packArchive([...TREE].reverse())).toEqual(packed);
    expect(sha256Hex(packArchive([TREE[3]!, TREE[0]!, TREE[5]!, TREE[2]!, TREE[4]!, TREE[1]!]))).toBe(sha256Hex(packed));
    // And other bytes when one file may be run and before it could not.
    expect(sha256Hex(packArchive([file('gradlew', '#!/bin/sh\necho build\n'), ...TREE.slice(1)]))).not.toBe(sha256Hex(packed));
  });

  it('is never smaller than what it unpacks to', () => {
    const packed = packArchive(TREE);
    const content = TREE.reduce((sum, entry) => sum + (entry.kind === 'file' ? entry.bytes.length : 0), 0);
    expect(packed.length).toBeGreaterThan(content);
  });

  it('is not made with a path that leaves the folder, a path twice, or a path through a file', () => {
    for (const path of ['../up', '/etc/passwd', 'a/../b', 'a//b', '', 'a\\b', 'a\u0000b', '.']) expect(why(() => packArchive([file(path)]))).toMatch(/not a safe relative path/);
    expect(why(() => packArchive([file('a', '1'), file('a', '2')]))).toMatch(/twice/);
    expect(why(() => packArchive([file('a'), folder('a')]))).toMatch(/twice/);
    expect(why(() => packArchive([file('a/b'), file('a-b'), file('a')]))).toMatch(/goes through a file/);
    expect(why(() => packArchive([folder('a/b/c'), file('a/b')]))).toMatch(/goes through a file/);
  });

  it('is refused whole when it is not what packArchive makes', () => {
    const one = utf8('1');
    const cases: Array<[RegExp, Uint8Array]> = [
      [/does not start as one/, utf8('')],
      [/does not start as one/, utf8('NECTARY-ARCHIVE 2\n\u0000')],
      [/does not start as one/, concatBytes(utf8('PK\u0003\u0004'), new Uint8Array(64))],
      [/cut short/, raw([], new Uint8Array(0))],
      [/cut short/, raw([{ kind: 1, path: 'a', bytes: one }], new Uint8Array(0))],
      [/cut short/, raw([{ kind: 1, path: 'a', bytes: one, size: 2n }], new Uint8Array(0))],
      [/cut short/, raw([{ kind: 1, path: 'a', bytes: one, size: 2n ** 63n }])],
      [/goes on after its end/, raw([{ kind: 1, path: 'a', bytes: one }], Uint8Array.of(0, 0))],
      [/kind it does not have/, raw([{ kind: 4, path: 'a' }])],
      [/kind it does not have/, raw([{ kind: 0x32, path: 'a' }])],
      [/not a safe relative path/, raw([{ kind: 1, path: '../a', bytes: one }])],
      [/not a safe relative path/, raw([{ kind: 1, path: '/a', bytes: one }])],
      [/not a safe relative path/, raw([{ kind: 3, path: 'a/./b' }])],
      [/not a safe relative path/, raw([{ kind: 3, path: '' }])],
      [/not UTF-8/, raw([{ kind: 3, path: Uint8Array.of(0x61, 0xff) }])],
      // A mark a decoder drops: it must not read as the plain `a` that follows.
      [/not a safe relative path/, raw([{ kind: 3, path: Uint8Array.of(0xef, 0xbb, 0xbf, 0x61) }])],
      [/out of order or there twice/, raw([{ kind: 1, path: 'b', bytes: one }, { kind: 1, path: 'a', bytes: one }])],
      [/out of order or there twice/, raw([{ kind: 1, path: 'a', bytes: one }, { kind: 3, path: 'a' }])],
      [/goes through a file/, raw([{ kind: 1, path: 'a', bytes: one }, { kind: 1, path: 'a/b', bytes: one }])],
      [/goes through a file/, raw([{ kind: 2, path: 'a', bytes: one }, { kind: 1, path: 'a-b', bytes: one }, { kind: 3, path: 'a/b/c' }])],
    ];
    for (const [expected, bytes] of cases) expect(why(() => readArchive(bytes))).toMatch(expected);
    // The same writer makes one that is read: the cases above fail for what they say, not for how they are written.
    expect(readArchive(raw([{ kind: 2, path: 'a', bytes: one }, { kind: 3, path: 'b' }]))).toEqual([file('a', '1', true), folder('b')]);
  });

  it('is refused when one byte of it changes its shape, and never read past its end', () => {
    const packed = packArchive(TREE);
    for (let cut = 0; cut < packed.length; cut += 1) expect(why(() => readArchive(packed.subarray(0, cut)))).not.toBe('no error');
    // Inside a larger buffer, as a blob opened in place would be: only its own bytes are read.
    const within = concatBytes(utf8('before'), packed, utf8('after'));
    expect(readArchive(within.subarray(6, 6 + packed.length))).toEqual(readArchive(packed));
  });

  it('holds at most a fixed number of entries, to make or to read', () => {
    const many = Array.from({ length: MAX_ARCHIVE_ENTRIES + 1 }, (_, index) => folder(`d${String(index).padStart(6, '0')}`));
    expect(why(() => packArchive(many))).toMatch(/over 100000 entries/);
    expect(readArchive(packArchive(many.slice(1)))).toHaveLength(MAX_ARCHIVE_ENTRIES);
    expect(why(() => readArchive(raw(many.map((entry) => ({ kind: 3, path: entry.path })))))).toMatch(/over 100000 entries/);
  });
});
