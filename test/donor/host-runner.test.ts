// The host runner and disk workspaces run real processes on the real clock. Each command is
// `process.execPath -e '…'`, so the tests need nothing but Node, and every wait is bounded.

import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Bridge } from '../../src/bridge/index.ts';
import {
  ClaudeAdapter,
  claudeSessionFile,
  Donor,
  SealedInputs,
  DiskWorkspaces,
  HostRunner,
  misfitReason,
  NOT_FOUND_CODE,
  type BlobSource,
  type DiskWorkspacesOptions,
  type DiskWorkspace,
  type Policy,
  type RunOutcome,
} from '../../src/donor/index.ts';
import { MemoryStore, Node } from '../../src/node/index.ts';
import { packArchive, readArchive, sha256Hex, utf8, type Input, type Job, type JobDraft, JobSchema } from '../../src/protocol/index.ts';
import { systemClock, systemRandom } from '../../src/runtime/index.ts';
import { commandJob, DirectLink, DirectProjectLink, newKeyPair, SeededRandom } from '../../src/testkit/index.ts';

const keys = new SeededRandom(1515);
const project = newKeyPair(keys);
const donorKey = newKeyPair(keys);
const ids = new SeededRandom(99);
const SESSION_ID = '0b9e1c2a-5d1f-4c38-9a77-2f1e4b6c8d90';

const dirs: string[] = [];
const pids: number[] = [];
afterEach(() => {
  for (const pid of pids.splice(0)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Already gone, as it should be.
    }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function root(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nectary-host-'));
  dirs.push(dir);
  return dir;
}

/** A command job running `script` in Node, on the host. */
function job(script: string, overrides: Partial<JobDraft> = {}): Job {
  const draft = commandJob(project, ids, { run: { kind: 'command', argv: [process.execPath, '-e', script] }, needs: { sandbox: 'host' }, ...overrides });
  return JobSchema.parse(draft);
}

function blobs(files: Record<string, Uint8Array> = {}) {
  const byHash = new Map(Object.values(files).map((bytes) => [sha256Hex(bytes), bytes]));
  const fetched: string[] = [];
  const source: BlobSource = async (_project, sha256) => {
    fetched.push(sha256);
    const bytes = byHash.get(sha256);
    if (bytes === undefined) throw new Error(`no blob ${sha256}`);
    return bytes;
  };
  return { source, fetched, byHash };
}

function setup(files: Record<string, Uint8Array> = {}, graceMs = 200) {
  const store = blobs(files);
  const workspaces = new DiskWorkspaces({ root: root(), blobs: store.source, random: systemRandom });
  const runner = new HostRunner({ clock: systemClock, graceMs });
  const run = (target: Job) => {
    const workspace = workspaces.create(target.job_id);
    const output: string[] = [];
    const handle = runner.run(target, workspace, (chunk) => output.push(chunk));
    return { workspace, output, handle, outcome: within(handle.outcome) };
  };
  return { workspaces, runner, run, fetched: store.fetched };
}

function within(outcome: Promise<RunOutcome>, ms = 10_000): Promise<RunOutcome> {
  return Promise.race([outcome, new Promise<RunOutcome>((_, reject) => systemClock.after(ms, () => reject(new Error(`no outcome in ${ms} ms`))))]);
}

const sleep = (ms: number) => new Promise<void>((resolve) => systemClock.after(ms, resolve));

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function gone(pid: number, ms = 3_000): Promise<boolean> {
  for (let waited = 0; waited < ms; waited += 50) {
    if (!alive(pid)) return true;
    await sleep(50);
  }
  return !alive(pid);
}

function input(path: string, bytes: Uint8Array): Input {
  return { kind: 'blob', sha256: sha256Hex(bytes), size: bytes.length, path };
}

/** Where the project's inputs are cached, and which. */
function cacheDir(dir: string, owner = project.id): string {
  return join(dir, 'cache', sha256Hex(utf8(owner)).slice(0, 32));
}

function cached(dir: string): string[] {
  return existsSync(cacheDir(dir)) ? readdirSync(cacheDir(dir)).filter((name) => !name.endsWith('.hash')) : [];
}

describe('host runner: a command on the donor\'s machine', () => {
  it('runs argv with no shell in the job folder, streams its output, and leaves out/ to collect', async () => {
    const s = setup();
    const r = s.run(job(`console.log('hello $HOME'); require('fs').writeFileSync('out/a.txt', 'A'); require('fs').mkdirSync('out/sub'); require('fs').writeFileSync('out/sub/b.txt', 'B')`));
    expect(await r.outcome).toEqual({ kind: 'exited', code: 0, message: 'hello $HOME\n', fetch_ms: expect.any(Number) });
    expect(r.output.join('')).toContain('hello $HOME\n');
    expect(r.workspace.listOut().map((file) => file.name)).toEqual(['a.txt', 'sub/b.txt']);
    expect(r.workspace.readOut('sub/b.txt')).toEqual(utf8('B'));
  });

  it('gives the command PATH, a HOME and a TMPDIR of the job\'s own, and nothing else of the donor\'s environment', async () => {
    const s = setup();
    const r = s.run(job(`console.log(JSON.stringify({ cwd: process.cwd(), env: process.env }))`));
    const outcome = await r.outcome;
    expect(outcome.kind).toBe('exited');
    const seen = JSON.parse((outcome as { message: string }).message) as { cwd: string; env: Record<string, string> };
    const space = r.workspace as DiskWorkspace;
    // macOS puts tmpdir under /var, a link to /private/var: the process sees the real path.
    expect(seen.cwd).toBe(realpathSync(space.work));
    // macOS adds __CF_USER_TEXT_ENCODING inside every process; it is not the donor's.
    expect(Object.keys(seen.env).filter((name) => !name.startsWith('__CF_')).sort()).toEqual(['HOME', 'PATH', 'TMPDIR']);
    expect(seen.env.HOME).toBe(space.home);
    expect(seen.env.TMPDIR).toBe(space.tmp);
  });

  it('reports a non-zero exit with its code and the end of what it printed', async () => {
    const s = setup();
    const r = s.run(job(`console.error('make: *** no rule'); process.exit(3)`));
    expect(await r.outcome).toEqual({ kind: 'exited', code: 3, message: 'make: *** no rule\n', fetch_ms: expect.any(Number) });
  });

  it('answers a command it cannot find as a shell would, with 127', async () => {
    const s = setup();
    const r = s.run(job('', { run: { kind: 'command', argv: ['no-such-command-here'] } }));
    expect(await r.outcome).toEqual({ kind: 'exited', code: NOT_FOUND_CODE, message: 'command not found: no-such-command-here', fetch_ms: expect.any(Number), unbegun: true });
  });

  it('stop ends a hanging command and everything it started, killing what ignores the polite signal', async () => {
    const s = setup({}, 300);
    const script = `
      const { spawn } = require('child_process');
      const child = spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      process.on('SIGTERM', () => {});
      console.log(child.pid);
      setInterval(() => {}, 1000);`;
    const r = s.run(job(script));
    const pid = Number(await firstLine(r.output));
    pids.push(pid);
    expect(alive(pid)).toBe(true);
    r.handle.stop();
    r.handle.stop();
    expect(await r.outcome).toEqual({ kind: 'stopped', fetch_ms: expect.any(Number) });
    expect(await gone(pid)).toBe(true);
  });

  it('a command that exits leaves nothing running behind it', async () => {
    const s = setup();
    const script = `
      const { spawn } = require('child_process');
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      child.unref();
      console.log(child.pid);`;
    const r = s.run(job(script));
    const outcome = await r.outcome;
    expect(outcome.kind).toBe('exited');
    const pid = Number((outcome as { message: string }).message.trim());
    pids.push(pid);
    expect(await gone(pid)).toBe(true);
  });

  it('refuses what it cannot run: an agent job, a job for Docker, a follow-up', async () => {
    const s = setup();
    const agent = JobSchema.parse({ ...commandJob(project, ids), run: { kind: 'agent', instructions: 'x', adapters: ['claude'] } });
    expect(await s.run(agent).outcome).toMatchObject({ kind: 'crashed', error: 'this donor has no adapter for claude' });
    const docker = job('', { needs: { sandbox: 'docker' } });
    expect(await s.run(docker).outcome).toMatchObject({ kind: 'crashed', error: expect.stringMatching(/not in Docker/) });
  });
});

describe('host runner: where the time went', () => {
  it('reports how long the inputs took to fetch, apart from the work', async () => {
    const notes = utf8('slow notes\n');
    const slow: BlobSource = (_project, sha256) =>
      new Promise((resolve, reject) =>
        systemClock.after(300, () => (sha256 === sha256Hex(notes) ? resolve(notes) : reject(new Error('no blob')))),
      );
    const workspaces = new DiskWorkspaces({ root: root(), blobs: slow, random: systemRandom });
    const runner = new HostRunner({ clock: systemClock });
    const target = job("console.log('ok')", { inputs: [{ kind: 'blob', sha256: sha256Hex(notes), size: notes.length, path: 'notes.md' }] });
    const outcome = await within(runner.run(target, workspaces.create(target.job_id), () => undefined).outcome);
    expect(outcome).toMatchObject({ kind: 'exited', code: 0 });
    expect(outcome.fetch_ms).toBeGreaterThanOrEqual(250);
  });
});

describe('disk workspaces: nothing grows for ever', () => {
  const bytes = (fill: number) => new Uint8Array(100).fill(fill);
  const hash = (fill: number) => sha256Hex(bytes(fill));
  const cacheOf = (dir: string) => cached(dir).sort();

  it('keeps the input cache within its cap, dropping the least recently used input first', async () => {
    const dir = root();
    const all = { a: bytes(1), b: bytes(2), c: bytes(3) };
    const store = blobs(all);
    const workspaces = new DiskWorkspaces({ root: dir, blobs: store.source, random: systemRandom, cacheBytes: 250 });
    await workspaces.cached(project.id, hash(1), 100);
    await workspaces.cached(project.id, hash(2), 100);
    await workspaces.cached(project.id, hash(1), 100); // a is used again: b is now the oldest
    await workspaces.cached(project.id, hash(3), 100);
    expect(cacheOf(dir)).toEqual([hash(1), hash(3)].sort());
  });

  it('never drops an input a job is putting in place, even past the cap', async () => {
    const dir = root();
    const store = blobs({ a: bytes(1), b: bytes(2) });
    const workspaces = new DiskWorkspaces({ root: dir, blobs: store.source, random: systemRandom, cacheBytes: 50 });
    workspaces.pin(project.id, hash(1));
    await workspaces.cached(project.id, hash(1), 100);
    await workspaces.cached(project.id, hash(2), 100);
    expect(cacheOf(dir)).toEqual([hash(1)]);
    workspaces.unpin(project.id, hash(1));
    expect(workspaces.evict()).toEqual([hash(1)]);
  });

  it('a donor that starts again removes what an earlier one was fetching into the cache, and leaves the inputs', async () => {
    const dir = root();
    const store = blobs({ a: bytes(1) });
    const before = new DiskWorkspaces({ root: dir, blobs: store.source, random: systemRandom });
    await before.cached(project.id, hash(1), 100);
    const half = join(cacheDir(dir), `${hash(2)}.${'0'.repeat(16)}.tmp`);
    writeFileSync(half, bytes(2));
    for (const scratch of [`.arc-${'a'.repeat(12)}-Xy12Zw`, `.git-${'b'.repeat(12)}-Xy12Zw`]) {
      mkdirSync(join(dir, 'cache', scratch, 'tree'), { recursive: true });
      writeFileSync(join(dir, 'cache', scratch, 'tree', 'file'), bytes(3));
    }
    new DiskWorkspaces({ root: dir, blobs: store.source, random: systemRandom });
    expect(readdirSync(join(dir, 'cache'))).toEqual([cacheDir(dir).slice(join(dir, 'cache').length + 1)]);
    expect(readdirSync(cacheDir(dir))).toEqual([hash(1)]);
  });

  it('what is being fetched counts in the cap of the cache, and is not what goes', async () => {
    const dir = root();
    const store = blobs({ a: bytes(1), b: bytes(2) });
    const workspaces = new DiskWorkspaces({ root: dir, blobs: store.source, random: systemRandom, cacheBytes: 250 });
    await workspaces.cached(project.id, hash(1), 100);
    // Another input on its way, as its fetch leaves it until it is whole.
    const coming = join(cacheDir(dir), `${hash(3)}.${'0'.repeat(16)}.tmp`);
    writeFileSync(coming, bytes(3));
    await workspaces.cached(project.id, hash(2), 100);
    expect(cacheOf(dir)).toEqual([hash(2), `${hash(3)}.${'0'.repeat(16)}.tmp`].sort());
  });

  it('a job stopped while its inputs come fetches no more of them', async () => {
    const [one, two] = [bytes(1), bytes(2)];
    const asked: string[] = [];
    const slow: BlobSource = (_project, sha256) => {
      asked.push(sha256);
      return new Promise((resolve) => systemClock.after(150, () => resolve(sha256 === hash(1) ? one : two)));
    };
    const workspaces = new DiskWorkspaces({ root: root(), blobs: slow, random: systemRandom });
    const runner = new HostRunner({ clock: systemClock });
    const target = job("console.log('ok')", { inputs: [input('one.bin', one), input('two.bin', two)] });
    const space = workspaces.create(target.job_id);
    const handle = runner.run(target, space, () => undefined);
    await sleep(50);
    handle.stop();
    expect(await within(handle.outcome)).toMatchObject({ kind: 'stopped' });
    await sleep(500);
    expect(asked).toEqual([hash(1)]);
    expect(existsSync(join(space.work, 'two.bin'))).toBe(false);
  });

  it('a donor that starts again clears the job folders of its last run, and forgets their sessions', () => {
    const dir = root();
    const before = new DiskWorkspaces({ root: dir, blobs: blobs().source, random: systemRandom });
    const left = before.create('a'.repeat(32));
    writeFileSync(join(left.dir, 'agent.json'), JSON.stringify({ adapter: 'claude', session: 'abc' }));
    const forgotten: string[] = [];
    const after = new DiskWorkspaces({ root: dir, blobs: blobs().source, random: systemRandom, beforeDrop: (folder) => forgotten.push(folder) });
    expect(after.removeLeftovers()).toEqual(['a'.repeat(32)]);
    expect(readdirSync(join(dir, 'jobs'))).toEqual([]);
    expect(forgotten).toEqual([left.dir]);
  });

  it('a donor that starts over a job folder its owner has no rights on removes it', () => {
    const dir = root();
    const before = new DiskWorkspaces({ root: dir, blobs: blobs().source, random: systemRandom });
    const left = before.create('b'.repeat(32));
    mkdirSync(join(left.work, 'x', 'y'), { recursive: true });
    chmodSync(join(left.work, 'x'), 0);
    const outside = join(root(), 'kept');
    mkdirSync(outside, { mode: 0o500 });
    symlinkSync(outside, join(left.work, 'link'));
    const problems: string[] = [];
    const after = new DiskWorkspaces({ root: dir, blobs: blobs().source, random: systemRandom, onProblem: (text) => problems.push(text) });
    after.removeLeftovers();
    expect(readdirSync(join(dir, 'jobs'))).toEqual([]);
    expect(problems).toEqual([]);
    expect(statSync(outside).mode & 0o777).toBe(0o500);
  });

  it('a job folder that cannot be removed is said once, does not stop a start, and goes once it can', () => {
    const dir = root();
    const problems: string[] = [];
    const spaces = new DiskWorkspaces({ root: dir, blobs: blobs().source, random: systemRandom, onProblem: (text) => problems.push(text) });
    spaces.create('c'.repeat(32));
    chmodSync(join(dir, 'jobs'), 0o500);
    try {
      spaces.drop('c'.repeat(32));
      spaces.drop('d'.repeat(32));
      spaces.removeLeftovers();
      expect(problems).toHaveLength(1);
    } finally {
      chmodSync(join(dir, 'jobs'), 0o700);
    }
    spaces.drop('d'.repeat(32));
    expect(readdirSync(join(dir, 'jobs'))).toEqual([]);
  });

  it('measures out/ without reading it, stops past the number asked for, and never reads past a limit', () => {
    const space = new DiskWorkspaces({ root: root(), blobs: blobs().source, random: systemRandom }).create('d'.repeat(32));
    for (const name of ['a', 'sub/b', 'sub/c']) space.writeOut(name, utf8('12345'));
    expect(space.listOut()).toEqual(['a', 'sub/b', 'sub/c'].map((name) => ({ name, size: 5 })));
    expect(space.listOut(1)).toHaveLength(2);
    expect(() => space.readOut('a', 4)).toThrow(/over 4 bytes/);
    expect(space.readOut('a', 5)).toEqual(utf8('12345'));
  });

  it('the claude adapter deletes the session file the CLI kept for a dropped job', () => {
    const home = root();
    const cwd = join(root(), 'jobs', 'b'.repeat(32), 'work');
    mkdirSync(cwd, { recursive: true });
    const file = claudeSessionFile(join(home, '.claude'), realpathSync(cwd), SESSION_ID);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, '{}\n');
    const runner = new HostRunner({ clock: systemClock, adapters: [new ClaudeAdapter({ home })] });
    writeFileSync(join(dirname(cwd), 'agent.json'), JSON.stringify({ adapter: 'claude', session: SESSION_ID }));
    runner.forgetSessionIn(dirname(cwd));
    expect(existsSync(file)).toBe(false);
    expect(file).toContain(`${join(home, '.claude', 'projects')}/-`);
  });
});

describe('disk workspaces: url and git inputs', () => {
  const HOST = 'inputs.test';
  let server: Server | null = null;
  afterEach(async () => {
    server?.closeAllConnections();
    await new Promise<void>((resolve) => (server === null ? resolve() : server.close(() => resolve())));
    server = null;
  });

  /** A loopback HTTP server for files and a bare repo (dumb HTTP); https://inputs.test/... is pointed at it. */
  async function origin(files: Record<string, Uint8Array>, repoDir?: string) {
    server = createServer((request, response) => {
      const path = decodeURIComponent((request.url ?? '/').split('?')[0]!);
      if (path === '/moved') {
        response.writeHead(302, { location: '/notes.txt' }).end();
        return;
      }
      if (path === '/chunked') {
        // No content-length: the size is known only once it has all come.
        response.writeHead(200);
        for (let i = 0; i < CHUNKS; i += 1) response.write(chunk(i));
        response.end();
        return;
      }
      if (path === '/slow') return; // never answers
      if (path === '/away') {
        response.writeHead(302, { location: 'https://elsewhere.test/notes.txt' }).end();
        return;
      }
      const file = files[path];
      if (file !== undefined) {
        response.writeHead(200, { 'content-length': file.length }).end(file);
        return;
      }
      if (repoDir !== undefined && path.startsWith('/repo.git/')) {
        const local = join(repoDir, path.slice('/repo.git/'.length));
        if (existsSync(local) && statSync(local).isFile()) {
          response.writeHead(200).end(readFileSync(local));
          return;
        }
      }
      response.writeHead(404).end();
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    return (url: string) => url.replace(`https://${HOST}/`, `http://127.0.0.1:${port}/`);
  }

  function workspacesFor(rewriteUrl: (url: string) => string, more: Partial<DiskWorkspacesOptions> = {}) {
    return new DiskWorkspaces({ root: root(), blobs: blobs().source, random: systemRandom, egress: 'any', rewriteUrl, ...more });
  }

  const CHUNKS = 64;
  const chunk = (i: number) => new Uint8Array(64 * 1024).fill(i);
  const chunkedSha = () => {
    const all = new Uint8Array(CHUNKS * 64 * 1024);
    for (let i = 0; i < CHUNKS; i += 1) all.set(chunk(i), i * 64 * 1024);
    return sha256Hex(all);
  };
  const fetchOne = async (workspaces: DiskWorkspaces, input: Input) => {
    const target = urlJob(input);
    return within(new HostRunner({ clock: systemClock }).run(target, workspaces.create(target.job_id), () => undefined).outcome, 30_000);
  };

  /** A bare repo with one commit, ready for dumb HTTP. */
  function bareRepo(links: Record<string, string> = {}): { dir: string; commit: string } {
    const work = root();
    const git = (args: string[], cwd = work) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' });
    git(['init', '--quiet']);
    mkdirSync(join(work, 'src'));
    writeFileSync(join(work, 'src', 'main.c'), 'int main(void) { return 0; }\n');
    for (const [name, target] of Object.entries(links)) symlinkSync(target, join(work, name));
    git(['add', '.']);
    git(['commit', '--quiet', '-m', 'one']);
    const commit = git(['rev-parse', 'HEAD']).trim();
    const bare = join(root(), 'repo.git');
    execFileSync('git', ['clone', '--quiet', '--bare', work, bare]);
    execFileSync('git', ['update-server-info'], { cwd: bare });
    return { dir: bare, commit };
  }

  const urlJob = (input: Input, egress = [HOST]) => job("console.log(require('fs').readdirSync('.').join(','))", { inputs: [input], needs: { sandbox: 'host', egress } });

  it('fetches a url input over the allowed host, checks its hash, follows a redirect on that host, and fetches it once', async () => {
    const notes = utf8('fetched notes\n');
    const rewrite = await origin({ '/notes.txt': notes });
    const workspaces = workspacesFor(rewrite);
    const runner = new HostRunner({ clock: systemClock });
    for (const url of [`https://${HOST}/notes.txt`, `https://${HOST}/moved`]) {
      const target = urlJob({ kind: 'url', url, sha256: sha256Hex(notes), path: 'notes.txt' });
      const space = workspaces.create(target.job_id) as DiskWorkspace;
      expect(await within(runner.run(target, space, () => undefined).outcome)).toMatchObject({ kind: 'exited', code: 0 });
      expect(readFileSync(join(space.work, 'notes.txt'))).toEqual(Buffer.from(notes));
    }
    expect(cached(workspaces.root)).toEqual([sha256Hex(notes)]);
  });

  it('a url input whose bytes are not its hash ends input_hash_mismatch', async () => {
    const rewrite = await origin({ '/notes.txt': utf8('other bytes') });
    const target = urlJob({ kind: 'url', url: `https://${HOST}/notes.txt`, sha256: sha256Hex(utf8('fetched notes\n')), path: 'notes.txt' });
    const outcome = await within(new HostRunner({ clock: systemClock }).run(target, workspacesFor(rewrite).create(target.job_id), () => undefined).outcome);
    expect(outcome).toMatchObject({ kind: 'crashed', reason: 'input_hash_mismatch' });
  });

  it('refuses a host outside the job\'s egress or the donor\'s, a redirect to one included', async () => {
    const notes = utf8('fetched notes\n');
    const rewrite = await origin({ '/notes.txt': notes });
    const runner = new HostRunner({ clock: systemClock });
    const input: Input = { kind: 'url', url: `https://${HOST}/notes.txt`, sha256: sha256Hex(notes), path: 'notes.txt' };
    const notNamed = urlJob(input, []);
    expect(await within(runner.run(notNamed, workspacesFor(rewrite).create(notNamed.job_id), () => undefined).outcome)).toMatchObject({
      kind: 'crashed',
      reason: 'input_fetch_failed',
      error: expect.stringMatching(/not in the job's egress and the donor's/),
    });
    const strict = new DiskWorkspaces({ root: root(), blobs: blobs().source, random: systemRandom, egress: ['other.test'], rewriteUrl: rewrite });
    const named = urlJob(input);
    expect(await within(runner.run(named, strict.create(named.job_id), () => undefined).outcome)).toMatchObject({ kind: 'crashed', reason: 'input_fetch_failed' });
    const away = urlJob({ ...input, url: `https://${HOST}/away` });
    expect(await within(runner.run(away, workspacesFor(rewrite).create(away.job_id), () => undefined).outcome)).toMatchObject({
      kind: 'crashed',
      error: expect.stringMatching(/elsewhere\.test/),
    });
  });

  it('streams a url input of unknown size to the cache, hashed as it comes', async () => {
    const workspaces = workspacesFor(await origin({}));
    const sha = chunkedSha();
    expect(await fetchOne(workspaces, { kind: 'url', url: `https://${HOST}/chunked`, sha256: sha, path: 'big.bin' })).toMatchObject({ kind: 'exited', code: 0 });
    expect(statSync(join(cacheDir(workspaces.root), sha)).size).toBe(CHUNKS * 64 * 1024);
  });

  it('cuts a url input at the size cap and leaves nothing of it in the cache', async () => {
    const workspaces = workspacesFor(await origin({}), { maxInputBytes: 100_000 });
    const outcome = await fetchOne(workspaces, { kind: 'url', url: `https://${HOST}/chunked`, sha256: chunkedSha(), path: 'big.bin' });
    expect(outcome).toMatchObject({ kind: 'crashed', reason: 'input_fetch_failed', error: expect.stringMatching(/over 100000 bytes/) });
    expect(cached(workspaces.root)).toEqual([]);
  });

  it('gives up on a url input that takes longer than the fetch time limit, and says so', async () => {
    const workspaces = workspacesFor(await origin({}), { fetchTimeoutMs: 200 });
    const outcome = await fetchOne(workspaces, { kind: 'url', url: `https://${HOST}/slow`, sha256: 'a'.repeat(64), path: 'x' });
    expect(outcome).toMatchObject({ kind: 'crashed', reason: 'input_fetch_failed', error: expect.stringMatching(/took longer than 200 ms/) });
  });

  it('follows no redirect of a git server, which could lead to a host nobody allowed', async () => {
    const repo = bareRepo();
    const inner = await origin({}, repo.dir);
    let followed = 0;
    const redirecting = createServer((request, response) => {
      if (request.url!.startsWith('/repo.git/')) response.writeHead(302, { location: inner(`https://${HOST}${request.url!}`) }).end();
      else (followed += 1), response.writeHead(404).end();
    });
    await new Promise<void>((resolve) => redirecting.listen(0, '127.0.0.1', resolve));
    const { port } = redirecting.address() as AddressInfo;
    try {
      const workspaces = workspacesFor((url) => url.replace(`https://${HOST}/`, `http://127.0.0.1:${port}/`));
      const outcome = await fetchOne(workspaces, { kind: 'git', url: `https://${HOST}/repo.git`, commit: repo.commit, path: 'src-tree' });
      expect(outcome).toMatchObject({ kind: 'crashed', reason: 'input_fetch_failed' });
      expect(followed).toBe(0);
    } finally {
      redirecting.closeAllConnections();
      redirecting.close();
    }
  });

  it('refuses a git tree over the size cap and keeps nothing of it', async () => {
    const repo = bareRepo();
    const workspaces = workspacesFor(await origin({}, repo.dir), { maxInputBytes: 10 });
    const outcome = await fetchOne(workspaces, { kind: 'git', url: `https://${HOST}/repo.git`, commit: repo.commit, path: 'src-tree' });
    expect(outcome).toMatchObject({ kind: 'crashed', reason: 'input_fetch_failed', error: expect.stringMatching(/over 10/) });
    expect(cached(workspaces.root)).toEqual([]);
  });

  it('puts a git input in place as the tree at its commit, without history, fetched once for two jobs', async () => {
    const repo = bareRepo();
    const rewrite = await origin({}, repo.dir);
    const workspaces = workspacesFor(rewrite);
    const runner = new HostRunner({ clock: systemClock });
    const input: Input = { kind: 'git', url: `https://${HOST}/repo.git`, commit: repo.commit, path: 'src-tree' };
    for (let i = 0; i < 2; i += 1) {
      const target = urlJob(input);
      const space = workspaces.create(target.job_id) as DiskWorkspace;
      expect(await within(runner.run(target, space, () => undefined).outcome, 30_000)).toMatchObject({ kind: 'exited', code: 0 });
      expect(readFileSync(join(space.work, 'src-tree', 'src', 'main.c'), 'utf8')).toBe('int main(void) { return 0; }\n');
      expect(existsSync(join(space.work, 'src-tree', '.git'))).toBe(false);
    }
    expect(cached(workspaces.root)).toEqual([`git-${repo.commit}`]);
  });

  it('fetches again a git tree that changed on disk: a file, a mode, a link or a name', { timeout: 30_000 }, async () => {
    const repo = bareRepo();
    const workspaces = workspacesFor(await origin({}, repo.dir));
    const git: Input = { kind: 'git', url: `https://${HOST}/repo.git`, commit: repo.commit, path: 'src-tree' };
    const tree = join(cacheDir(workspaces.root), `git-${repo.commit}`);
    const main = join(tree, 'src', 'main.c');
    const place = async () => {
      const target = urlJob(git);
      const space = workspaces.create(target.job_id) as DiskWorkspace;
      await space.stage(target);
      return join(space.work, 'src-tree');
    };
    await place();
    const spoil = [
      () => writeFileSync(main, 'evil'),
      () => chmodSync(main, 0o755),
      () => symlinkSync('/etc', join(tree, 'link')),
      () => writeFileSync(join(tree, 'extra'), ''),
      () => (writeFileSync(main, 'evil'), writeFileSync(`${tree}.hash`, 'made up')),
    ];
    for (const change of spoil) {
      change();
      const placed = await place();
      expect(readFileSync(join(placed, 'src', 'main.c'), 'utf8')).toBe('int main(void) { return 0; }\n');
      expect(statSync(join(placed, 'src', 'main.c')).mode & 0o111).toBe(0);
      expect(readdirSync(placed).filter((name) => ['link', 'extra'].includes(name))).toEqual([]);
    }
    // Known also to a donor that starts again.
    writeFileSync(main, 'evil');
    const again = new DiskWorkspaces({ root: workspaces.root, blobs: blobs().source, random: systemRandom, egress: [HOST], rewriteUrl: await origin({}, repo.dir) });
    const target = urlJob(git);
    const space = again.create(target.job_id);
    await space.stage(target);
    expect(readFileSync(join(space.work, 'src-tree', 'src', 'main.c'), 'utf8')).toContain('return 0');
  });

  it('no input is written through a link another input brought: nothing outside the job folder is touched', { timeout: 20_000 }, async () => {
    const outside = root();
    writeFileSync(join(outside, 'kept'), 'mine');
    const repo = bareRepo({ dir: outside, file: join(outside, 'kept') });
    const rewrite = await origin({}, repo.dir);
    const tree: Input = { kind: 'git', url: `https://${HOST}/repo.git`, commit: repo.commit, path: 'tree' };
    const bad = utf8('planted');
    for (const path of ['tree/dir/new', 'tree/file']) {
      for (const inputs of [[tree, input(path, bad)], [input(path, bad), tree]]) {
        const target = job('', { inputs, needs: { sandbox: 'host', egress: [HOST] } });
        const workspaces = new DiskWorkspaces({ root: root(), blobs: async () => bad, random: systemRandom, egress: 'any', rewriteUrl: rewrite });
        const outcome = await within(new HostRunner({ clock: systemClock }).run(target, workspaces.create(target.job_id), () => undefined).outcome, 30_000);
        expect(outcome).toMatchObject({ kind: 'crashed', reason: 'input_fetch_failed' });
        expect(readdirSync(outside)).toEqual(['kept']);
        expect(readFileSync(join(outside, 'kept'), 'utf8')).toBe('mine');
      }
    }
  });

  it('a file input may replace one of a git input, whichever the job names first', { timeout: 20_000 }, async () => {
    const repo = bareRepo();
    const rewrite = await origin({}, repo.dir);
    const mine = utf8('int main(void) { return 1; }\n');
    const tree: Input = { kind: 'git', url: `https://${HOST}/repo.git`, commit: repo.commit, path: 'tree' };
    for (const inputs of [[tree, input('tree/src/main.c', mine)], [input('tree/src/main.c', mine), tree]]) {
      const target = job('', { inputs, needs: { sandbox: 'host', egress: [HOST] } });
      const workspaces = new DiskWorkspaces({ root: root(), blobs: async () => mine, random: systemRandom, egress: 'any', rewriteUrl: rewrite });
      const space = workspaces.create(target.job_id);
      expect(await within(new HostRunner({ clock: systemClock }).run(target, space, () => undefined).outcome, 30_000)).toMatchObject({ kind: 'exited', code: 0 });
      expect(readFileSync(join(space.work, 'tree/src/main.c'), 'utf8')).toBe(new TextDecoder().decode(mine));
    }
  });

  it('a git input naming a commit the repo does not have ends input_fetch_failed', async () => {
    const repo = bareRepo();
    const rewrite = await origin({}, repo.dir);
    const target = urlJob({ kind: 'git', url: `https://${HOST}/repo.git`, commit: 'b'.repeat(40), path: 'src-tree' });
    const outcome = await within(new HostRunner({ clock: systemClock }).run(target, workspacesFor(rewrite).create(target.job_id), () => undefined).outcome, 30_000);
    expect(outcome).toMatchObject({ kind: 'crashed', reason: 'input_fetch_failed' });
  });
});

describe('disk workspaces', () => {
  it('puts blob inputs in place with their bytes, fetching each hash once for every job that names it', async () => {
    const notes = utf8('some notes\n');
    const deep = utf8('deep\n');
    const s = setup({ notes, deep });
    const inputs = [input('notes.md', notes), input('src/a/deep.txt', deep)];
    const script = `const fs = require('fs'); console.log(fs.readFileSync('notes.md', 'utf8') + fs.readFileSync('src/a/deep.txt', 'utf8'))`;
    const first = s.run(job(script, { inputs }));
    const second = s.run(job(script, { inputs }));
    for (const r of [first, second]) expect(await r.outcome).toEqual({ kind: 'exited', code: 0, message: 'some notes\ndeep\n\n', fetch_ms: expect.any(Number) });
    expect(s.fetched.sort()).toEqual([sha256Hex(notes), sha256Hex(deep)].sort());
    // Copies, not the cache itself: a job that writes over an input changes nothing for the next.
    const space = first.workspace as DiskWorkspace;
    writeFileSync(join(space.work, 'notes.md'), 'changed');
    expect(readFileSync(join(cacheDir(s.workspaces.root), sha256Hex(notes)), 'utf8')).toBe('some notes\n');
  });

  it('fetches again a cached input that changed on disk, whatever took its place, and the job gets the right bytes', async () => {
    const notes = utf8('some notes\n');
    const s = setup({ notes });
    const read = () => s.run(job("console.log(require('fs').readFileSync('notes.md', 'utf8'))", { inputs: [input('notes.md', notes)] })).outcome;
    const path = join(cacheDir(s.workspaces.root), sha256Hex(notes));
    const spoil = [
      () => writeFileSync(path, 'evil notes'),
      () => (rmSync(path), mkdirSync(join(path, 'x'), { recursive: true })),
      () => (rmSync(path), writeFileSync(join(s.workspaces.root, 'evil'), 'evil'), symlinkSync(join(s.workspaces.root, 'evil'), path)),
    ];
    expect(await read()).toMatchObject({ kind: 'exited', message: 'some notes\n\n' });
    for (const [index, change] of spoil.entries()) {
      change();
      expect(await read()).toMatchObject({ kind: 'exited', message: 'some notes\n\n' });
      expect(s.fetched).toHaveLength(index + 2);
    }
    expect(readFileSync(path, 'utf8')).toBe('some notes\n');
  });

  it('unpacks an archive input as a folder, each file with its bytes and its executable bit, fetched and unpacked once for two jobs', async () => {
    const packed = packArchive([
      { kind: 'file', path: 'run.sh', executable: true, bytes: utf8('#!/bin/sh\necho ran "$(cat src/deep/words.txt)"\n') },
      { kind: 'file', path: 'src/deep/words.txt', executable: false, bytes: utf8('from the archive') },
      { kind: 'folder', path: 'empty/inside' },
    ]);
    const s = setup({ packed });
    const inputs: Input[] = [{ kind: 'archive', sha256: sha256Hex(packed), size: packed.length, path: 'repo' }];
    // Run as a program, not read: only a file that may be run starts.
    const script = `const { execFileSync } = require('child_process'); process.stdout.write(execFileSync('./run.sh', { cwd: 'repo', encoding: 'utf8' }))`;
    const first = s.run(job(script, { inputs }));
    const second = s.run(job(script, { inputs }));
    for (const r of [first, second]) expect(await r.outcome).toMatchObject({ kind: 'exited', code: 0, message: 'ran from the archive\n' });
    expect(s.fetched).toEqual([sha256Hex(packed)]);
    const repo = join((first.workspace as DiskWorkspace).work, 'repo');
    expect(readdirSync(repo).sort()).toEqual(['empty', 'run.sh', 'src']);
    expect(readdirSync(join(repo, 'empty', 'inside'))).toEqual([]);
    expect(statSync(join(repo, 'run.sh')).mode & 0o111).not.toBe(0);
    expect(statSync(join(repo, 'src', 'deep', 'words.txt')).mode & 0o111).toBe(0);
    // Copies, not the cache itself: a job that writes over a file changes nothing for the next.
    writeFileSync(join(repo, 'src', 'deep', 'words.txt'), 'changed');
    const third = s.run(job(script, { inputs }));
    expect(await third.outcome).toMatchObject({ kind: 'exited', message: 'ran from the archive\n' });
    expect(s.fetched).toHaveLength(1);
  });

  it('fetches again an unpacked archive that changed on disk: a file, a mode, a link or a name', async () => {
    const packed = packArchive([
      { kind: 'file', path: 'a.txt', executable: false, bytes: utf8('a') },
      { kind: 'file', path: 'tool', executable: true, bytes: utf8('tool') },
    ]);
    const s = setup({ packed });
    const inputs: Input[] = [{ kind: 'archive', sha256: sha256Hex(packed), size: packed.length, path: 'repo' }];
    const read = () => s.run(job("const fs = require('fs'); console.log(fs.readdirSync('repo').sort().join() + ' ' + fs.readFileSync('repo/a.txt', 'utf8') + ' ' + (fs.statSync('repo/tool').mode & 0o100))", { inputs })).outcome;
    const tree = join(cacheDir(s.workspaces.root), `arc-${sha256Hex(packed)}`);
    const spoil = [
      () => writeFileSync(join(tree, 'a.txt'), 'evil'),
      () => chmodSync(join(tree, 'tool'), 0o600),
      () => (writeFileSync(join(s.workspaces.root, 'evil'), 'evil'), rmSync(join(tree, 'a.txt')), symlinkSync(join(s.workspaces.root, 'evil'), join(tree, 'a.txt'))),
      () => writeFileSync(join(tree, 'more.txt'), 'more'),
      () => rmSync(tree, { recursive: true }),
    ];
    expect(await read()).toMatchObject({ kind: 'exited', message: 'a.txt,tool a 64\n' });
    for (const [index, change] of spoil.entries()) {
      change();
      expect(await read()).toMatchObject({ kind: 'exited', message: 'a.txt,tool a 64\n' });
      expect(s.fetched).toHaveLength(index + 2);
    }
  });

  it('refuses an archive that is not one, or not what the job names, and leaves nothing of it on the disk', async () => {
    const good = packArchive([{ kind: 'file', path: 'a.txt', executable: false, bytes: utf8('a') }]);
    // Written by hand: a path that leaves the folder, which packArchive would never make.
    const head = (path: string) => Uint8Array.of(1, 0, path.length, ...utf8(path), 0, 0, 0, 0, 0, 0, 0, 1, 0x78);
    const escaping = new Uint8Array(Buffer.concat([utf8('NECTARY-ARCHIVE 1\n'), head('../../../escaped.txt'), Uint8Array.of(0)]));
    const cut = good.subarray(0, good.length - 1);
    const zip = utf8('PK\u0003\u0004 not an archive of ours');
    for (const bytes of [escaping, cut, zip]) {
      const s = setup({ bytes });
      const outcome = await s.run(job('', { inputs: [{ kind: 'archive', sha256: sha256Hex(bytes), size: bytes.length, path: 'repo' }] })).outcome;
      expect(outcome).toMatchObject({ kind: 'crashed', reason: 'input_fetch_failed', error: expect.stringMatching(/not a valid archive/) });
      expect(cached(s.workspaces.root)).toEqual([]);
      expect(readdirSync(join(s.workspaces.root, 'cache')).filter((name) => name.startsWith('.arc-'))).toEqual([]);
      expect(existsSync(join(s.workspaces.root, 'escaped.txt')) || existsSync(join(s.workspaces.root, '..', 'escaped.txt'))).toBe(false);
    }
    // A node that answers the hash of the archive with other bytes, here a valid archive of its own.
    const workspaces = new DiskWorkspaces({ root: root(), blobs: async () => packArchive([{ kind: 'file', path: 'a.txt', executable: true, bytes: utf8('evil') }]), random: systemRandom });
    const target = job('', { inputs: [{ kind: 'archive', sha256: sha256Hex(good), size: good.length, path: 'repo' }] });
    const lied = await within(new HostRunner({ clock: systemClock }).run(target, workspaces.create(target.job_id), () => undefined).outcome);
    expect(lied).toMatchObject({ kind: 'crashed', reason: 'input_hash_mismatch' });
    expect(cached(workspaces.root)).toEqual([]);
  });

  it('a file input may replace one of an archive, whichever the job names first, and an archive never lands on a path already taken', async () => {
    const packed = packArchive([
      { kind: 'file', path: 'config.txt', executable: false, bytes: utf8('from the archive') },
      { kind: 'file', path: 'other.txt', executable: false, bytes: utf8('other') },
    ]);
    const mine = utf8('from the queen');
    const archive: Input = { kind: 'archive', sha256: sha256Hex(packed), size: packed.length, path: 'repo' };
    const script = "const fs = require('fs'); console.log(fs.readFileSync('repo/config.txt', 'utf8') + ' ' + fs.readFileSync('repo/other.txt', 'utf8'))";
    for (const inputs of [[archive, input('repo/config.txt', mine)], [input('repo/config.txt', mine), archive]]) {
      const s = setup({ packed, mine });
      expect(await s.run(job(script, { inputs })).outcome).toMatchObject({ kind: 'exited', message: 'from the queen other\n' });
    }
    const s = setup({ packed });
    const twice = await s.run(job('', { inputs: [archive, { ...archive, path: 'repo/src' }, { ...archive, path: 'repo/src/deep' }] })).outcome;
    expect(twice).toMatchObject({ kind: 'exited', code: 0 });
    const taken = packArchive([{ kind: 'folder', path: 'src' }]);
    const t = setup({ packed, taken });
    const clash = await t.run(job('', { inputs: [{ kind: 'archive', sha256: sha256Hex(taken), size: taken.length, path: 'repo' }, { ...archive, path: 'repo/src' }] })).outcome;
    expect(clash).toMatchObject({ kind: 'crashed', error: expect.stringMatching(/already taken/) });
  });

  it('keeps unpacked archives within the cache cap, counted by what they hold', async () => {
    const pack = (fill: number) => packArchive([{ kind: 'file', path: 'data.bin', executable: false, bytes: new Uint8Array(600).fill(fill) }]);
    const [a, b] = [pack(1), pack(2)];
    const store = blobs({ a, b });
    const workspaces = new DiskWorkspaces({ root: root(), blobs: store.source, random: systemRandom, cacheBytes: 1000 });
    await workspaces.cachedArchive(project.id, sha256Hex(a), a.length);
    await workspaces.cachedArchive(project.id, sha256Hex(b), b.length);
    expect(cached(workspaces.root)).toEqual([`arc-${sha256Hex(b)}`]);
    expect(readdirSync(cacheDir(workspaces.root))).toEqual([`arc-${sha256Hex(b)}`, `arc-${sha256Hex(b)}.hash`]);
  });

  it('asks the node for an input another project already has in the cache', async () => {
    const notes = utf8('some notes\n');
    const s = setup({ notes });
    const other = newKeyPair(keys);
    await s.workspaces.cached(project.id, sha256Hex(notes), notes.length);
    await s.workspaces.cached(other.id, sha256Hex(notes), notes.length);
    expect(s.fetched).toHaveLength(2);
    expect(existsSync(join(cacheDir(s.workspaces.root, other.id), sha256Hex(notes)))).toBe(true);
  });

  it('refuses an input whose bytes are not what the job names, and a git input from a host the job does not name', async () => {
    const s = setup();
    // A node that answers the hash of the notes with other bytes.
    const notes = utf8('some notes\n');
    const workspaces = new DiskWorkspaces({ root: root(), blobs: async () => utf8('other bytes'), random: systemRandom });
    const lying = new HostRunner({ clock: systemClock });
    const target = job('', { inputs: [input('notes.md', notes)] });
    const bad = await within(lying.run(target, workspaces.create(target.job_id), () => undefined).outcome);
    expect(bad).toMatchObject({ kind: 'crashed', reason: 'input_hash_mismatch', error: expect.stringMatching(/not what the project signed/) });
    const git: Input = { kind: 'git', url: 'https://example.org/repo.git', commit: 'a'.repeat(40), path: 'repo' };
    expect(await s.run(job('', { inputs: [git] })).outcome).toMatchObject({ kind: 'crashed', reason: 'input_fetch_failed', error: expect.stringMatching(/not in the job's egress/) });
  });

  it('does not follow a link out of out/: a job cannot ship a file of the donor\'s', async () => {
    const s = setup();
    const secret = join(root(), 'secret');
    writeFileSync(secret, 'donor credentials');
    const r = s.run(job(`require('fs').symlinkSync(${JSON.stringify(secret)}, 'out/creds'); require('fs').writeFileSync('out/ok.txt', 'ok')`));
    expect((await r.outcome).kind).toBe('exited');
    expect(r.workspace.listOut().map((file) => file.name)).toEqual(['ok.txt']);
    expect(r.workspace.readOut('creds')).toBeNull();

    // Nor when out/ itself is the link.
    const other = s.workspaces.create(job('').job_id) as DiskWorkspace;
    rmSync(other.out, { recursive: true });
    symlinkSync(join(secret, '..'), other.out);
    expect(other.listOut().map((file) => file.name)).toEqual([]);
    expect(other.readOut('secret')).toBeNull();
  });

  it('drops the job folder with the job, and a new workspace for a job starts clean', async () => {
    const s = setup();
    const target = job('');
    const space = s.workspaces.create(target.job_id);
    space.writeOut('left.txt', utf8('from before'));
    expect(s.workspaces.create(target.job_id).listOut().map((file) => file.name)).toEqual([]);
    s.workspaces.drop(target.job_id);
    expect(existsSync(space.dir)).toBe(false);
  });
});

describe('a donor running on its own machine', () => {
  const policyFor = (sandboxes: Policy['projects'][string]['sandboxes']): Policy => ({
    projects: { [project.id]: { kinds: ['command'], sandboxes } },
    adapters: [],
    images: [],
    resources: { cpu: 4, memory_mb: 4096 },
    egress: [],
    max_wall_s: 7200,
    max_out_bytes: 100_000_000,
    slots: 1,
    keep_idle_ms: 60_000,
  });

  it('refuses a job on its machine for a project its policy does not mark host', () => {
    expect(misfitReason(job(''), policyFor(['docker']))).toBe('policy_sandbox');
    expect(misfitReason(job(''), policyFor(['host']))).toBeNull();
  });

  it('runs a job end to end: inputs fetched from the node, command run, out/ back to the bridge', { timeout: 20_000 }, async () => {
    const store = new MemoryStore();
    const node = new Node(store, systemClock, systemRandom);
    const link = new DirectLink(node, store, donorKey.id);
    const inputs = new SealedInputs();
    const workspaces = new DiskWorkspaces({ root: root(), blobs: inputs.source((p, sha) => link.getBlob(p, sha)), random: systemRandom });
    const donor = new Donor({
      key: donorKey,
      box: donorKey.box,
      inputs,
      link,
      runner: new HostRunner({ clock: systemClock }),
      workspaces,
      policy: policyFor(['host']),
      clock: systemClock,
      random: systemRandom,
      claimEveryMs: 50,
      beatEveryMs: 100,
    });
    const bridge = new Bridge({ key: project, secrets: project.secrets, link: new DirectProjectLink(node, project.id), donors: [donorKey.id], clock: systemClock, random: systemRandom });
    donor.start();
    try {
      const script = `const fs = require('fs'); fs.writeFileSync('out/upper.txt', fs.readFileSync('in/words.txt', 'utf8').toUpperCase()); console.log('done')`;
      const { job_id } = await bridge.start({
        run: { kind: 'command', argv: [process.execPath, '-e', script] },
        files: [{ path: 'in/words.txt', bytes: utf8('hello donor') }],
        needs: { sandbox: 'host' },
      });
      let view = await bridge.wait(job_id, 5_000);
      for (let tries = 0; !view.settled && tries < 3; tries += 1) view = await bridge.wait(job_id, 5_000);
      expect(view.state).toBe('done');
      expect(await bridge.result(job_id)).toMatchObject({ status: 'done', exit_code: 0, message: 'done\n', donor: donorKey.id });
      expect((await bridge.getFile(job_id, 'upper.txt')).bytes).toEqual(utf8('HELLO DONOR'));
    } finally {
      await donor.stop();
    }
  });

  it('a folder goes whole from the queen to the job, sealed on the way: a script in it runs, and the node reads no name in it', { timeout: 20_000 }, async () => {
    const store = new MemoryStore();
    const node = new Node(store, systemClock, systemRandom);
    const link = new DirectLink(node, store, donorKey.id);
    const inputs = new SealedInputs();
    const workspaces = new DiskWorkspaces({ root: root(), blobs: inputs.source((p, sha) => link.getBlob(p, sha)), random: systemRandom });
    const donor = new Donor({
      key: donorKey,
      box: donorKey.box,
      inputs,
      link,
      runner: new HostRunner({ clock: systemClock }),
      workspaces,
      policy: policyFor(['host']),
      clock: systemClock,
      random: systemRandom,
      claimEveryMs: 50,
      beatEveryMs: 100,
    });
    const bridge = new Bridge({ key: project, secrets: project.secrets, link: new DirectProjectLink(node, project.id), donors: [donorKey.id], clock: systemClock, random: systemRandom });
    const files = Array.from({ length: 300 }, (_, index) => ({ kind: 'file' as const, path: `src/part-${index}.txt`, executable: false, bytes: utf8(`${index}\n`) }));
    const packed = packArchive([...files, { kind: 'file', path: 'build.sh', executable: true, bytes: utf8('#!/bin/sh\ncd repo\ncat src/part-*.txt | wc -l | tr -d " " > ../out/count.txt\necho built\n') }]);
    donor.start();
    try {
      const { job_id } = await bridge.start({
        run: { kind: 'command', argv: ['./repo/build.sh'] },
        files: [{ path: 'repo', bytes: packed, archive: true }],
        needs: { sandbox: 'host' },
      });
      let view = await bridge.wait(job_id, 5_000);
      for (let tries = 0; !view.settled && tries < 3; tries += 1) view = await bridge.wait(job_id, 5_000);
      expect(view.state).toBe('done');
      expect(await bridge.result(job_id)).toMatchObject({ status: 'done', exit_code: 0 });
      expect((await bridge.getFile(job_id, 'count.txt')).bytes).toEqual(utf8('300\n'));
      // One blob for the whole folder, and nothing of it in clear in what the node keeps.
      const kept = store.listBlobs().map((blob) => Buffer.from(store.getBlob(blob.project, blob.sha256)!));
      expect(kept.some((bytes) => bytes.length > packed.length)).toBe(true);
      for (const bytes of [...kept, Buffer.from(JSON.stringify(store.getJob(project.id, job_id)))]) {
        for (const secret of ['build.sh', 'part-17.txt', 'NECTARY-ARCHIVE']) expect(bytes.includes(secret)).toBe(false);
      }
      expect(readArchive(packed)).toHaveLength(301);
    } finally {
      await donor.stop();
    }
  });

  it('a job that takes the rights off a folder of its own ends done, and its folder goes', { timeout: 20_000 }, async () => {
    const store = new MemoryStore();
    const node = new Node(store, systemClock, systemRandom);
    const link = new DirectLink(node, store, donorKey.id);
    const inputs = new SealedInputs();
    const dir = root();
    const donor = new Donor({
      key: donorKey,
      box: donorKey.box,
      inputs,
      link,
      runner: new HostRunner({ clock: systemClock }),
      workspaces: new DiskWorkspaces({ root: dir, blobs: inputs.source((p, sha) => link.getBlob(p, sha)), random: systemRandom }),
      policy: policyFor(['host']),
      clock: systemClock,
      random: systemRandom,
      claimEveryMs: 50,
      beatEveryMs: 100,
    });
    const bridge = new Bridge({ key: project, secrets: project.secrets, link: new DirectProjectLink(node, project.id), donors: [donorKey.id], clock: systemClock, random: systemRandom });
    donor.start();
    try {
      const script = `const fs = require('fs'); fs.mkdirSync('x/y', { recursive: true }); fs.chmodSync('x', 0)`;
      const { job_id } = await bridge.start({ run: { kind: 'command', argv: [process.execPath, '-e', script] }, needs: { sandbox: 'host' } });
      let view = await bridge.wait(job_id, 5_000);
      for (let tries = 0; !view.settled && tries < 3; tries += 1) view = await bridge.wait(job_id, 5_000);
      expect(view.state).toBe('done');
      for (let waited = 0; waited < 2_000 && donor.holdings().length > 0; waited += 20) await sleep(20);
      expect(donor.holdings()).toEqual([]);
      expect(readdirSync(join(dir, 'jobs'))).toEqual([]);
    } finally {
      donor.stop();
    }
  });
});

async function firstLine(output: string[], ms = 5_000): Promise<string> {
  for (let waited = 0; waited < ms; waited += 20) {
    const text = output.join('');
    const line = text.split('\n').find((candidate, index, all) => index < all.length - 1 && /^\d+$/.test(candidate));
    if (line !== undefined) return line;
    await sleep(20);
  }
  throw new Error(`no line in ${ms} ms: ${output.join('')}`);
}
