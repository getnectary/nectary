// Workspaces on the donor's disk: one fresh folder per job under the donor's work root, inputs
// copied in from a cache by hash with copy-on-write where the disk can, `out/` read back as the
// deliverable, and the folder gone with the job.
//
//   <root>/jobs/<job_id>/work   the job's current directory: inputs, and out/
//   <root>/jobs/<job_id>/home   HOME for the job, so nothing reads or writes the donor's own
//   <root>/jobs/<job_id>/tmp    TMPDIR
//   <root>/cache/<sha256>       blob and url inputs fetched once, checked against their hash
//   <root>/cache/git-<commit>/  the tree of a git input at that commit, without its history
//
// The cache keeps at most `cacheBytes`: past it, the least recently used inputs go, never one a
// job is putting in place. Job folders a donor left when it stopped are its own no more: a donor
// keeps no state across a restart, so `removeLeftovers` clears them at start.
//
// Nothing in `out/` is followed out of it: only regular files count, and a symlink is skipped, so a
// job cannot ship a file of the donor's by linking to it.

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, copyFileSync, cpSync, openSync, writeSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isSafeRelativePath, NectaryError, sha256Hex, toHex, type Input, type Job, type KeyId } from '../protocol/index.ts';
import type { Random } from '../ports.ts';
import type { Workspaces } from './donor.ts';
import type { Workspace } from './runner.ts';

/** Where the bytes of an input come from: the node, for a donor that holds a lease on the job. */
export type BlobSource = (project: KeyId, sha256: string) => Promise<Uint8Array>;

export interface DiskWorkspacesOptions {
  root: string;
  blobs: BlobSource;
  /** Names the temporary file of a cache write; any source of unique names will do. */
  random: Random;
  /** Most bytes the input cache keeps. Default 10 GiB. */
  cacheBytes?: number;
  /** Called with a job's folder before it is removed: an adapter forgets the CLI's session there. */
  beforeDrop?: (dir: string) => void;
  /** Hosts the donor's policy lets a job reach, or `any`. A url or git input must be in both this and the job's egress. */
  egress?: 'any' | string[] | (() => 'any' | string[]);
  /** The git command. Default `git` on PATH. */
  git?: string;
  /**
   * Tests only: where an input URL is really fetched from (an https URL pointed at a loopback
   * HTTP server, since the protocol takes https only). Plain http is allowed only through it.
   */
  rewriteUrl?: (url: string) => string;
  /** Most bytes one url or git input may have. Default 2 GiB, and never more than the cache cap. */
  maxInputBytes?: number;
  /** How long fetching one url or git input may take. Default 10 minutes. */
  fetchTimeoutMs?: number;
}

export const DEFAULT_FETCH_TIMEOUT_MS = 10 * 60_000;

/** The most bytes one url input may have: more is refused rather than filling the disk. */
export const MAX_URL_INPUT_BYTES = 2 * 1024 ** 3;
const MAX_REDIRECTS = 5;

export const DEFAULT_CACHE_BYTES = 10 * 1024 ** 3;

export class DiskWorkspaces implements Workspaces {
  readonly root: string;
  private readonly blobs: BlobSource;
  private readonly random: Random;
  /** Fetches in progress, by hash, so two jobs naming one input fetch it once. */
  private readonly fetching = new Map<string, Promise<string>>();
  private readonly cacheBytes: number;
  private readonly beforeDrop: (dir: string) => void;
  /** Order of last use of each cached input in this run: a count, not a clock. */
  private readonly used = new Map<string, number>();
  private uses = 0;
  /** Inputs being put in place, by hash, with how many jobs are at it: never evicted. */
  private readonly pinned = new Map<string, number>();
  private readonly egress: () => 'any' | string[];
  private readonly git: string;
  private readonly rewriteUrl: ((url: string) => string) | null;
  private readonly maxInputBytes: number;
  private readonly fetchTimeoutMs: number;

  constructor(options: DiskWorkspacesOptions) {
    this.root = options.root;
    this.blobs = options.blobs;
    this.random = options.random;
    this.cacheBytes = options.cacheBytes ?? DEFAULT_CACHE_BYTES;
    this.beforeDrop = options.beforeDrop ?? (() => undefined);
    const egress = options.egress ?? [];
    this.egress = typeof egress === 'function' ? egress : () => egress;
    this.git = options.git ?? 'git';
    this.rewriteUrl = options.rewriteUrl ?? null;
    this.maxInputBytes = Math.min(options.maxInputBytes ?? MAX_URL_INPUT_BYTES, this.cacheBytes);
    this.fetchTimeoutMs = options.fetchTimeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
    mkdirSync(join(this.root, 'jobs'), { recursive: true, mode: 0o700 });
    mkdirSync(join(this.root, 'cache'), { recursive: true, mode: 0o700 });
  }

  create(jobId: string): DiskWorkspace {
    if (!/^[0-9a-f]{32}$/.test(jobId)) throw new NectaryError('bad_request', `not a job id: ${jobId}`);
    const dir = join(this.root, 'jobs', jobId);
    // A folder left by a run before a crash of the donor is not this run's: start clean.
    rmSync(dir, { recursive: true, force: true });
    const workspace = new DiskWorkspace(dir, this);
    for (const sub of [workspace.work, workspace.home, workspace.tmp, workspace.out]) mkdirSync(sub, { recursive: true, mode: 0o700 });
    return workspace;
  }

  drop(jobId: string): void {
    if (!/^[0-9a-f]{32}$/.test(jobId)) return;
    this.remove(join(this.root, 'jobs', jobId));
  }

  /** Removes every job folder: at start, all of them are from a run of the donor that is over. */
  removeLeftovers(): string[] {
    const left = readdirSync(join(this.root, 'jobs')).filter((name) => /^[0-9a-f]{32}$/.test(name));
    for (const name of left) this.remove(join(this.root, 'jobs', name));
    return left;
  }

  private remove(dir: string): void {
    if (!existsSync(dir)) return;
    try {
      this.beforeDrop(dir);
    } catch {
      // Forgetting a session is housekeeping: the folder goes either way.
    }
    rmSync(dir, { recursive: true, force: true });
  }

  /** Marks an input as being put in place until `unpin`, so eviction leaves it. */
  pin(sha256: string): void {
    this.pinned.set(sha256, (this.pinned.get(sha256) ?? 0) + 1);
  }

  unpin(sha256: string): void {
    const left = (this.pinned.get(sha256) ?? 1) - 1;
    if (left > 0) this.pinned.set(sha256, left);
    else this.pinned.delete(sha256);
  }

  /**
   * Deletes the least recently used inputs until the cache is within its cap. Inputs from before
   * this run count as older than any used in it, oldest file first.
   */
  evict(): string[] {
    const dir = join(this.root, 'cache');
    const files = readdirSync(dir)
      .filter((name) => /^(git-)?[0-9a-f]{40,64}$/.test(name))
      .map((name) => {
        const info = statSync(join(dir, name));
        return { name, size: info.isDirectory() ? treeBytes(join(dir, name)) : info.size, use: this.used.get(name) ?? -1, mtime: info.mtimeMs };
      });
    let total = files.reduce((sum, file) => sum + file.size, 0);
    const order = files.sort((a, b) => a.use - b.use || a.mtime - b.mtime);
    const gone: string[] = [];
    for (const file of order) {
      if (total <= this.cacheBytes) break;
      if (this.pinned.has(file.name)) continue;
      rmSync(join(dir, file.name), { recursive: true, force: true });
      this.used.delete(file.name);
      total -= file.size;
      gone.push(file.name);
    }
    return gone;
  }

  /** The cache path of an input, fetched and checked first if the cache does not have it yet. */
  cached(project: KeyId, sha256: string, size: number): Promise<string> {
    return this.once(sha256, async (path) => {
      const bytes = await this.blobs(project, sha256);
      if (bytes.length !== size || sha256Hex(bytes) !== sha256) {
        throw new NectaryError('hash_mismatch', `the node's copy of input ${sha256} is not what the project signed`, { details: { sha256 } });
      }
      this.writeFile(path, bytes);
    });
  }

  /** A url input: fetched over HTTPS from a host both the job and the donor allow, checked against its hash. */
  cachedUrl(job: Job, url: string, sha256: string): Promise<string> {
    return this.once(sha256, async (path) => {
      // One deadline for the whole fetch, redirects and body included.
      const signal = AbortSignal.timeout(this.fetchTimeoutMs);
      const failed = (thrown: unknown, what: string): NectaryError =>
        thrown instanceof NectaryError
          ? thrown
          : signal.aborted
            ? new NectaryError('unavailable', `fetching ${url} took longer than ${this.fetchTimeoutMs} ms`)
            : new NectaryError('unavailable', `could not ${what} ${url}: ${messageOf(thrown)}`);
      // Redirects are followed by hand, so each hop's host is checked like the first.
      let next = url;
      let response: Response | null = null;
      for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
        const target = this.reachable(job, next);
        try {
          response = await fetch(target, { redirect: 'manual', signal });
        } catch (thrown) {
          throw failed(thrown, 'fetch');
        }
        const location = response.headers.get('location');
        if (response.status < 300 || response.status >= 400 || location === null) break;
        next = new URL(location, next).href;
        response = null;
      }
      if (response === null) throw new NectaryError('unavailable', `${url} redirects more than ${MAX_REDIRECTS} times`);
      if (!response.ok) throw new NectaryError('unavailable', `fetching ${url} answered HTTP ${response.status}`);
      const tooLarge = () => new NectaryError('too_large', `${url} is over ${this.maxInputBytes} bytes`);
      if (Number(response.headers.get('content-length') ?? '0') > this.maxInputBytes) throw tooLarge();
      // Streamed to a file and hashed as it comes: a big input never sits in memory whole.
      const temp = `${path}.${toHex(this.random.bytes(8))}.tmp`;
      const fd = openSync(temp, 'w', 0o600);
      const hash = createHash('sha256');
      let size = 0;
      try {
        if (response.body !== null) {
          for await (const chunk of response.body) {
            size += chunk.length;
            if (size > this.maxInputBytes) throw tooLarge();
            hash.update(chunk);
            writeSync(fd, chunk);
          }
        }
      } catch (thrown) {
        closeSync(fd);
        rmSync(temp, { force: true });
        throw failed(thrown, 'read');
      }
      closeSync(fd);
      if (hash.digest('hex') !== sha256) {
        rmSync(temp, { force: true });
        throw new NectaryError('hash_mismatch', `${url} is not what the project signed`, { details: { sha256 } });
      }
      renameSync(temp, path);
      this.evict();
    });
  }

  /**
   * A git input: the tree at that commit, fetched shallow where the server allows it, with no
   * history, no credentials of the donor's and no config but the command line's.
   */
  cachedGit(job: Job, url: string, commit: string): Promise<string> {
    return this.once(`git-${commit}`, async (path) => {
      const target = this.reachable(job, url);
      const scratch = mkdtempSync(join(this.root, 'cache', `.git-${commit.slice(0, 12)}-`));
      try {
        const repo = join(scratch, 'repo');
        const tree = join(scratch, 'tree');
        mkdirSync(tree);
        const scheme = new URL(target).protocol.replace(':', '');
        const git = (args: string[]) => this.runGit(scratch, scheme, args);
        await git(['init', '--quiet', '--bare', repo]);
        try {
          await git(['--git-dir', repo, 'fetch', '--quiet', '--depth', '1', target, commit]);
        } catch {
          // A server that cannot serve one commit shallow (the dumb HTTP protocol) gets a full fetch.
          await git(['--git-dir', repo, 'fetch', '--quiet', target, commit]);
        }
        const fetched = (await git(['--git-dir', repo, 'rev-parse', 'FETCH_HEAD^{commit}'])).trim();
        if (fetched !== commit) {
          throw new NectaryError('hash_mismatch', `${url} gave commit ${fetched} for ${commit}`, { details: { commit } });
        }
        await git(['--git-dir', repo, '--work-tree', tree, 'checkout', '--quiet', '--force', commit, '--', '.']);
        const bytes = treeBytes(tree);
        if (bytes > this.maxInputBytes) {
          throw new NectaryError('too_large', `${url} at ${commit} is ${bytes} bytes, over ${this.maxInputBytes}`);
        }
        renameSync(tree, path);
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
      this.evict();
    });
  }

  /** Runs one fetch per key at a time; a hit marks the key used. */
  private once(name: string, fill: (path: string) => Promise<void>): Promise<string> {
    const path = join(this.root, 'cache', name);
    this.used.set(name, ++this.uses);
    if (existsSync(path)) return Promise.resolve(path);
    const pending = this.fetching.get(name);
    if (pending !== undefined) return pending;
    const fetch = (async () => {
      await fill(path);
      return path;
    })().finally(() => this.fetching.delete(name));
    this.fetching.set(name, fetch);
    return fetch;
  }

  private writeFile(path: string, bytes: Uint8Array): void {
    const temp = `${path}.${toHex(this.random.bytes(8))}.tmp`;
    writeFileSync(temp, bytes, { mode: 0o600 });
    renameSync(temp, path);
    this.evict();
  }

  /** The URL to fetch, once its host is in the job's egress and the donor's. */
  private reachable(job: Job, url: string): string {
    const host = new URL(url).hostname;
    const egress = this.egress();
    const donorAllows = egress === 'any' || egress.includes(host);
    if (!job.needs.egress.includes(host) || !donorAllows) {
      throw new NectaryError('forbidden', `input host ${host} is not in the job's egress and the donor's`, { details: { host } });
    }
    const target = this.rewriteUrl === null ? url : this.rewriteUrl(url);
    const scheme = new URL(target).protocol;
    if (scheme !== 'https:' && !(this.rewriteUrl !== null && scheme === 'http:')) {
      throw new NectaryError('forbidden', `inputs are fetched over https only, not ${scheme}`);
    }
    return target;
  }

  private runGit(cwd: string, scheme: string, args: string[]): Promise<string> {
    const env = {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: cwd,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
      GIT_ASKPASS: '/bin/false',
    };
    const config = ['-c', 'protocol.allow=never', '-c', `protocol.${scheme}.allow=always`, '-c', 'credential.helper=', '-c', 'core.hooksPath=/dev/null'];
    return new Promise((resolve, reject) => {
      execFile(this.git, [...config, ...args], { cwd, env, maxBuffer: 1024 * 1024, timeout: this.fetchTimeoutMs, killSignal: 'SIGKILL' }, (error, stdout, stderr) => {
        if (error === null) resolve(stdout);
        else if (error.killed === true) reject(new NectaryError('unavailable', `git took longer than ${this.fetchTimeoutMs} ms`));
        else reject(new NectaryError('unavailable', `git ${args.find((arg) => !arg.startsWith('-') && arg !== '--git-dir') ?? ''} failed: ${String(stderr).trim() || error.message}`));
      });
    });
  }
}

export class DiskWorkspace implements Workspace {
  readonly dir: string;
  readonly work: string;
  readonly home: string;
  readonly tmp: string;
  readonly out: string;
  private readonly owner: DiskWorkspaces;

  constructor(dir: string, owner: DiskWorkspaces) {
    this.dir = dir;
    this.work = join(dir, 'work');
    this.home = join(dir, 'home');
    this.tmp = join(dir, 'tmp');
    this.out = join(this.work, 'out');
    this.owner = owner;
  }

  /**
   * Puts the job's inputs in place. Blob inputs come through the cache and are cloned in, so a big
   * input used by many jobs is fetched once and costs no disk per job where the disk can clone.
   *
   * This runs as the donor, outside any sandbox, and a git tree may hold links to anywhere: nothing
   * is written through one. Trees go first, each in a place of its own, so a file input can replace
   * one of a tree's whatever order the job names them in.
   */
  async stage(job: Job): Promise<void> {
    const depth = (input: Input) => input.path.split('/').length;
    const trees = job.inputs.filter((input) => input.kind === 'git').sort((a, b) => depth(a) - depth(b));
    for (const input of [...trees, ...job.inputs.filter((candidate) => candidate.kind !== 'git')]) {
      if (!isSafeRelativePath(input.path)) throw new NectaryError('bad_request', `input path ${input.path} leaves the workspace`);
      const name = input.kind === 'git' ? `git-${input.commit}` : input.sha256;
      this.owner.pin(name);
      try {
        const target = this.placeFor(input);
        mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
        if (input.kind === 'git') {
          const tree = await this.owner.cachedGit(job, input.url, input.commit);
          cpSync(tree, target, { recursive: true, mode: constants.COPYFILE_FICLONE, verbatimSymlinks: true });
        } else {
          const source =
            input.kind === 'blob' ? await this.owner.cached(job.project, input.sha256, input.size) : await this.owner.cachedUrl(job, input.url, input.sha256);
          copyFileSync(source, target, constants.COPYFILE_FICLONE);
        }
      } finally {
        this.owner.unpin(name);
      }
    }
  }

  /** Where an input goes, once every step there is a real folder of the job's or not there yet. */
  private placeFor(input: Input): string {
    const parts = input.path.split('/');
    let path = this.work;
    for (const [index, part] of parts.entries()) {
      path = join(path, part);
      const info = lstatSync(path, { throwIfNoEntry: false });
      if (info === undefined) break;
      const last = index === parts.length - 1;
      if (last && input.kind === 'git') throw new NectaryError('bad_request', `input path ${input.path} is already taken`);
      if (last ? !info.isFile() : !info.isDirectory()) {
        throw new NectaryError('bad_request', `input path ${input.path} goes through ${parts.slice(0, index + 1).join('/')}, which is a link or not a ${last ? 'file' : 'folder'}`);
      }
    }
    return join(this.work, input.path);
  }

  writeOut(name: string, bytes: Uint8Array): void {
    if (!isSafeRelativePath(name)) throw new NectaryError('bad_request', `not a safe name in out/: ${name}`);
    const path = join(this.out, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, bytes);
  }

  listOut(): string[] {
    if (!isRealDir(this.out)) return [];
    const names: string[] = [];
    const walk = (dir: string, prefix: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const name = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
        if (entry.isDirectory()) walk(join(dir, entry.name), name);
        else if (entry.isFile()) names.push(name);
      }
    };
    walk(this.out, '');
    return names.sort();
  }

  readOut(name: string): Uint8Array | null {
    if (!isSafeRelativePath(name) || !isRealDir(this.out)) return null;
    // Every step must be a real folder and the last a regular file: no link leads out of out/.
    const parts = name.split('/');
    let path = this.out;
    for (const [index, part] of parts.entries()) {
      path = join(path, part);
      let info;
      try {
        info = lstatSync(path);
      } catch {
        return null;
      }
      const last = index === parts.length - 1;
      if (last ? !info.isFile() : !info.isDirectory()) return null;
    }
    return new Uint8Array(readFileSync(path));
  }
}

function isRealDir(path: string): boolean {
  try {
    return lstatSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** Bytes of the regular files under a folder, links not followed. */
function treeBytes(dir: string): number {
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) total += treeBytes(path);
    else if (entry.isFile()) total += lstatSync(path).size;
  }
  return total;
}

function messageOf(thrown: unknown): string {
  return thrown instanceof Error ? thrown.message : String(thrown);
}
