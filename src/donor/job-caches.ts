// Folders that a job asks to find again (`needs.caches`): what a build downloads and compiles once, such as the
// dependencies of a project, is there for the next job of the same project that names the same cache.
//
//   <root>/<project>/<name>/     mounted in the job's container at the path the job says
//   <root>/index.json            how much each takes and when it was last used
//
// A project has its own: a name that another project also uses is another folder, so nobody reads or spoils what is
// not theirs. Among the jobs of one project they are shared, also by two at once: a tool that keeps a cache is made for
// that, and a job that needs one to itself names it so.
//
// They are an aid and never a need. A donor may keep none, or have let one go since: the job then finds the folder
// empty, and must do with that. Past `maxBytes` together, the ones used longest ago go, never one a job has now.

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { lstat, opendir } from 'node:fs/promises';
import { join } from 'node:path';
import { sha256Hex, utf8, type KeyId } from '../protocol/index.ts';
import type { Clock } from '../ports.ts';

export const DEFAULT_JOB_CACHE_BYTES = 20 * 1024 ** 3;

/** Where a cache may be mounted: a path that is one thing only in the arguments of `docker`. */
const PLACE = /^\/[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;
const NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export const isCachePlace = (path: string): boolean => PLACE.test(path) && !path.split('/').includes('..');

export interface JobCachesOptions {
  /** The folder they are all in. */
  root: string;
  clock: Clock;
  /** Most bytes they take together, asked each time; 0: none is kept. */
  maxBytes: () => number;
}

interface Row {
  bytes: number;
  used_ms: number;
}

export interface TakenCache {
  /** The folder on this machine. */
  src: string;
  /** What it had when it was last measured; null: it is new. */
  before: number | null;
}

export class JobCaches {
  private readonly root: string;
  private readonly clock: Clock;
  private readonly maxBytes: () => number;
  /** How many jobs have each now. */
  private readonly held = new Map<string, number>();
  private last: Promise<void> = Promise.resolve();

  constructor(options: JobCachesOptions) {
    this.root = options.root;
    this.clock = options.clock;
    this.maxBytes = options.maxBytes;
  }

  get keeps(): boolean {
    return this.maxBytes() > 0;
  }

  /** The folder of that cache, held until `release`. Null when this donor keeps none. */
  take(project: KeyId, name: string): TakenCache | null {
    if (!this.keeps || !NAME.test(name)) return null;
    const id = idOf(project, name);
    const src = join(this.root, id);
    const before = existsSync(src) ? (this.index()[id]?.bytes ?? 0) : null;
    mkdirSync(src, { recursive: true, mode: 0o700 });
    this.held.set(id, (this.held.get(id) ?? 0) + 1);
    return { src, before };
  }

  /** The job is done with them: they are measured, and the ones used longest ago go if all together are too much. */
  release(project: KeyId, names: string[]): Promise<void> {
    const ids = names.map((name) => idOf(project, name));
    for (const id of ids) {
      const left = (this.held.get(id) ?? 1) - 1;
      if (left > 0) this.held.set(id, left);
      else this.held.delete(id);
    }
    // One after another: two that end at once would each write the index over the other's.
    this.last = this.last.then(() => this.settle(ids)).catch(() => undefined);
    return this.last;
  }

  /** Resolves once nothing is being measured. */
  idle(): Promise<void> {
    return this.last;
  }

  private async settle(used: string[]): Promise<void> {
    const index = this.index();
    const there = this.folders();
    for (const id of Object.keys(index)) if (!there.includes(id)) delete index[id];
    for (const id of there) {
      if (used.includes(id)) index[id] = { bytes: await sizeOf(join(this.root, id)), used_ms: this.clock.nowMs() };
      // One that the index lost: it is still what a job left, and counts.
      else if (index[id] === undefined) index[id] = { bytes: await sizeOf(join(this.root, id)), used_ms: 0 };
    }
    const oldestFirst = Object.entries(index).sort(([, one], [, other]) => one.used_ms - other.used_ms);
    let total = oldestFirst.reduce((sum, [, row]) => sum + row.bytes, 0);
    for (const [id, row] of oldestFirst) {
      if (total <= this.maxBytes()) break;
      if (this.held.has(id)) continue;
      rmSync(join(this.root, id), { recursive: true, force: true });
      delete index[id];
      total -= row.bytes;
    }
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    const coming = join(this.root, 'index.json.coming');
    writeFileSync(coming, `${JSON.stringify(index)}\n`, { mode: 0o600 });
    renameSync(coming, join(this.root, 'index.json'));
  }

  private index(): Record<string, Row> {
    try {
      const read: unknown = JSON.parse(readFileSync(join(this.root, 'index.json'), 'utf8'));
      if (typeof read !== 'object' || read === null) return {};
      return Object.fromEntries(Object.entries(read).filter(([, row]) => typeof (row as Row | null)?.bytes === 'number' && typeof (row as Row).used_ms === 'number')) as Record<string, Row>;
    } catch {
      // Not there, or not what this wrote: every folder is measured again when a job ends.
      return {};
    }
  }

  /** Every cache on the disk, as `<project>/<name>`. */
  private folders(): string[] {
    const inside = (dir: string): string[] => {
      try {
        return readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
      } catch {
        return [];
      }
    };
    return inside(this.root).flatMap((project) => inside(join(this.root, project)).map((name) => `${project}/${name}`));
  }
}

const idOf = (project: KeyId, name: string): string => `${sha256Hex(utf8(project)).slice(0, 32)}/${name}`;

/** What a folder takes on the disk. A link is counted as itself and never followed: a job may leave one to anywhere. */
async function sizeOf(path: string): Promise<number> {
  let total = 0;
  try {
    for await (const entry of await opendir(path)) {
      const one = join(path, entry.name);
      total += entry.isDirectory() ? await sizeOf(one) : (await lstat(one)).blocks * 512;
    }
  } catch {
    // Gone meanwhile, or closed to this user: what could be read is what is counted.
  }
  return total;
}

/** How much, for a line that a person reads. */
export function bytesSaid(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  if (bytes >= 1024 ** 2) return `${Math.round(bytes / 1024 ** 2)} MB`;
  return `${Math.ceil(bytes / 1024)} kB`;
}
