// The reader that unpacks an archive as it comes from a file refuses what `readArchive` refuses, for
// the same reason: the cases are those of test/protocol/archive.test.ts.

import { lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { unpackArchive } from '../../src/worker/index.ts';
import type { Pieces } from '../../src/node/index.ts';
import { concatBytes, NectaryError, packArchive, readArchive, utf8, type ArchiveEntry } from '../../src/protocol/index.ts';

const made: string[] = [];
afterEach(() => made.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));
function folderToFill(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nectary-arc-'));
  made.push(dir);
  return dir;
}

const TREE: ArchiveEntry[] = [
  { kind: 'file', path: 'gradlew', executable: true, bytes: utf8('#!/bin/sh\necho build\n') },
  { kind: 'file', path: 'src/deep/ñandú 🐦.txt', executable: false, bytes: utf8('bird') },
  { kind: 'file', path: 'empty.txt', executable: false, bytes: utf8('') },
  { kind: 'folder', path: 'src' },
  { kind: 'folder', path: 'nothing/in/here' },
];

/** In pieces of `size` bytes, so that every field is cut at some point. */
function inPieces(bytes: Uint8Array, size: number): Pieces {
  return {
    size: bytes.length,
    *read() {
      for (let at = 0; at < bytes.length; at += size) yield bytes.subarray(at, at + size);
    },
  };
}

async function why(bytes: Uint8Array): Promise<string> {
  try {
    await unpackArchive(inPieces(bytes, 5), bytes.length, folderToFill());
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

describe('an archive unpacked from a file', () => {
  it('puts every file and folder in place, with its bytes and its executable bit, whatever pieces it comes in', async () => {
    const packed = packArchive(TREE);
    for (const size of [1, 2, 7, 64, packed.length]) {
      const dir = folderToFill();
      await unpackArchive(inPieces(packed, size), packed.length, dir);
      for (const entry of TREE) {
        const info = lstatSync(join(dir, entry.path));
        expect(info.isDirectory()).toBe(entry.kind === 'folder');
        if (entry.kind !== 'file') continue;
        expect(new Uint8Array(readFileSync(join(dir, entry.path)))).toEqual(entry.bytes);
        expect(info.mode & 0o777).toBe(entry.executable ? 0o700 : 0o600);
      }
      expect(readdirSync(dir).sort()).toEqual(['empty.txt', 'gradlew', 'nothing', 'src']);
    }
  });

  it('is refused when it is not what packArchive makes, for the reason readArchive gives', async () => {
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
    for (const [expected, bytes] of cases) {
      expect(await why(bytes)).toMatch(expected);
      expect(() => readArchive(bytes)).toThrow(expected);
    }
  });

  it('is refused wherever it is cut', async () => {
    const packed = packArchive(TREE);
    for (let cut = 0; cut < packed.length; cut += 1) expect(await why(packed.subarray(0, cut))).not.toBe('no error');
  });

  it('is refused when its file is shorter than it was said to be', async () => {
    const packed = packArchive(TREE);
    await expect(unpackArchive(packed.subarray(0, 40), packed.length, folderToFill())).rejects.toThrow(/cut short/);
  });

  it('holds at most so many entries, and one with just as many is whole', async () => {
    const packed = packArchive(TREE);
    await unpackArchive(packed, packed.length, folderToFill(), TREE.length);
    await expect(unpackArchive(packed, packed.length, folderToFill(), TREE.length - 1)).rejects.toThrow(/over 4 entries/);
  });
});
