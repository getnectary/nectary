// The limits on public images a project names, with a docker made of a few maps: what is on the disk, what a
// registry holds, and what each call answers. No process, no real clock.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { fullImageName, GuestImages, type DockerCall, type Policy, type Ran } from '../../src/donor/index.ts';
import { T0, VirtualClock } from '../../src/testkit/index.ts';

const named = (name: string, digit: string): string => `${name}@sha256:${digit.repeat(64)}`;
const GCC = named('gcc', 'a');
const GCC_LONG = named('docker.io/library/gcc', 'a');

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Stock {
  /** Size on the disk as docker lists it; null: docker does not say. */
  disk: number | null;
  /** A pull of it does not end until the test says. */
  slow?: boolean;
  /** A pull of it fails with this text. */
  fails?: string;
}

function setUp(registry: Record<string, Stock>, policy: Partial<Policy> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'nectary-guest-'));
  dirs.push(dir);
  const file = join(dir, 'guest-images.json');
  const clock = new VirtualClock(T0);
  const here = new Set<string>();
  const calls: string[][] = [];
  const limits: Array<number | undefined> = [];
  const logged: string[] = [];
  let free: number | null = null;
  let endSlow: (ran: Ran) => void = () => undefined;
  const digest = (image: string) => image.slice(image.indexOf('@') + 1);
  const stock = (image: string) => Object.entries(registry).find(([name]) => digest(name) === digest(image))?.[1];
  const ok = (stdout = ''): Ran => ({ code: 0, stdout, stderr: '' });
  const no = (stderr: string): Ran => ({ code: 1, stdout: '', stderr });
  const docker: DockerCall = async (args, _print, timeoutMs, killer) => {
    calls.push(args);
    const image = args.at(-1)!;
    const [one, two] = args;
    if (one === 'image' && two === 'inspect') {
      if (!here.has(digest(image))) return no('No such image');
      if (args.includes('{{json .Config.Volumes}}')) return ok('null');
      if (args.includes('{{.Size}}')) return ok('');
      return ok('sha256:id');
    }
    if (one === 'manifest') return no('no answer');
    if (one === 'pull') {
      limits.push(timeoutMs);
      const known = stock(image);
      if (known === undefined) return no('not found');
      if (known.fails !== undefined) return no(known.fails);
      if (known.slow === true) {
        const ran = await new Promise<Ran>((resolve) => {
          endSlow = resolve;
          killer?.(() => resolve({ code: -1, stdout: '', stderr: 'killed' }));
        });
        if (ran.code !== 0) return ran;
      }
      here.add(digest(image));
      return ok();
    }
    if (one === 'images') {
      return ok(
        [...here]
          .flatMap((each) => {
            const disk = Object.entries(registry).find(([name]) => digest(name) === each)?.[1].disk;
            return disk === null || disk === undefined ? [] : [`${each} ${disk}B`];
          })
          .join('\n'),
      );
    }
    if (one === 'image' && two === 'rm') {
      return here.delete(digest(image)) ? ok() : no('No such image');
    }
    return no(`not played: ${args.join(' ')}`);
  };
  const full: Policy = { projects: {}, adapters: [], images: [], resources: { cpu: 1, memory_mb: 1 }, egress: [], max_wall_s: 1, max_out_bytes: 1, slots: 2, max_image_bytes: 1000, image_cache_bytes: 5000, ...policy } as Policy;
  const guests = () => new GuestImages({ file, clock, docker, policy: () => full, freeBytes: () => free, log: (line) => logged.push(line) });
  const said: string[] = [];
  const take = (images: GuestImages, image: string) => images.take(image, docker, (line) => said.push(line));
  const noted = () => JSON.parse(readFileSync(file, 'utf8')) as Record<string, { bytes: number; measured: boolean }>;
  return { file, clock, here, calls, limits, logged, said, guests, take, noted, digest, setFree: (bytes: number | null) => (free = bytes), endSlow: () => endSlow({ code: 0, stdout: '', stderr: '' }) };
}

describe('a guest image is measured before it counts as allowed', () => {
  it('one only noted, by a donor that died after the pull, is measured at its next use and refused over the limit', async () => {
    const s = setUp({ [GCC]: { disk: 4000 } });
    // What the donor of before left: the note written before the pull, and the image, whole.
    writeFileSync(s.file, JSON.stringify({ [GCC]: { used_ms: 1, bytes: 0 } }));
    s.here.add(s.digest(GCC));
    const guests = s.guests();
    expect(await s.take(guests, GCC)).toEqual({ kind: 'refused', why: `${GCC} takes 4000 bytes and this worker takes images of at most 1000` });
    await guests.release(GCC);
    expect(s.here.size).toBe(0);
    expect(s.noted()).toEqual({});
  });

  it('two jobs that take at once an image over the limit are both refused, and it is gone when the last lets go', async () => {
    const s = setUp({ [GCC]: { disk: 4000 } });
    const guests = s.guests();
    const [first, second] = await Promise.all([s.take(guests, GCC), s.take(guests, GCC)]);
    expect(first.kind).toBe('refused');
    expect(second).toEqual(first);
    expect(s.calls.filter(([one]) => one === 'pull')).toHaveLength(1);
    await guests.release(GCC);
    expect(s.here.size).toBe(1);
    await guests.release(GCC);
    expect(s.here.size).toBe(0);
    expect(s.noted()).toEqual({});
  });

  it('one whose size docker does not say is refused, not counted as nothing', async () => {
    const s = setUp({ [GCC]: { disk: null } });
    const guests = s.guests();
    expect(await s.take(guests, GCC)).toEqual({ kind: 'refused', why: `this worker could not measure ${GCC} on its disk, so it does not run it` });
    await guests.release(GCC);
    expect(s.here.size).toBe(0);
  });

  it('one that fits is noted with its size, measured, and the second job to take it pulls nothing', async () => {
    const s = setUp({ [GCC]: { disk: 700 } });
    const guests = s.guests();
    expect(await s.take(guests, GCC)).toEqual({ kind: 'ready', volumes: [] });
    expect(s.noted()).toEqual({ [fullImageName(GCC)]: { used_ms: T0, bytes: 700, measured: true } });
    expect(await s.take(guests, GCC)).toEqual({ kind: 'ready', volumes: [] });
    expect(s.calls.filter(([one]) => one === 'pull')).toHaveLength(1);
  });

  it('the same image under its short and its full name is one image: pulled once, counted once', async () => {
    expect(fullImageName(GCC)).toBe(GCC_LONG);
    expect(fullImageName(named('ghcr.io/someone/gcc', 'b'))).toBe(named('ghcr.io/someone/gcc', 'b'));
    expect(fullImageName(named('someone/gcc', 'b'))).toBe(named('docker.io/someone/gcc', 'b'));
    expect(fullImageName(named('index.docker.io/library/gcc', 'a'))).toBe(GCC_LONG);
    const s = setUp({ [GCC]: { disk: 700 } });
    const guests = s.guests();
    await s.take(guests, GCC);
    await s.take(guests, GCC_LONG);
    expect(s.calls.filter(([one]) => one === 'pull')).toHaveLength(1);
    expect(Object.keys(s.noted())).toEqual([GCC_LONG]);
    // Held under both names: the cache does not remove it while either job has it.
    await guests.release(GCC);
    await guests.release(GCC_LONG);
    expect(s.here.size).toBe(1);
  });
});

describe('a pull has its limits', () => {
  it('is not begun with less free than the floor, and is stopped when the disk goes under it on the way', async () => {
    const s = setUp({ [GCC]: { disk: 700, slow: true } }, { min_free_bytes: 500 });
    const guests = s.guests();
    s.setFree(400);
    const why = `this worker keeps 500 bytes of its disk free, and pulling ${GCC} would go under that`;
    expect(await s.take(guests, GCC)).toEqual({ kind: 'refused', why });
    expect(s.calls.filter(([one]) => one === 'pull')).toHaveLength(0);
    await guests.release(GCC);

    s.setFree(9000);
    const taking = s.take(guests, GCC);
    await s.clock.advanceAsync(6_000);
    s.setFree(300);
    await s.clock.advanceAsync(6_000);
    expect(await taking).toEqual({ kind: 'refused', why });
    expect(s.here.size).toBe(0);
    await guests.release(GCC);
    expect(s.noted()).toEqual({});
  });

  it('has a time of its own, from the policy', async () => {
    const s = setUp({ [GCC]: { disk: 700 } }, { max_pull_s: 90 });
    await s.take(s.guests(), GCC);
    expect(s.limits).toEqual([90_000]);
  });

  it('a disk this machine cannot measure stops no pull', async () => {
    const s = setUp({ [GCC]: { disk: 700 } }, { min_free_bytes: 500 });
    s.setFree(null);
    expect((await s.take(s.guests(), GCC)).kind).toBe('ready');
  });

  it("what docker said when a pull failed stays in the donor's log: the project gets the donor's own words", async () => {
    const s = setUp({ [GCC]: { disk: 700, fails: 'unauthorized: token eyJhbGciOi for user owner@example.org' } });
    const guests = s.guests();
    expect(await s.take(guests, GCC)).toEqual({ kind: 'failed', why: `the worker could not pull ${GCC}; its own log says why` });
    expect(s.logged).toEqual([`docker could not pull ${GCC}: unauthorized: token eyJhbGciOi for user owner@example.org`]);
    await guests.release(GCC);
    expect(s.noted()).toEqual({});
  });
});
