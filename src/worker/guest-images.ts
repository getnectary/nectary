// The public images queens name by themselves (`images: "any"` in the policy), on this machine: pulled when
// a job asks, within the sizes the owner sets, and the least used removed when they take too much.
//
// Only what was pulled here for such a job is ever removed: the file beside the cache says which those are.
// An image the owner had already, or lists in the policy, is the owner's.
//
// The images made here from a job's setup are kept the same way: counted with those pulled, and removed with them.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Clock } from '../ports.ts';
import { DEFAULT_IMAGE_CACHE_BYTES, DEFAULT_MAX_IMAGE_BYTES, DEFAULT_MAX_PULL_S, DEFAULT_MIN_FREE_BYTES, ownImages, type Policy } from './policy.ts';

export interface Ran {
  code: number;
  stdout: string;
  stderr: string;
}
/** `killer` is given a way to end the command before it ends by itself. */
export type DockerCall = (args: string[], print?: (chunk: string) => void, timeoutMs?: number, killer?: (kill: () => void) => void) => Promise<Ran>;

export type Taken =
  /** `volumes`: the folders the image declares as volumes. */
  | { kind: 'ready'; volumes: string[] }
  /** The owner's limits do not let it in. */
  | { kind: 'refused'; why: string }
  | { kind: 'failed'; why: string };

interface Pulled {
  used_ms: number;
  bytes: number;
  /**
   * Its size on this disk was read after the pull. Without it the image is only noted as pulled here (the
   * note is written before the pull, for a worker that dies in the middle): it weighs nothing yet and has
   * passed no limit, so it is measured before anything else.
   */
  measured: boolean;
}

/** How often the free disk is looked at while an image comes. */
const WATCH_MS = 5_000;

/**
 * One name for one image, however it was written: `gcc@sha256:…` and `docker.io/library/gcc@sha256:…` are the
 * same to docker, and must be the same in what this keeps and counts.
 */
export function fullImageName(image: string): string {
  const at = image.indexOf('@');
  const [name, digest] = at < 0 ? [image, ''] : [image.slice(0, at), image.slice(at)];
  const parts = name.split('/');
  const first = parts[0] ?? '';
  const hosted = parts.length > 1 && (first.includes('.') || first.includes(':') || first === 'localhost');
  const host = !hosted || first === 'index.docker.io' || first === 'registry-1.docker.io' ? 'docker.io' : first;
  const path = hosted ? parts.slice(1) : parts;
  return `${host}/${host === 'docker.io' && path.length === 1 ? 'library/' : ''}${path.join('/')}${digest}`;
}

/** How long a registry may take to say the size of an image: without it, the size is known once pulled. */
const ASK_MS = 30_000;

export class GuestImages {
  private readonly file: string;
  private readonly clock: Clock;
  /** Not tied to a run: what is removed goes on being removed when a job stops. */
  private readonly docker: DockerCall;
  private readonly policy: () => Policy;
  private readonly pulled: Map<string, Pulled>;
  private readonly uses = new Map<string, number>();
  private readonly removing = new Map<string, Promise<void>>();
  /** One job at a time gets each image here: the next finds it measured, or refused. */
  private readonly getting = new Map<string, Promise<unknown>>();
  /** Found over the limits while a job held it, and why: refused to all, and removed when the last lets go. */
  private readonly refused = new Map<string, string>();
  private readonly freeBytes: () => number | null;
  private readonly log: (line: string) => void;

  /**
   * `freeBytes`: what is free where docker keeps its images, or null when this cannot tell. `log` is told what
   * docker itself said when it failed: the worker's to read, not the queen's.
   */
  constructor(options: { file: string; clock: Clock; docker: DockerCall; policy: () => Policy; freeBytes?: () => number | null; log?: (line: string) => void }) {
    this.file = options.file;
    this.clock = options.clock;
    this.docker = options.docker;
    this.policy = options.policy;
    this.freeBytes = options.freeBytes ?? (() => null);
    this.log = options.log ?? (() => undefined);
    this.pulled = readPulled(this.file);
  }

  /** Puts the image on this machine and holds it until `release`, which must follow whatever the answer. */
  take(image: string, call: DockerCall, say: (line: string) => void): Promise<Taken> {
    const key = fullImageName(image);
    return this.held(key, () => this.get(image, key, call, say));
  }

  /**
   * An image made on this machine from a job's setup, under `tag`: held until `release`, which must follow whatever
   * the answer. `make` is called when it is not here, and says why when it could not make it.
   */
  made(tag: string, make: () => Promise<Taken | null>, call: DockerCall): Promise<Taken> {
    const key = fullImageName(tag);
    return this.held(key, () => this.build(tag, key, make, call));
  }

  private async build(tag: string, key: string, make: () => Promise<Taken | null>, call: DockerCall): Promise<Taken> {
    await this.removing.get(key);
    const known = this.refused.get(key);
    if (known !== undefined) return { kind: 'refused', why: known };
    const here = (await call(['image', 'inspect', '--format', '{{.Id}}', tag])).code === 0;
    if (here && this.pulled.get(key)?.measured === true) return { kind: 'ready', volumes: [] };
    if (!here) {
      // Before it is made: a worker that dies in the middle still knows the image is of its making.
      this.note(key, 0, false);
      const failed = await make();
      if (failed !== null) {
        this.forget(key);
        return failed;
      }
    }
    const max = this.policy().max_image_bytes ?? DEFAULT_MAX_IMAGE_BYTES;
    const said = (await this.docker(['image', 'inspect', '--format', '{{.Size}}', tag])).stdout.trim();
    const bytes = /^[1-9]\d*$/.test(said) ? Number(said) : null;
    const why = bytes === null ? 'this worker could not measure what the setup made on its disk, so it does not run in it' : bytes > max ? `what the setup makes takes ${bytes} bytes and this worker takes images of at most ${max}` : null;
    if (why !== null) {
      this.refused.set(key, why);
      return { kind: 'refused', why };
    }
    this.note(key, bytes!, true);
    await this.trim();
    return { kind: 'ready', volumes: [] };
  }

  /** One job at a time gets each image, and each that asks holds it. */
  private async held(key: string, get: () => Promise<Taken>): Promise<Taken> {
    this.uses.set(key, (this.uses.get(key) ?? 0) + 1);
    const before = this.getting.get(key) ?? Promise.resolve();
    const mine = before.then(get);
    const settled = mine.catch(() => undefined);
    this.getting.set(key, settled);
    try {
      return await mine;
    } finally {
      if (this.getting.get(key) === settled) this.getting.delete(key);
    }
  }

  private async get(image: string, key: string, call: DockerCall, say: (line: string) => void): Promise<Taken> {
    await this.removing.get(key);
    const policy = this.policy();
    const max = policy.max_image_bytes ?? DEFAULT_MAX_IMAGE_BYTES;
    const over = (bytes: number): string => `${image} takes ${bytes} bytes and this worker takes images of at most ${max}`;
    const known = this.refused.get(key);
    if (known !== undefined) return { kind: 'refused', why: known };
    const here = (await call(['image', 'inspect', '--format', '{{.Id}}', image])).code === 0;
    const noted = this.pulled.get(key);
    if (!here || noted?.measured !== true) {
      say(`nectary: pulling image ${image}\n`);
      if (!here) {
        const size = await registryBytes(image, call);
        if (size !== null && size > max) return { kind: 'refused', why: over(size) };
        // Before the pull: a worker that dies in the middle of it still knows whose image it is.
        this.note(key, 0, false);
      }
      // Also one that is here and was not pulled by this: it may be private to the owner, and only a registry says it is not.
      const pull = await this.pull(image, policy, call, say);
      if (pull !== null) {
        if (!here) this.forget(key);
        return pull;
      }
      // Pulled here, now or before a worker that died: measured, whichever. One the owner had is the owner's.
      if (!here || noted !== undefined) {
        const bytes = await this.bytesOf(image);
        // What a registry says is the packed size, as the image's author wrote it: only the disk says what it takes.
        const why = bytes === null ? `this worker could not measure ${image} on its disk, so it does not run it` : bytes > max ? over(bytes) : null;
        if (why !== null) {
          this.refused.set(key, why);
          return { kind: 'refused', why };
        }
        this.note(key, bytes!, true);
        await this.trim();
      }
    }
    const read = await call(['image', 'inspect', '--format', '{{json .Config.Volumes}}', image]);
    if (read.code !== 0) {
      this.log(`docker could not read the image ${image}: ${read.stderr.trim()}`);
      return { kind: 'failed', why: `the worker lost the image ${image}; its own log says how` };
    }
    const volumes = Object.keys((JSON.parse(read.stdout) as Record<string, unknown> | null) ?? {});
    const odd = volumes.find((path) => !/^\/[A-Za-z0-9._/-]+$/.test(path));
    if (odd !== undefined) return { kind: 'refused', why: `${image} declares a volume this worker cannot bound: ${JSON.stringify(odd)}` };
    return { kind: 'ready', volumes };
  }

  /**
   * Pulls, for no longer than the policy says and only while the disk keeps its floor free. Null when the
   * image came; else why not, in this worker's words: what docker printed goes to the worker's log.
   */
  private async pull(image: string, policy: Policy, call: DockerCall, say: (line: string) => void): Promise<Taken | null> {
    const floor = policy.min_free_bytes ?? DEFAULT_MIN_FREE_BYTES;
    const limitMs = (policy.max_pull_s ?? DEFAULT_MAX_PULL_S) * 1000;
    const low = (): boolean => {
      const free = this.freeBytes();
      return free !== null && free < floor;
    };
    const full: Taken = { kind: 'refused', why: `this worker keeps ${floor} bytes of its disk free, and pulling ${image} would go under that` };
    if (low()) return full;
    let kill: () => void = () => undefined;
    let stopped = false;
    let cancel: () => void = () => undefined;
    const watch = (): void => {
      cancel = this.clock.after(WATCH_MS, () => {
        if (!low()) return watch();
        stopped = true;
        kill();
      });
    };
    watch();
    const from = this.clock.nowMs();
    let pull: Ran;
    try {
      pull = await call(['pull', image], progress(image, say), limitMs, (end) => (kill = end));
    } finally {
      cancel();
    }
    if (stopped) return full;
    if (pull.code === 0) return null;
    this.log(`docker could not pull ${image}: ${pull.stderr.trim()}`);
    if (this.clock.nowMs() - from >= limitMs) return { kind: 'failed', why: `pulling ${image} took longer than the ${limitMs / 1000} s this worker gives a pull` };
    return { kind: 'failed', why: `the worker could not pull ${image}; its own log says why` };
  }

  async release(image: string): Promise<void> {
    const key = fullImageName(image);
    const left = (this.uses.get(key) ?? 1) - 1;
    if (left > 0) this.uses.set(key, left);
    else this.uses.delete(key);
    if (left <= 0 && this.refused.has(key)) {
      // Nobody holds it now: the image that passed a limit goes, and the next job that names it starts anew.
      this.refused.delete(key);
      if (this.pulled.has(key)) await this.remove(key);
      return;
    }
    const pulled = this.pulled.get(key);
    if (pulled === undefined) return;
    this.note(key, pulled.bytes, pulled.measured);
    // While it ran it could not be removed, and the limit may have been passed for it.
    await this.trim();
  }

  /** Removes the least used until the rest fit: never one a job holds, never one of the owner's lists. */
  private async trim(): Promise<void> {
    const policy = this.policy();
    const max = policy.image_cache_bytes ?? DEFAULT_IMAGE_CACHE_BYTES;
    const own = new Set(ownImages(policy).map(fullImageName));
    const guests = [...this.pulled].filter(([image]) => !own.has(image)).sort(([, a], [, b]) => a.used_ms - b.used_ms);
    let total = guests.reduce((sum, [, { bytes }]) => sum + bytes, 0);
    for (const [image, { bytes }] of guests) {
      if (total <= max) return;
      if (this.uses.has(image) || this.removing.has(image)) continue;
      total -= bytes;
      await this.remove(image);
    }
  }

  private remove(image: string): Promise<void> {
    const gone = (async () => {
      // Not forced: docker keeps one that a container of the owner's uses. It stays noted, for the next time.
      const ran = await this.docker(['image', 'rm', image]);
      if (ran.code === 0 || (await this.docker(['image', 'inspect', '--format', '{{.Id}}', image])).code !== 0) this.forget(image);
    })()
      .catch(() => undefined)
      .finally(() => this.removing.delete(image));
    this.removing.set(image, gone);
    return gone;
  }

  /** On this disk, as `docker images` says: `inspect` may count it as it travels, a third of that. Null when docker does not say. */
  private async bytesOf(image: string): Promise<number | null> {
    const digest = image.slice(image.indexOf('@') + 1);
    const listed = await this.docker(['images', '--no-trunc', '--digests', '--format', '{{.Digest}} {{.Size}}']);
    const line = listed.stdout.split('\n').find((each) => each.startsWith(`${digest} `));
    const bytes = line === undefined ? null : bytesIn(line.slice(digest.length + 1));
    if (bytes !== null) return bytes;
    const said = (await this.docker(['image', 'inspect', '--format', '{{.Size}}', image])).stdout.trim();
    return /^[1-9]\d*$/.test(said) ? Number(said) : null;
  }

  private note(image: string, bytes: number, measured: boolean): void {
    this.pulled.set(image, { used_ms: this.clock.nowMs(), bytes, measured });
    this.save();
  }

  private forget(image: string): void {
    if (this.pulled.delete(image)) this.save();
  }

  /** A disk that cannot be written costs an image left behind, never a job. */
  private save(): void {
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      writeFileSync(`${this.file}.tmp`, JSON.stringify(Object.fromEntries(this.pulled)), { mode: 0o600 });
      renameSync(`${this.file}.tmp`, this.file);
    } catch {
      // Said by nobody: the next pull tries again.
    }
  }
}

function readPulled(file: string): Map<string, Pulled> {
  try {
    const read = JSON.parse(readFileSync(file, 'utf8')) as Record<string, Partial<Pulled>>;
    // A file of before says nothing of `measured`: one with a size was, one with none was only noted.
    return new Map(
      Object.entries(read).map(([image, { used_ms, bytes, measured }]) => [fullImageName(image), { used_ms: Number(used_ms ?? 0), bytes: Number(bytes ?? 0), measured: measured ?? Number(bytes ?? 0) > 0 }]),
    );
  } catch {
    return new Map();
  }
}

/** What has to travel, for this machine's kind, or null when the registry does not say. */
async function registryBytes(image: string, call: DockerCall): Promise<number | null> {
  interface Manifest {
    manifests?: Array<{ digest?: string; platform?: { architecture?: string; os?: string } }>;
    config?: { size?: number };
    layers?: Array<{ size?: number }>;
  }
  const ask = async (name: string): Promise<Manifest | null> => {
    const ran = await call(['manifest', 'inspect', name], undefined, ASK_MS);
    return ran.code === 0 ? (JSON.parse(ran.stdout) as Manifest) : null;
  };
  try {
    let manifest = await ask(image);
    if (manifest?.manifests !== undefined) {
      const arch = (await call(['version', '--format', '{{.Server.Arch}}'], undefined, ASK_MS)).stdout.trim();
      const own = manifest.manifests.find(({ platform }) => platform?.os === 'linux' && platform.architecture === arch)?.digest;
      manifest = own === undefined ? null : await ask(`${image.slice(0, image.indexOf('@'))}@${own}`);
    }
    if (manifest?.layers === undefined) return null;
    return manifest.layers.reduce((sum, { size }) => sum + (size ?? 0), manifest.config?.size ?? 0);
  } catch {
    return null;
  }
}

/** Docker's line for each step of each layer, as one line that says how far it is. */
function progress(image: string, say: (line: string) => void): (chunk: string) => void {
  let rest = '';
  const layers = new Set<string>();
  const done = new Set<string>();
  return (chunk) => {
    const lines = (rest + chunk).split('\n');
    rest = lines.pop() ?? '';
    const before = done.size;
    for (const line of lines) {
      const [, layer, what] = /^([0-9a-f]{12}): (.+)$/.exec(line.trim()) ?? [];
      if (layer === undefined || what === undefined) continue;
      layers.add(layer);
      if (/^(Pull complete|Already exists)/.test(what)) done.add(layer);
    }
    if (done.size > before) say(`nectary: pulling image ${image}: ${done.size} of ${layers.size} layers\n`);
  };
}

/** `1.7GB`, as docker writes sizes. */
function bytesIn(text: string): number | null {
  const [, count, unit] = /^([\d.]+)\s*([kMGT]?)B$/.exec(text.trim()) ?? [];
  if (count === undefined) return null;
  return Math.round(Number(count) * 1000 ** ['', 'k', 'M', 'G', 'T'].indexOf(unit ?? ''));
}
