// The folders that jobs ask to find again, on a real disk and a clock that the test moves.

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { bytesSaid, isCachePlace, JobCaches } from '../../src/donor/index.ts';
import { newKeyPair, SeededRandom, VirtualClock } from '../../src/testkit/index.ts';

const keys = new SeededRandom(7301);
const mine = newKeyPair(keys).id;
const theirs = newKeyPair(keys).id;
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function caches(maxBytes = 10_000_000) {
  const root = join(mkdtempSync(join(tmpdir(), 'nectary-kept-')), 'kept');
  dirs.push(join(root, '..'));
  const clock = new VirtualClock();
  let max = maxBytes;
  return { root, clock, kept: new JobCaches({ root, clock, maxBytes: () => max }), most: (bytes: number) => (max = bytes) };
}

const fill = (dir: string, bytes: number, name = 'file') => writeFileSync(join(dir, name), Buffer.alloc(bytes, 1));

describe('the folders a job asks to find again', () => {
  it('is new the first time, and the next job of the project finds what the first left, measured', async () => {
    const { kept } = caches();
    const first = kept.take(mine, 'gradle')!;
    expect(first.before).toBeNull();
    fill(first.src, 200_000);
    await kept.release(mine, ['gradle']);
    const second = kept.take(mine, 'gradle')!;
    expect(second.src).toBe(first.src);
    expect(second.before).toBeGreaterThanOrEqual(200_000);
    expect(readdirSync(second.src)).toEqual(['file']);
  });

  it('gives each project its own under the same name, and each name its own', () => {
    const { kept } = caches();
    const places = [kept.take(mine, 'gradle')!.src, kept.take(theirs, 'gradle')!.src, kept.take(mine, 'npm')!.src];
    expect(new Set(places).size).toBe(3);
    // Nothing of a key is in a path: only what tells one project from another.
    expect(places.join()).not.toContain(mine);
  });

  it('lets go of those used longest ago when all are too much, and never of one a job has', async () => {
    const { kept, clock } = caches(500_000);
    for (const name of ['old', 'middle', 'new']) {
      fill(kept.take(mine, name)!.src, 200_000);
      clock.advance(1_000);
      await kept.release(mine, [name]);
    }
    expect([kept.take(mine, 'old')!.before, kept.take(mine, 'middle')!.before, kept.take(mine, 'new')!.before]).toEqual([null, expect.any(Number), expect.any(Number)]);
    await kept.release(mine, ['old', 'middle', 'new']);

    // One that a job holds stays, though it is the oldest: the next one goes in its place.
    const { kept: other, clock: time } = caches(250_000);
    const held = other.take(mine, 'held')!;
    fill(held.src, 200_000);
    time.advance(1_000);
    fill(other.take(mine, 'ends')!.src, 200_000);
    await other.release(mine, ['ends']);
    expect([existsSync(held.src), other.take(mine, 'ends')!.before]).toEqual([true, null]);
  });

  it('one alone that is over the most is not kept', async () => {
    const { kept } = caches(100_000);
    const { src } = kept.take(mine, 'large')!;
    fill(src, 300_000);
    await kept.release(mine, ['large']);
    expect(existsSync(src)).toBe(false);
  });

  it('released twice, or without having been taken, changes nothing', async () => {
    const { kept } = caches();
    fill(kept.take(mine, 'npm')!.src, 50_000);
    await kept.release(mine, ['npm']);
    await kept.release(mine, ['npm']);
    await kept.release(mine, ['never']);
    expect(kept.take(mine, 'npm')!.before).toBeGreaterThanOrEqual(50_000);
  });

  it('keeps none when its owner says 0, and takes no name that is not one', () => {
    const { kept, most } = caches();
    for (const name of ['../x', 'A', '', 'a/b']) expect(kept.take(mine, name), name).toBeNull();
    most(0);
    expect([kept.keeps, kept.take(mine, 'gradle')]).toEqual([false, null]);
  });

  it('counts a link as a link, and measures again what its index lost', async () => {
    const { kept, root } = caches();
    const { src } = kept.take(mine, 'links')!;
    const outside = join(root, '..', 'outside');
    mkdirSync(outside);
    fill(outside, 5_000_000);
    symlinkSync(outside, join(src, 'away'));
    await kept.release(mine, ['links']);
    expect(kept.take(mine, 'links')!.before).toBeLessThan(100_000);
    await kept.release(mine, ['links']);

    fill(kept.take(mine, 'npm')!.src, 80_000);
    await kept.release(mine, ['npm']);
    writeFileSync(join(root, 'index.json'), 'not what it wrote');
    await kept.release(mine, ['links']);
    expect(JSON.parse(readFileSync(join(root, 'index.json'), 'utf8'))).toMatchObject(Object.fromEntries([[kept.take(mine, 'npm')!.src.slice(root.length + 1), { bytes: expect.any(Number) }]]));
    expect(kept.take(mine, 'npm')!.before).toBeGreaterThanOrEqual(80_000);
  });

  it('takes for a place only a path that is one thing in a command', () => {
    for (const path of ['/job/home/.gradle', '/root/.m2', '/cache', '/a/b-c_d/e.f']) expect(isCachePlace(path), path).toBe(true);
    for (const path of ['/a,readonly', '/a b', '/a/../b', 'relative', '/', '', '/a//b', '/a/', '/a=b', '/a:b', '/a\nb', '/é']) expect(isCachePlace(path), path).toBe(false);
    expect([bytesSaid(900), bytesSaid(5 * 1024 ** 2), bytesSaid(1.5 * 1024 ** 3)]).toEqual(['1 kB', '5 MB', '1.5 GB']);
  });
});
