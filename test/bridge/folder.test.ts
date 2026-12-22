import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DirJournal, folderBody, MemoryJournal, sealDraft, sealInput, type FolderEntry } from '../../src/bridge/index.ts';
import { fileBody, joined, PIECE_BYTES, type Body } from '../../src/node/index.ts';
import { packArchive, utf8 } from '../../src/protocol/index.ts';
import { project } from './world.ts';

const made: string[] = [];
afterEach(() => made.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nectary-folder-'));
  made.push(dir);
  return dir;
}

const big = new Uint8Array(2 * PIECE_BYTES + 3).fill(7);

describe('a folder read as it is sent', () => {
  it('is byte for byte what packArchive makes of the same folder', () => {
    const dir = tempDir();
    mkdirSync(join(dir, 'src', 'ñ'), { recursive: true });
    mkdirSync(join(dir, 'empty'));
    const files = { 'run.sh': utf8('#!/bin/sh\n'), 'src/big': big, 'src/ñ/a': utf8('a'), 'src-b': utf8(''), 'src/none': utf8('') };
    for (const [path, bytes] of Object.entries(files)) writeFileSync(join(dir, path), bytes);
    chmodSync(join(dir, 'run.sh'), 0o755);
    const folders = ['src', 'empty', 'src/ñ'].map((path) => ({ kind: 'folder' as const, path }));
    const named = Object.entries(files).map(([path, bytes]) => ({ kind: 'file' as const, path, executable: path === 'run.sh', bytes }));
    const entries: FolderEntry[] = [...named.map(({ bytes, ...entry }) => ({ ...entry, size: bytes.length })), ...folders];
    const body = folderBody(dir, entries);
    const packed = packArchive([...named, ...folders]);
    expect(Buffer.compare(joined(body), packed)).toBe(0);
    expect(body.size).toBe(packed.length);
  });

  it('does not follow a link that took the place of a file since it was measured', () => {
    const dir = tempDir();
    const outside = tempDir();
    writeFileSync(join(outside, 'key'), 'four');
    symlinkSync(join(outside, 'key'), join(dir, 'a'));
    expect(() => joined(folderBody(dir, [{ kind: 'file', path: 'a', executable: false, size: 4 }]))).toThrow(/changed while it was read/);
  });

  it('is refused when a file of it grew or shrank since it was measured', () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'a'), 'four');
    for (const size of [3, 5]) {
      expect(() => joined(folderBody(dir, [{ kind: 'file', path: 'a', executable: false, size }]))).toThrow(/changed while it was read/);
    }
  });
});

describe('an input sealed through drafts', () => {
  it('is the same blob as one sealed in memory, and leaves no draft behind', () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'big'), big);
    const journal = new DirJournal(join(dir, 'journal'));
    const whole = sealInput(project.secrets, big);
    for (const [body, newBlob] of [[fileBody(join(dir, 'big')), () => journal.newBlob()], [big, () => new MemoryJournal().newBlob()]] as const) {
      const { sealed, ...said } = sealDraft(project.secrets, body, newBlob);
      expect(said).toEqual({ sha256: whole.sha256, size: big.length, ref: whole.ref });
      expect(Buffer.compare(joined(sealed.keep()), whole.sealed)).toBe(0);
    }
    expect(readdirSync(join(dir, 'journal', 'blobs'))).toEqual([whole.ref.stored]);
  });

  it('reads its source once: one that changes from a reading to the next is never sealed under two contents', () => {
    let readings = 0;
    const shifting: Body = { size: 1, read: () => [utf8(String((readings += 1)))] };
    const { sealed, sha256 } = sealDraft(project.secrets, shifting, () => new MemoryJournal().newBlob());
    expect(readings).toBe(1);
    expect(joined(sealed.body())).toEqual(sealInput(project.secrets, utf8('1')).sealed);
    expect(sha256).toBe(sealInput(project.secrets, utf8('1')).sha256);
  });

  it('leaves nothing when its source cannot be read to the end', () => {
    const dir = tempDir();
    const journal = new DirJournal(dir);
    const broken: Body = {
      size: 2,
      *read() {
        yield utf8('1');
        throw new Error('gone');
      },
    };
    expect(() => sealDraft(project.secrets, broken, () => journal.newBlob())).toThrow('gone');
    expect(readdirSync(join(dir, 'blobs'))).toEqual([]);
  });
});

describe('drafts in a journal', () => {
  it('of a bridge that is gone are cleared at start; those of a live one stay, also through a close of another job', () => {
    const dir = tempDir();
    const journal = new DirJournal(dir);
    const draft = journal.newBlob();
    draft.write(utf8('half'));
    // No process has this pid: it is over what any system gives.
    const left = join(dir, 'blobs', '.draft-999999999-1');
    writeFileSync(left, 'from before');
    const other = new DirJournal(dir);
    other.dropBlobs(new Set());
    expect(existsSync(left)).toBe(false);
    expect(readdirSync(join(dir, 'blobs'))).toHaveLength(1);
    const sha256 = draft.finish();
    draft.keep();
    draft.drop();
    expect(joined(other.getBlob(sha256)!)).toEqual(utf8('half'));
  });
});
