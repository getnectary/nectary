// The public images projects name by themselves (`images: "any"` in the policy), on this machine: pulled when
// a job asks, within the sizes the owner sets, and the least used removed when they take too much.
//
// Only what was pulled here for such a job is ever removed: the file beside the cache says which those are.
// An image the owner had already, or lists in the policy, is the owner's.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Clock } from '../ports.ts';
import { DEFAULT_IMAGE_CACHE_BYTES, DEFAULT_MAX_IMAGE_BYTES, ownImages, type Policy } from './policy.ts';

export interface Ran {
  code: number;
  stdout: string;
  stderr: string;
}
export type DockerCall = (args: string[], print?: (chunk: string) => void, timeoutMs?: number) => Promise<Ran>;

export type Taken =
  /** `volumes`: the folders the image declares as volumes. */
  | { kind: 'ready'; volumes: string[] }
  /** The owner's limits do not let it in. */
  | { kind: 'refused'; why: string }
  | { kind: 'failed'; why: string };

interface Pulled {
  used_ms: number;
  bytes: number;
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

  constructor(options: { file: string; clock: Clock; docker: DockerCall; policy: () => Policy }) {
    this.file = options.file;
    this.clock = options.clock;
    this.docker = options.docker;
    this.policy = options.policy;
    this.pulled = readPulled(this.file);
  }

  /** Puts the image on this machine and holds it until `release`, which must follow whatever the answer. */
  async take(image: string, call: DockerCall, say: (line: string) => void): Promise<Taken> {
    this.uses.set(image, (this.uses.get(image) ?? 0) + 1);
    await this.removing.get(image);
    const max = this.policy().max_image_bytes ?? DEFAULT_MAX_IMAGE_BYTES;
    const over = (bytes: number): Taken => ({ kind: 'refused', why: `${image} takes ${bytes} bytes and this donor takes images of at most ${max}` });
    const here = (await call(['image', 'inspect', '--format', '{{.Id}}', image])).code === 0;
    if (!here || !this.pulled.has(image)) {
      say(`nectary: pulling image ${image}\n`);
      if (!here) {
        const size = await registryBytes(image, call);
        if (size !== null && size > max) return over(size);
        // Before the pull: a donor that dies in the middle of it still knows whose image it is.
        this.note(image, 0);
      }
      // Also one that is here and was not pulled by this: it may be private to the owner, and only a registry says it is not.
      const pull = await call(['pull', image], progress(image, say));
      if (pull.code !== 0) {
        if (!here) this.forget(image);
        return { kind: 'failed', why: `could not pull ${image}: ${pull.stderr.trim()}` };
      }
      if (!here) {
        const bytes = await this.bytesOf(image);
        if (bytes > max) {
          if (this.uses.get(image) === 1) await this.remove(image);
          return over(bytes);
        }
        this.note(image, bytes);
        await this.trim();
      }
    }
    const read = await call(['image', 'inspect', '--format', '{{json .Config.Volumes}}', image]);
    if (read.code !== 0) return { kind: 'failed', why: `lost the image ${image}: ${read.stderr.trim()}` };
    const volumes = Object.keys((JSON.parse(read.stdout) as Record<string, unknown> | null) ?? {});
    const odd = volumes.find((path) => !/^\/[A-Za-z0-9._/-]+$/.test(path));
    if (odd !== undefined) return { kind: 'refused', why: `${image} declares a volume this donor cannot bound: ${JSON.stringify(odd)}` };
    return { kind: 'ready', volumes };
  }

  async release(image: string): Promise<void> {
    const left = (this.uses.get(image) ?? 1) - 1;
    if (left > 0) this.uses.set(image, left);
    else this.uses.delete(image);
    const pulled = this.pulled.get(image);
    if (pulled === undefined) return;
    this.note(image, pulled.bytes);
    // While it ran it could not be removed, and the limit may have been passed for it.
    await this.trim();
  }

  /** Removes the least used until the rest fit: never one a job holds, never one of the owner's lists. */
  private async trim(): Promise<void> {
    const policy = this.policy();
    const max = policy.image_cache_bytes ?? DEFAULT_IMAGE_CACHE_BYTES;
    const own = new Set(ownImages(policy));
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

  /** On this disk, as `docker images` says: `inspect` may count it as it travels, a third of that. */
  private async bytesOf(image: string): Promise<number> {
    const digest = image.slice(image.indexOf('@') + 1);
    const listed = await this.docker(['images', '--no-trunc', '--digests', '--format', '{{.Digest}} {{.Size}}']);
    const line = listed.stdout.split('\n').find((each) => each.startsWith(`${digest} `));
    const bytes = line === undefined ? null : bytesIn(line.slice(digest.length + 1));
    if (bytes !== null) return bytes;
    const said = Number((await this.docker(['image', 'inspect', '--format', '{{.Size}}', image])).stdout.trim());
    return Number.isFinite(said) ? said : 0;
  }

  private note(image: string, bytes: number): void {
    this.pulled.set(image, { used_ms: this.clock.nowMs(), bytes });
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
    return new Map(Object.entries(read).map(([image, { used_ms, bytes }]) => [image, { used_ms: Number(used_ms ?? 0), bytes: Number(bytes ?? 0) }]));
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
