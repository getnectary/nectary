// Workspaces on the donor's disk: one fresh folder per job under the donor's work root, inputs
// copied in from a cache by hash with copy-on-write where the disk can, `out/` read back as the
// deliverable, and the folder gone with the job.
//
//   <root>/jobs/<job_id>/work   the job's current directory: inputs, and out/
//   <root>/jobs/<job_id>/home   HOME for the job, so nothing reads or writes the donor's own
//   <root>/jobs/<job_id>/tmp    TMPDIR
//   <root>/cache/<project>/<sha256>       blob and url inputs fetched once, checked against their hash
//   <root>/cache/<project>/git-<commit>/  the tree of a git input at that commit, without its history
//   <root>/cache/<project>/arc-<sha256>/  an archive input unpacked: its files, each with its executable bit
//
// Each project has a cache of its own, so knowing the hash of another's input gets nobody its bytes. A
// job on `host` can write there, so what is taken from it is checked again in the job's own folder.
//
// The cache keeps at most `cacheBytes`: past it, the least recently used inputs go, never one a
// job is putting in place. Job folders a donor left when it stopped are cleared at start by
// `removeLeftovers`, but for the ones its ledger still names.
//
// What a job leaves behind cannot stop the donor: a folder that cannot be removed is said once, left
// where it is, and tried again later.
//
// Nothing in `out/` is followed out of it: only regular files count, and a symlink is skipped, so a
// job cannot ship a file of the donor's by linking to it.

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, closeSync, constants, copyFileSync, cpSync, createReadStream, openSync, opendirSync, writeSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { opendir, lstat as lstatAsync } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { isSafeRelativePath, NectaryError, sha256Hex, toHex, utf8, type Input, type Job, type KeyId } from '../protocol/index.ts';
import type { Random } from '../ports.ts';
import { arriving, fileBody, FileWriter, joined, type Arriving, type Pieces } from '../node/index.ts';
import { unpackArchive } from './archive-file.ts';
import type { Workspaces } from './donor.ts';
import { NoReply } from './link.ts';
import type { OutFile, Workspace } from './runner.ts';

/** Where the bytes of an input come from: the node, for a donor that holds a lease on the job. */
export type BlobSource = (project: KeyId, sha256: string) => Promise<Arriving>;

export interface DiskWorkspacesOptions {
  root: string;
  blobs: BlobSource;
  /** Names the temporary file of a cache write; any source of unique names will do. */
  random: Random;
  /** Most bytes the input cache keeps. Default 10 GiB. */
  cacheBytes?: number;
  /** Called with a job's folder before it is removed: an adapter forgets the CLI's session there. */
  beforeDrop?: (dir: string) => void;
  /** Told once of each job folder that could not be removed, for the donor's log. */
  onProblem?: (text: string) => void;
  /** Hosts the donor's policy lets a job reach, or `any`. A url or git input must be in both this and the job's egress. */
  egress?: 'any' | string[] | ((job: Job) => 'any' | string[]);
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
/** Times a blob whose line was cut on the way is asked for in all. */
const BLOB_TRIES = 3;
/** Files and folders looked at in `out/` before giving up: a job can make millions of empty folders. */
const MAX_OUT_ENTRIES = 100_000;
/** A job's folder, or one moved aside because it could not be removed. */
/** A cached input, by the name it has in its project's folder. */
const CACHED = /^([0-9a-f]{64}|git-[0-9a-f]{40,64}|arc-[0-9a-f]{64})$/;
/** What a fetch writes until it is whole and checked: a file beside the input's place, a folder for a tree. */
const TEMP_FILE = /\.[0-9a-f]{16}\.tmp$/;
const TEMP_FOLDER = /^\.(git|arc)-[0-9a-f]{12}-/;
const PROJECT_FOLDER = /^[0-9a-f]{32}$/;
const JOB_FOLDER = /^[0-9a-f]{32}(\.left-[0-9a-f]{16})?$/;

export const DEFAULT_CACHE_BYTES = 10 * 1024 ** 3;

export class DiskWorkspaces implements Workspaces {
  readonly root: string;
  private readonly blobs: BlobSource;
  private readonly random: Random;
  /** Fetches in progress, by hash, so two jobs naming one input fetch it once. */
  private readonly fetching = new Map<string, Promise<string>>();
  private readonly cacheBytes: number;
  private readonly beforeDrop: (dir: string) => void;
  private readonly onProblem: (text: string) => void;
  /** Job folders that could not be removed: tried again whenever another job's goes. */
  private readonly stuck = new Set<string>();
  /** Order of last use of each cached input in this run: a count, not a clock. */
  private readonly used = new Map<string, number>();
  private uses = 0;
  /** Hash of each git tree as it was fetched in this run: a job that alters the one on disk changes nothing. */
  private readonly treeHashes = new Map<string, string>();
  /** Inputs being put in place, by hash, with how many jobs are at it: never evicted. */
  private readonly pinned = new Map<string, number>();
  private readonly egress: (job: Job) => 'any' | string[];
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
    this.onProblem = options.onProblem ?? (() => undefined);
    const egress = options.egress ?? [];
    this.egress = typeof egress === 'function' ? egress : () => egress;
    this.git = options.git ?? 'git';
    this.rewriteUrl = options.rewriteUrl ?? null;
    this.maxInputBytes = Math.min(options.maxInputBytes ?? MAX_URL_INPUT_BYTES, this.cacheBytes);
    this.fetchTimeoutMs = options.fetchTimeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
    mkdirSync(join(this.root, 'jobs'), { recursive: true, mode: 0o700 });
    mkdirSync(join(this.root, 'cache'), { recursive: true, mode: 0o700 });
    // From when all projects shared one cache: nothing would find them again, nor evict them.
    for (const name of readdirSync(join(this.root, 'cache'))) if (CACHED.test(name)) rmSync(join(this.root, 'cache', name), { recursive: true, force: true });
    // Nothing is being fetched yet: these are of a donor that stopped in the middle, and nothing would end them.
    for (const path of this.temporaries()) this.removeFolder(path);
  }

  /** What is being fetched into the cache and is not yet an input: it takes disk all the same. */
  private temporaries(): string[] {
    const cache = join(this.root, 'cache');
    try {
      return readdirSync(cache).flatMap((name) => {
        if (TEMP_FOLDER.test(name)) return [join(cache, name)];
        if (!PROJECT_FOLDER.test(name)) return [];
        return readdirSync(join(cache, name)).filter((file) => TEMP_FILE.test(file)).map((file) => join(cache, name, file));
      });
    } catch {
      return [];
    }
  }

  create(jobId: string): DiskWorkspace {
    if (!/^[0-9a-f]{32}$/.test(jobId)) throw new NectaryError('bad_request', `not a job id: ${jobId}`);
    const dir = join(this.root, 'jobs', jobId);
    // A folder left by a run before a crash of the donor is not this run's: start clean.
    if (!this.removeFolder(dir)) {
      const aside = `${dir}.left-${toHex(this.random.bytes(8))}`;
      renameSync(dir, aside);
      this.stuck.delete(dir);
      this.stuck.add(aside);
    }
    const workspace = new DiskWorkspace(dir, this);
    for (const sub of [workspace.work, workspace.home, workspace.tmp, workspace.out]) mkdirSync(sub, { recursive: true, mode: 0o700 });
    return workspace;
  }

  drop(jobId: string): void {
    if (!/^[0-9a-f]{32}$/.test(jobId)) return;
    for (const dir of [...this.stuck]) this.removeFolder(dir);
    this.remove(join(this.root, 'jobs', jobId));
  }

  /** The folder as an earlier run of the donor left it, for a follow-up; null when it is not there. */
  reopen(jobId: string): DiskWorkspace | null {
    if (!/^[0-9a-f]{32}$/.test(jobId)) return null;
    const workspace = new DiskWorkspace(join(this.root, 'jobs', jobId), this);
    return isRealDir(workspace.work) ? workspace : null;
  }

  /** Removes the job folders of an earlier run of the donor, but for those of jobs it carries on with. */
  removeLeftovers(keep: string[] = []): string[] {
    const left = readdirSync(join(this.root, 'jobs')).filter((name) => JOB_FOLDER.test(name) && !keep.includes(name));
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
    this.removeFolder(dir);
  }

  /** Whether the folder is gone. Never throws: the job chose what is in it. */
  private removeFolder(dir: string): boolean {
    try {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // Most likely a folder the job took its owner's rights from.
        giveBackRights(dir);
        rmSync(dir, { recursive: true, force: true });
      }
      this.stuck.delete(dir);
      return true;
    } catch (thrown) {
      if (!this.stuck.has(dir)) this.onProblem(`could not remove ${dir}, left there for now: ${messageOf(thrown)}`);
      this.stuck.add(dir);
      return false;
    }
  }

  /** Marks an input as being put in place until `unpin`, so eviction leaves it. */
  pin(project: KeyId, name: string): void {
    const path = this.cachePath(project, name);
    this.pinned.set(path, (this.pinned.get(path) ?? 0) + 1);
  }

  unpin(project: KeyId, name: string): void {
    const path = this.cachePath(project, name);
    const left = (this.pinned.get(path) ?? 1) - 1;
    if (left > 0) this.pinned.set(path, left);
    else this.pinned.delete(path);
  }

  private cachePath(project: KeyId, name: string): string {
    return join(this.root, 'cache', sha256Hex(utf8(project)).slice(0, 32), name);
  }

  /** Forgets a cached input that is not what it should be, so the next use fetches it again. */
  discard(project: KeyId, name: string): void {
    this.removeCached(this.cachePath(project, name));
  }

  private removeCached(path: string): void {
    this.removeFolder(path);
    rmSync(hashFile(path), { force: true });
    this.used.delete(path);
    this.treeHashes.delete(path);
  }

  /** What `hashTree` gave for the git input when it was fetched, or null when nobody knows. */
  treeHash(project: KeyId, name: string): string | null {
    const path = this.cachePath(project, name);
    try {
      return this.treeHashes.get(path) ?? readFileSync(hashFile(path), 'utf8');
    } catch {
      return null;
    }
  }

  /**
   * Deletes the least recently used inputs until the cache is within its cap. Inputs from before
   * this run count as older than any used in it, oldest file first. What is being fetched counts in the
   * cap, and is never what goes.
   */
  evict(): string[] {
    const cache = join(this.root, 'cache');
    const files = readdirSync(cache)
      .filter((project) => PROJECT_FOLDER.test(project))
      .flatMap((project) => readdirSync(join(cache, project)).filter((name) => CACHED.test(name)).map((name) => join(cache, project, name)))
      .map((path) => {
        const info = lstatSync(path);
        return { path, size: info.isDirectory() ? treeBytes(path) : info.size, use: this.used.get(path) ?? -1, mtime: info.mtimeMs };
      });
    let total = files.reduce((sum, file) => sum + file.size, 0) + this.temporaries().reduce((sum, path) => sum + bytesAt(path), 0);
    const order = files.sort((a, b) => a.use - b.use || a.mtime - b.mtime);
    const gone: string[] = [];
    for (const file of order) {
      if (total <= this.cacheBytes) break;
      if (this.pinned.has(file.path)) continue;
      this.removeCached(file.path);
      total -= file.size;
      gone.push(basename(file.path));
    }
    return gone;
  }

  /** The cache path of an input, fetched and checked first if the cache does not have it yet. */
  cached(project: KeyId, sha256: string, size: number): Promise<string> {
    return this.once(project, sha256, async (path) => {
      const file = await this.fetched(project, sha256, size, `${path}.${toHex(this.random.bytes(8))}.tmp`);
      file.keep(path);
      this.evict();
    });
  }

  /** A blob in a file of its own, checked: nothing is left of one that is not what was asked for. */
  private async fetched(project: KeyId, sha256: string, size: number, temp: string): Promise<FileWriter> {
    for (let attempt = 1; ; attempt += 1) {
      const file = new FileWriter(temp);
      try {
        for await (const piece of arriving(await this.blobs(project, sha256))) {
          file.write(piece);
          if (file.size > size) break;
        }
        if (file.finish() === sha256 && file.size === size) return file;
        throw new NectaryError('hash_mismatch', `the node's copy of input ${sha256} is not what the project signed`, { details: { sha256 } });
      } catch (thrown) {
        file.drop();
        // What the node says is so; a line that was cut is worth another go.
        if (!(thrown instanceof NoReply) || attempt >= BLOB_TRIES) throw thrown;
      }
    }
  }

  /** A url input: fetched over HTTPS from a host both the job and the donor allow, checked against its hash. */
  cachedUrl(job: Job, url: string, sha256: string): Promise<string> {
    return this.once(job.project, sha256, async (path) => {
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
    return this.once(job.project, `git-${commit}`, async (path) => {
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
        const hash = await hashTree(tree);
        writeFileSync(hashFile(path), hash, { mode: 0o600 });
        this.treeHashes.set(path, hash);
        renameSync(tree, path);
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
      this.evict();
    });
  }

  /**
   * An archive input: fetched and checked as a blob is, then unpacked once into a tree that every
   * job naming it is cloned from. Only files and folders come out of it, all inside the tree.
   */
  cachedArchive(project: KeyId, sha256: string, size: number): Promise<string> {
    return this.once(project, `arc-${sha256}`, async (path) => {
      if (size > this.maxInputBytes) throw new NectaryError('too_large', `input ${sha256} is ${size} bytes, over ${this.maxInputBytes}`);
      const scratch = mkdtempSync(join(this.root, 'cache', `.arc-${sha256.slice(0, 12)}-`));
      try {
        const tree = join(scratch, 'tree');
        mkdirSync(tree, { mode: 0o700 });
        const packed = await this.fetched(project, sha256, size, join(scratch, 'packed'));
        try {
          await unpackArchive(packed.body(), size, tree);
        } catch (thrown) {
          throw new NectaryError('bad_request', `input ${sha256}: ${messageOf(thrown)}`);
        } finally {
          packed.drop();
        }
        const hash = await hashTree(tree);
        writeFileSync(hashFile(path), hash, { mode: 0o600 });
        this.treeHashes.set(path, hash);
        renameSync(tree, path);
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
      this.evict();
    });
  }

  /** Runs one fetch per key at a time; a hit marks the key used. */
  private once(project: KeyId, name: string, fill: (path: string) => Promise<void>): Promise<string> {
    const path = this.cachePath(project, name);
    this.used.set(path, ++this.uses);
    if (existsSync(path)) return Promise.resolve(path);
    const pending = this.fetching.get(path);
    if (pending !== undefined) return pending;
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const fetch = (async () => {
      await fill(path);
      return path;
    })().finally(() => this.fetching.delete(path));
    this.fetching.set(path, fetch);
    return fetch;
  }

  /** The URL to fetch, once its host is in the job's egress and the donor's. */
  private reachable(job: Job, url: string): string {
    const host = new URL(url).hostname;
    const egress = this.egress(job);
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
    // No redirect: it could lead to a host neither the job nor the donor named.
    const config = ['-c', 'protocol.allow=never', '-c', `protocol.${scheme}.allow=always`, '-c', 'credential.helper=', '-c', 'core.hooksPath=/dev/null', '-c', 'http.followRedirects=false'];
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
   * Puts the job's inputs in place. Blob and archive inputs come through the cache and are cloned in, so a big
   * input used by many jobs is fetched once and costs no disk per job where the disk can clone.
   *
   * This runs as the donor, outside any sandbox, and a git tree may hold links to anywhere: nothing
   * is written through one. Trees go first, each in a place of its own, so a file input can replace
   * one of a tree's whatever order the job names them in.
   *
   * `stopped`: asked before each input. Once it says so nothing more is fetched nor copied, and this ends
   * with the folder as far as it got: the caller knows it stopped the job.
   */
  async stage(job: Job, stopped: () => boolean = () => false): Promise<void> {
    const depth = (input: Input) => input.path.split('/').length;
    const trees = job.inputs.filter(isTree).sort((a, b) => depth(a) - depth(b));
    for (const input of [...trees, ...job.inputs.filter((candidate) => !isTree(candidate))]) {
      if (stopped()) return;
      if (!isSafeRelativePath(input.path)) throw new NectaryError('bad_request', `input path ${input.path} leaves the workspace`);
      const name = input.kind === 'git' ? `git-${input.commit}` : input.kind === 'archive' ? `arc-${input.sha256}` : input.sha256;
      this.owner.pin(job.project, name);
      try {
        const target = this.placeFor(input);
        mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
        if (await this.place(job, input, name, target)) continue;
        // Changed on this disk since it was fetched. Once more, from where it came.
        this.owner.discard(job.project, name);
        if (await this.place(job, input, name, target)) continue;
        throw new NectaryError('hash_mismatch', `input ${input.path} does not stay as it was fetched on this donor's disk`, { details: { name } });
      } finally {
        this.owner.unpin(job.project, name);
      }
    }
  }

  /**
   * Copies one input in, and says whether the copy is what the job names: the copy, since the cache
   * may change between a check and a copy. A copy that is not goes.
   */
  private async place(job: Job, input: Input, name: string, target: string): Promise<boolean> {
    if (input.kind === 'git' || input.kind === 'archive') {
      const tree = input.kind === 'git' ? await this.owner.cachedGit(job, input.url, input.commit) : await this.owner.cachedArchive(job.project, input.sha256, input.size);
      if (isRealDir(tree)) {
        cpSync(tree, target, { recursive: true, mode: constants.COPYFILE_FICLONE, verbatimSymlinks: true });
        if ((await hashTree(target)) === this.owner.treeHash(job.project, name)) return true;
      }
    } else {
      const source =
        input.kind === 'blob' ? await this.owner.cached(job.project, input.sha256, input.size) : await this.owner.cachedUrl(job, input.url, input.sha256);
      if (lstatSync(source, { throwIfNoEntry: false })?.isFile() === true) {
        copyFileSync(source, target, constants.COPYFILE_FICLONE);
        if ((await hashOf(target)) === input.sha256) return true;
      }
    }
    rmSync(target, { recursive: true, force: true });
    return false;
  }

  /**
   * Disk the job's folders take, links not followed. Stops counting once past `limit`. A sparse file
   * counts for what it takes; a file that goes while it is counted, for nothing.
   */
  async diskBytes(limit: number): Promise<number> {
    let total = 0;
    const folders = [this.dir];
    for (let folder = folders.pop(); folder !== undefined && total <= limit; folder = folders.pop()) {
      try {
        for await (const entry of await opendir(folder)) {
          const path = join(folder, entry.name);
          if (entry.isDirectory()) folders.push(path);
          else total += ((await lstatAsync(path).catch(() => null))?.blocks ?? 0) * 512;
          if (total > limit) break;
        }
      } catch {
        // Gone meanwhile, or closed to us.
      }
    }
    return total;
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
      if (last && isTree(input)) throw new NectaryError('bad_request', `input path ${input.path} is already taken`);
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

  listOut(maxFiles = Number.POSITIVE_INFINITY): OutFile[] {
    if (!isRealDir(this.out)) return [];
    const files: OutFile[] = [];
    const folders = [''];
    let entries = 0;
    for (let prefix = folders.pop(); prefix !== undefined && files.length <= maxFiles; prefix = folders.pop()) {
      // Read entry by entry: one folder alone may hold more names than fit in memory.
      const dir = opendirSync(join(this.out, prefix));
      try {
        for (let entry = dir.readSync(); entry !== null && files.length <= maxFiles; entry = dir.readSync()) {
          entries += 1;
          if (entries > MAX_OUT_ENTRIES) throw new NectaryError('too_large', `out/ has over ${MAX_OUT_ENTRIES} files and folders`);
          const name = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
          if (entry.isDirectory()) folders.push(name);
          else if (entry.isFile()) files.push({ name, size: lstatSync(join(this.out, name)).size });
        }
      } finally {
        dir.closeSync();
      }
    }
    return files.sort((a, b) => (a.name < b.name ? -1 : 1));
  }

  /** All of it at once, for a file known to be small. */
  readOut(name: string, maxBytes?: number): Uint8Array | null {
    const file = this.openOut(name, maxBytes);
    return file === null ? null : joined(file);
  }

  openOut(name: string, maxBytes = Number.POSITIVE_INFINITY): Pieces | null {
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
    const file = fileBody(path);
    if (file.size > maxBytes) throw new NectaryError('too_large', `${path} is over ${maxBytes} bytes`);
    return file;
  }
}

/** An input that lands as a folder: a git tree, or an archive unpacked. */
function isTree(input: Input): boolean {
  return input.kind === 'git' || input.kind === 'archive';
}

function isRealDir(path: string): boolean {
  try {
    return lstatSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** Next to a cached git tree: its hash when it was fetched. */
function hashFile(path: string): string {
  return `${path}.hash`;
}

/** In pieces, so an input of gigabytes neither fills the memory nor holds up the heartbeats. */
async function hashOf(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

/** One hash for a tree: every file's name, content and executable bit, and where each link points. */
async function hashTree(root: string): Promise<string> {
  const hash = createHash('sha256');
  const walk = async (prefix: string): Promise<void> => {
    const entries = readdirSync(join(root, prefix), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const entry of entries) {
      const name = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      const path = join(root, name);
      if (entry.isDirectory()) {
        hash.update(JSON.stringify(['dir', name]));
        await walk(name);
      } else if (entry.isSymbolicLink()) hash.update(JSON.stringify(['link', name, readlinkSync(path)]));
      else hash.update(JSON.stringify(['file', name, (lstatSync(path).mode & 0o100) !== 0, await hashOf(path)]));
    }
  };
  await walk('');
  return hash.digest('hex');
}

/** Gives the owner back its rights on every folder under `dir`, which removing them takes. Links are not followed. */
function giveBackRights(dir: string): void {
  const folders = [dir];
  for (let folder = folders.pop(); folder !== undefined; folder = folders.pop()) {
    if (!isRealDir(folder)) continue;
    chmodSync(folder, 0o700);
    for (const entry of readdirSync(folder, { withFileTypes: true })) if (entry.isDirectory()) folders.push(join(folder, entry.name));
  }
}

/** What a file or a folder takes, or nothing if it went meanwhile. */
function bytesAt(path: string): number {
  try {
    const info = lstatSync(path);
    return info.isDirectory() ? treeBytes(path) : info.isFile() ? info.size : 0;
  } catch {
    return 0;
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
