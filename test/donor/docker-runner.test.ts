// The Docker runner, twice: with a stand-in `docker` that writes down how it was called (always),
// and with the real one (only where Docker answers and a busybox image is already there: a test
// never pulls). Real processes on the real clock, every wait bounded.

import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { containable, hostAdapters, hostPolicyProblem } from '../../src/cli/donor.ts';
import {
  type BlobSource,
  DEFAULT_RELAY_IMAGE,
  DiskWorkspaces,
  DockerRunner,
  type DockerRunnerOptions,
  isPublicAddress,
  misfitReason,
  parsePolicy,
  type Policy,
  type Runner,
  type RunOutcome,
  sandboxFor,
  SandboxRunner,
} from '../../src/donor/index.ts';
import { JobSchema, sha256Hex, utf8, type Job, type JobDraft } from '../../src/protocol/index.ts';
import { systemClock, systemRandom } from '../../src/runtime/index.ts';
import { agentJob, commandJob, newKeyPair, SeededRandom } from '../../src/testkit/index.ts';

const keys = new SeededRandom(4242);
const project = newKeyPair(keys);
const FAKE_IMAGE = `registry.example/tools@sha256:${'a'.repeat(64)}`;
const OTHER_IMAGE = `registry.example/other@sha256:${'b'.repeat(64)}`;

const dirs: string[] = [];
const servers: Server[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function root(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nectary-docker-'));
  dirs.push(dir);
  return dir;
}

function policy(overrides: Record<string, unknown> = {}): Policy {
  return parsePolicy({
    projects: { [project.id]: { kinds: ['command'], sandboxes: ['docker'] } },
    images: [FAKE_IMAGE],
    resources: { cpu: 2, memory_mb: 256 },
    egress: [],
    max_wall_s: 3600,
    max_out_bytes: 100_000_000,
    slots: 1,
    keep_idle_ms: 0,
    ...overrides,
  });
}

function command(argv: string[], overrides: Partial<JobDraft> = {}): Job {
  return JobSchema.parse(commandJob(project, keys, { run: { kind: 'command', argv }, ...overrides }));
}

const sleep = (ms: number) => new Promise<void>((resolve) => systemClock.after(ms, resolve));

function within(outcome: Promise<RunOutcome>, ms = 25_000): Promise<RunOutcome> {
  return Promise.race([outcome, sleep(ms).then(() => Promise.reject(new Error(`no outcome in ${ms} ms`)))]);
}

async function until(check: () => boolean, ms = 10_000): Promise<void> {
  for (let waited = 0; !check(); waited += 25) {
    if (waited > ms) throw new Error(`not so after ${ms} ms`);
    await sleep(25);
  }
}

function setup(rules: Policy, docker: string | undefined, options: { dir?: string; graceMs?: number; blobs?: BlobSource; egress?: DockerRunnerOptions['egress'] } = {}) {
  const dir = options.dir ?? root();
  const workspaces = new DiskWorkspaces({ root: dir, blobs: options.blobs ?? (() => Promise.reject(new Error('no blobs'))), random: systemRandom });
  const runner = new DockerRunner({
    clock: systemClock,
    random: systemRandom,
    root: dir,
    policy: () => rules,
    graceMs: options.graceMs ?? 1_000,
    ...(docker === undefined ? {} : { docker }),
    ...(options.egress === undefined ? {} : { egress: options.egress }),
  });
  const run = (job: Job) => {
    const workspace = workspaces.create(job.job_id);
    const output: string[] = [];
    const handle = runner.run(job, workspace, (chunk) => output.push(chunk));
    return { workspace, output, handle, outcome: within(handle.outcome) };
  };
  return { dir, runner, run };
}

/** A `docker` that writes each call down, one JSON line each, and answers as `script` says. */
function standIn(script = ''): { bin: string; calls: () => string[][] } {
  const dir = root();
  const bin = join(dir, 'docker');
  const log = join(dir, 'calls');
  writeFileSync(
    bin,
    `#!${process.execPath}
const fs = require('fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n');
const state = { Status: 'exited', ExitCode: 0, OOMKilled: false, Error: '' };
${script}
// The container of the way out: the program it is given, on this machine.
if (args[0] === 'run') require('child_process').spawnSync(process.execPath, args.slice(args.indexOf('--input-type=module-typescript')), { stdio: 'inherit' });
if (args[0] === 'inspect') console.log(JSON.stringify(state));
`,
  );
  chmodSync(bin, 0o755);
  const calls = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as string[]) : []);
  return { bin, calls };
}

const after = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

// Each call to docker is a process: under the whole suite's load, several take seconds.
describe('docker runner: how it calls docker', { timeout: 30_000 }, () => {
  it('mounts the caches a job names, each of its project, and the next job finds the same folder', async () => {
    const docker = standIn();
    const s = setup(policy(), docker.bin);
    const caches = [{ name: 'gradle', path: '/job/home/.gradle' }, { name: 'tools', path: '/opt/tools' }];
    const first = s.run(command(['make'], { needs: { caches } }));
    expect(await first.outcome).toMatchObject({ kind: 'exited', code: 0 });
    await s.runner.caches.idle();
    const mountsOf = (at: number) => {
      const create = docker.calls().filter((call) => call[0] === 'create')[at]!;
      return create.filter((_, index) => create[index - 1] === '--mount').slice(3);
    };
    const [gradle, tools] = mountsOf(0);
    expect(gradle).toMatch(new RegExp(`^type=bind,src=${s.dir}/kept/[0-9a-f]{32}/gradle,dst=/job/home/\\.gradle$`));
    expect(tools).toMatch(new RegExp(`^type=bind,src=${s.dir}/kept/[0-9a-f]{32}/tools,dst=/opt/tools$`));
    // Under a folder of the job, the place is there before docker would make it as root.
    expect(existsSync(join(first.workspace.home, '.gradle'))).toBe(true);
    expect(first.output.join('')).toContain('nectary: cache gradle at /job/home/.gradle: new, and kept for the next job');
    writeFileSync(join(/src=([^,]+)/.exec(gradle!)![1]!, 'kept.bin'), Buffer.alloc(300_000, 1));
    await s.runner.caches.release(project.id, []);

    const second = s.run(command(['make'], { needs: { caches } }));
    expect(await second.outcome).toMatchObject({ kind: 'exited', code: 0 });
    expect(mountsOf(1)).toEqual([gradle, tools]);
    expect(second.output.join('')).toMatch(/nectary: cache tools at \/opt\/tools: \d+ kB from before/);
  });

  it('puts no cache where a path is more than a path or is the job\'s own, nor when its owner keeps none, and says so', async () => {
    const docker = standIn();
    const s = setup(policy(), docker.bin);
    const r = s.run(command(['make'], { needs: { caches: [{ name: 'a', path: '/x,readonly' }, { name: 'b', path: '/job/work' }, { name: 'c', path: '/tmp' }, { name: 'd', path: '/a b' }] } }));
    expect(await r.outcome).toMatchObject({ kind: 'exited', code: 0 });
    const create = docker.calls().find((call) => call[0] === 'create')!;
    expect(create.filter((_, index) => create[index - 1] === '--mount')).toHaveLength(3);
    for (const name of ['a', 'b', 'c', 'd']) expect(r.output.join('')).toContain(`nectary: cache ${name}: `);
    expect(existsSync(join(s.dir, 'kept'))).toBe(false);

    const none = setup(policy({ job_cache_bytes: 0 }), docker.bin);
    const without = none.run(command(['make'], { needs: { caches: [{ name: 'gradle', path: '/job/home/.gradle' }] } }));
    expect(await without.outcome).toMatchObject({ kind: 'exited', code: 0 });
    expect(without.output.join('')).toContain('nectary: cache gradle: this donor keeps none, and the job runs without it');
    expect(docker.calls().filter((call) => call[0] === 'create')[1]!.join(' ')).not.toContain('.gradle');
  });

  it('gives the container the job\'s folders and nothing else of the disk, no capabilities, and the limits', async () => {
    const docker = standIn();
    const s = setup(policy(), docker.bin);
    const r = s.run(command(['make', 'all'], { needs: { resources: { cpu: 1 } } }));
    expect(await r.outcome).toMatchObject({ kind: 'exited', code: 0 });
    const create = docker.calls().find((call) => call[0] === 'create')!;
    const mounts = create.filter((_, index) => create[index - 1] === '--mount');
    expect(mounts).toEqual([
      `type=bind,src=${r.workspace.work},dst=/job/work`,
      `type=bind,src=${r.workspace.home},dst=/job/home`,
      `type=bind,src=${r.workspace.tmp},dst=/tmp`,
    ]);
    expect(after(create, '--cap-drop')).toBe('ALL');
    expect(after(create, '--security-opt')).toBe('no-new-privileges');
    expect(after(create, '--user')).toBe(`${process.getuid!()}:${process.getgid!()}`);
    // What the job asks for; else what the policy gives one job.
    expect(after(create, '--cpus')).toBe('1');
    expect(after(create, '--memory')).toBe('256m');
    expect(create.slice(-3)).toEqual(['--entrypoint=make', FAKE_IMAGE, 'all']);
    expect(create).not.toContain('--privileged');
    expect(docker.calls().at(-1)!.slice(0, 2)).toEqual(['rm', '--force']);
  });

  it('runs a job that names no image in the first of the policy, and one that names another in that', async () => {
    const docker = standIn();
    const s = setup(policy({ images: [FAKE_IMAGE, OTHER_IMAGE] }), docker.bin);
    await s.run(command(['true'])).outcome;
    await s.run(command(['true'], { needs: { image: OTHER_IMAGE } })).outcome;
    expect(docker.calls().filter((call) => call[0] === 'create').map((call) => call.at(-1))).toEqual([FAKE_IMAGE, OTHER_IMAGE]);
  });

  it('stops a run whose folder grows past the donor\'s limit, and says why; one within it ends as it does', async () => {
    // Writes 64 KB every 20 ms into the job's folder, as the job would, until docker is told to stop it.
    const docker = standIn(`
const flag = ${JSON.stringify(join(root(), 'stopped'))};
if (args[0] === 'create') fs.writeFileSync(flag + '.dir', args.find((arg) => arg.includes('dst=/job/work')).split('src=')[1].split(',')[0]);
if (args[0] === 'stop') fs.writeFileSync(flag, '');
if (args[0] === 'start') {
  const dir = fs.readFileSync(flag + '.dir', 'utf8');
  let n = 0;
  const timer = setInterval(() => {
    fs.writeFileSync(dir + '/f' + n, Buffer.alloc(65536, 1));
    if ((n += 1) === 200 || fs.existsSync(flag)) clearInterval(timer);
  }, 20);
}`);
    const s = setup(policy(), docker.bin);
    const never: Runner = { run: () => { throw new Error('not here'); } };
    const run = (maxBytes: number | undefined, job: Job, runner: Runner = s.runner) => {
      const workspaces = new DiskWorkspaces({ root: s.dir, blobs: () => Promise.reject(new Error('no blobs')), random: systemRandom });
      return within(new SandboxRunner({ docker: runner, host: never }, () => 'docker', { clock: systemClock, maxBytes: () => maxBytes, everyMs: 20 }).run(job, workspaces.create(job.job_id), () => undefined).outcome);
    };
    expect(await run(500_000, command(['fill']))).toMatchObject({ kind: 'crashed', reason: 'out_too_large', error: expect.stringMatching(/500000 bytes of disk/), sandbox: 'docker' });
    expect(docker.calls().some((call) => call[0] === 'stop')).toBe(true);
    const quiet = setup(policy(), standIn().bin);
    expect(await run(500_000, command(['true']), quiet.runner)).toMatchObject({ kind: 'exited', code: 0, sandbox: 'docker' });
  });

  it('gives no container a network: a job that names hosts the policy lets it reach gets a proxy on its loopback', async () => {
    const ways = async (egress: 'any' | string[], asks: string[]) => {
      const docker = standIn();
      const r = setup(policy({ egress }), docker.bin).run(command(['true'], { needs: { egress: asks } }));
      expect(await r.outcome).toMatchObject({ kind: 'exited', code: 0 });
      const calls = docker.calls();
      const create = calls.find((call) => call[0] === 'create')!;
      return { create, name: after(create, '--name')!, relay: calls.find((call) => call[0] === 'run'), removed: calls.filter((call) => call[0] === 'rm').flatMap((call) => call.slice(3)) };
    };
    const [any, listed, ...closed] = await Promise.all([ways('any', ['example.org']), ways(['example.org'], ['example.org']), ways('any', []), ways(['example.org'], []), ways([], ['example.org'])]);
    for (const { create, name, relay, removed } of [any, listed]) {
      expect(after(create, '--network')).toBe(`container:${name}-net`);
      expect(create.find((arg) => arg.startsWith('https_proxy='))).toMatch(/^https_proxy=http:\/\/127\.0\.0\.1:\d+$/);
      expect(after(relay!, '--name')).toBe(`${name}-net`);
      expect(after(relay!, '--network')).toBe('none');
      expect(after(relay!, '--cap-drop')).toBe('ALL');
      expect(relay).toContain(DEFAULT_RELAY_IMAGE);
      expect(relay).not.toContain('--mount');
      expect(removed).toEqual([name, `${name}-net`]);
    }
    for (const { create, name, relay, removed } of closed) {
      expect(after(create, '--network')).toBe('none');
      expect(create.join(' ')).not.toMatch(/proxy/i);
      expect(relay).toBeUndefined();
      expect(removed).toEqual([name]);
    }
  });

  it('a way out that does not open ends the job saying so, and nothing of the job runs', async () => {
    const docker = standIn(`if (args[0] === 'run') { console.error('no such runtime'); process.exit(125); }`);
    const r = setup(policy({ egress: 'any' }), docker.bin).run(command(['true'], { needs: { egress: ['example.org'] } }));
    expect(await r.outcome).toMatchObject({ kind: 'crashed', error: expect.stringMatching(/could not give the container its network: .*no such runtime/) });
    expect(docker.calls().map((call) => call[0])).not.toContain('create');
  });

  it('a stop while the way out opens ends at once, and removes its container', async () => {
    const docker = standIn(`if (args[0] === 'run') { setInterval(() => {}, 1000); return; }`);
    const r = setup(policy({ egress: 'any' }), docker.bin).run(command(['true'], { needs: { egress: ['example.org'] } }));
    await until(() => docker.calls().some((call) => call[0] === 'run'));
    r.handle.stop();
    expect(await r.outcome).toMatchObject({ kind: 'stopped' });
    await until(() => docker.calls().some((call) => call[0] === 'rm' && call.some((arg) => arg.endsWith('-net'))));
    expect(docker.calls().map((call) => call[0])).not.toContain('create');
  });

  it('pulls an image that is not there, and a pull that fails ends the job saying so', async () => {
    const pulls = standIn(`if (args[0] === 'image') process.exit(1);`);
    expect(await setup(policy(), pulls.bin).run(command(['true'])).outcome).toMatchObject({ kind: 'exited', code: 0 });
    expect(pulls.calls().map((call) => call[0])).toEqual(['image', 'pull', 'create', 'start', 'inspect', 'rm']);

    const fails = standIn(`if (args[0] === 'image') process.exit(1); if (args[0] === 'pull') { console.error('manifest unknown'); process.exit(1); }`);
    expect(await setup(policy(), fails.bin).run(command(['true'])).outcome).toMatchObject({ kind: 'crashed', error: expect.stringMatching(/could not pull.*manifest unknown/) });
    expect(fails.calls().map((call) => call[0])).not.toContain('create');
  });

  it('a stop while the image is pulled ends at once and nothing of the job runs', async () => {
    const docker = standIn(`if (args[0] === 'image') process.exit(1); if (args[0] === 'pull') { setInterval(() => {}, 1000); return; }`);
    const r = setup(policy(), docker.bin).run(command(['true']));
    await until(() => docker.calls().some((call) => call[0] === 'pull'));
    r.handle.stop();
    expect(await r.outcome).toMatchObject({ kind: 'stopped' });
    await until(() => docker.calls().some((call) => call[0] === 'rm'));
    expect(docker.calls().map((call) => call[0])).not.toContain('start');
  });

  it('a container lost under the job is a crash, never a success', async () => {
    const docker = standIn(`if (args[0] === 'inspect') process.exit(1);`);
    expect(await setup(policy(), docker.bin).run(command(['true'])).outcome).toMatchObject({ kind: 'crashed', error: expect.stringMatching(/lost the container/) });
  });

  it('says when the job went over its memory', async () => {
    const docker = standIn(`state.ExitCode = 137; state.OOMKilled = true;`);
    expect(await setup(policy(), docker.bin).run(command(['true'])).outcome).toMatchObject({ code: 137, message: expect.stringMatching(/over its 256 MB/) });
  });

  it('without docker installed, ends crashed with the reason', async () => {
    expect(await setup(policy(), '/nowhere/docker').run(command(['true'])).outcome).toMatchObject({ kind: 'crashed', error: expect.stringMatching(/could not run/) });
  });
});

describe('where a job runs', () => {
  const both = policy({ projects: { [project.id]: { kinds: ['agent', 'command'], sandboxes: ['host', 'docker'] } }, adapters: ['claude'] });
  const hostOnly = policy({ projects: { [project.id]: { kinds: ['command'], sandboxes: ['host'] } } });
  const agent = JobSchema.parse(agentJob(project, keys, { run: { kind: 'agent', instructions: 'x', adapters: ['claude'] }, needs: { sandbox: 'any' } }));

  it('a command that takes any sandbox goes to Docker when the project may, an agent to the machine', () => {
    expect(sandboxFor(command(['true'], { needs: { sandbox: 'any' } }), both)).toBe('docker');
    expect(sandboxFor(command(['true'], { needs: { sandbox: 'any' } }), hostOnly)).toBe('host');
    expect(sandboxFor(command(['true'], { needs: { sandbox: 'host' } }), both)).toBe('host');
    expect(sandboxFor(agent, both)).toBe('host');
  });

  it('an image never runs outside Docker', () => {
    const any = command(['true'], { needs: { sandbox: 'any', image: FAKE_IMAGE } });
    expect(sandboxFor(any, both)).toBe('docker');
    expect(misfitReason(any, both)).toBeNull();
    expect(misfitReason(any, hostOnly)).toBe('policy_sandbox');
    expect(misfitReason(command(['true'], { needs: { sandbox: 'host', image: FAKE_IMAGE } }), both)).toBe('policy_sandbox');
    expect(misfitReason(command(['true'], { needs: { image: OTHER_IMAGE } }), both)).toBe('policy_image');
  });

  it('the outcome says where the job ran', async () => {
    const ends: Runner = { run: () => ({ outcome: Promise.resolve({ kind: 'exited', code: 0, message: '' }), stop: () => undefined }) };
    const runner = new SandboxRunner({ docker: ends, host: ends }, (job) => sandboxFor(job, both));
    const none = { writeOut: () => undefined, listOut: () => [], openOut: () => null };
    expect(await runner.run(agent, none, () => undefined).outcome).toMatchObject({ sandbox: 'host' });
    expect(await runner.run(command(['true']), none, () => undefined).outcome).toMatchObject({ sandbox: 'docker' });
  });

  it('a policy Docker cannot honour is refused before the first job', () => {
    expect(hostPolicyProblem(policy())).toBeNull();
    expect(hostPolicyProblem(both)).toBeNull();
    expect(hostPolicyProblem(policy({ images: [] }))).toMatch(/images is empty/);
    expect(hostPolicyProblem(policy({ images: ['node:24'] }))).toMatch(/node:24 is not pinned/);
    expect(hostPolicyProblem(policy({ projects: { [project.id]: { kinds: ['agent'], sandboxes: ['docker'] } } }))).toMatch(/no agent CLI of this donor can run in Docker/);
    const agents = (agent_images: Record<string, string[]>) =>
      hostPolicyProblem(policy({ projects: { [project.id]: { kinds: ['agent'], sandboxes: ['docker'] } }, images: [], adapters: ['claude'], agent_images }));
    expect(agents({ claude: [FAKE_IMAGE] })).toBeNull();
    expect(agents({ claude: ['claude:latest'] })).toMatch(/agent_images\.claude: claude:latest is not pinned/);
    expect(agents({ claude: [FAKE_IMAGE], kimi: [FAKE_IMAGE] })).toMatch(/kimi is not among adapters/);
  });

  it('an agent goes to Docker when its CLI has an image there, and to the machine only when Docker cannot take it', () => {
    const job = (needs: Record<string, unknown>, adapters = ['claude']) => JobSchema.parse(agentJob(project, keys, { run: { kind: 'agent', instructions: 'x', adapters }, needs }));
    const rules = (sandboxes: string[], agent_images: Record<string, string[]>) =>
      policy({ projects: { [project.id]: { kinds: ['agent'], sandboxes } }, adapters: ['claude', 'kimi'], agent_images });
    const [either, dockerOnly] = [rules(['host', 'docker'], { claude: [FAKE_IMAGE] }), rules(['docker'], { claude: [FAKE_IMAGE] })];
    expect(sandboxFor(job({ sandbox: 'any' }), either)).toBe('docker');
    expect(sandboxFor(job({ sandbox: 'any' }, ['kimi']), either)).toBe('host');
    expect(sandboxFor(job({ sandbox: 'host' }), either)).toBe('host');
    expect(misfitReason(job({ sandbox: 'any' }), dockerOnly)).toBeNull();
    expect(misfitReason(job({ sandbox: 'any' }, ['kimi']), dockerOnly)).toBe('policy_sandbox');
    expect(misfitReason(job({ sandbox: 'docker' }, ['kimi']), either)).toBe('policy_sandbox');
    expect(misfitReason(job({ image: FAKE_IMAGE }), dockerOnly)).toBeNull();
    // Listed for commands, not for this CLI.
    expect(misfitReason(job({ image: OTHER_IMAGE }), { ...dockerOnly, images: [OTHER_IMAGE] })).toBe('policy_image');
    expect(misfitReason(job({ image: FAKE_IMAGE }, ['kimi']), dockerOnly)).toBe('policy_sandbox');
  });

  it('a CLI that works only with a login of its own loses its images, and the owner is told why', () => {
    const rules = policy({ adapters: ['claude', 'kimi', 'codex'], agent_images: { claude: [FAKE_IMAGE], kimi: [FAKE_IMAGE], codex: [FAKE_IMAGE] } });
    const env = { ANTHROPIC_AUTH_TOKEN: 'secret-key', ANTHROPIC_MODEL: 'm', MY_OTHER_KEY: 'other-secret' };
    const { policy: left, notes } = containable(rules, hostAdapters({ claude: { env }, codex: { env: { CODEX_API_KEY: 'k' } } }));
    expect(left.agent_images).toEqual({ claude: [FAKE_IMAGE], codex: [FAKE_IMAGE] });
    expect(notes).toEqual([expect.stringMatching(/claude in Docker does not get.*: MY_OTHER_KEY$/), expect.stringMatching(/kimi does not run in Docker: kimi uses a login of its own/)]);
    expect(notes.join('')).not.toMatch(/secret/);
    const login = containable(rules, hostAdapters({ claude: { env: { CLAUDE_CODE_OAUTH_TOKEN: 'secret-token' } } }));
    expect(login.policy.agent_images).toEqual({ claude: [FAKE_IMAGE] });
    expect(login.notes[0]).toMatch(/claude in Docker is given CLAUDE_CODE_OAUTH_TOKEN: a job can read it/);
    expect(login.notes.join('')).not.toMatch(/secret-token/);
  });
});

/** A busybox already on this machine, by digest; null without Docker or without one. */
function localBusybox(): string | null {
  const ran = spawnSync('docker', ['image', 'inspect', 'busybox:1', '--format', '{{index .RepoDigests 0}}'], { encoding: 'utf8', timeout: 10_000 });
  return ran.status === 0 && ran.stdout.includes('@sha256:') ? ran.stdout.trim() : null;
}
const BUSYBOX = localBusybox();
const containersOf = (dir: string) =>
  spawnSync('docker', ['ps', '--all', '--quiet', '--filter', `label=nectary.work=${dir}`], { encoding: 'utf8' }).stdout.split('\n').filter((id) => id !== '');

describe.skipIf(BUSYBOX === null)('docker runner: with the real docker', { timeout: 60_000 }, () => {
  const rules = () => policy({ images: [BUSYBOX] });
  const sh = (script: string, overrides: Partial<JobDraft> = {}) => command(['sh', '-c', script], overrides);

  it('runs a command on its inputs and leaves out/ to collect, owned by the donor, with no container behind', async () => {
    const bytes = utf8('hello donor');
    const s = setup(rules(), undefined, { blobs: async () => bytes });
    const r = s.run(sh('tr a-z A-Z < in.txt > out/upper.txt; echo done', { inputs: [{ kind: 'blob', sha256: sha256Hex(bytes), size: bytes.length, path: 'in.txt' }] }));
    expect(await r.outcome).toMatchObject({ kind: 'exited', code: 0, message: 'done\n' });
    expect(r.workspace.readOut('upper.txt')).toEqual(utf8('HELLO DONOR'));
    expect(containersOf(s.dir)).toEqual([]);
  });

  it('runs a setup once, as root over the image, and the job in what it made: not root, and the image closed to it', async () => {
    const made = () => spawnSync('docker', ['images', '--filter', 'reference=nectary-setup', '--format', '{{.Repository}}:{{.Tag}}'], { encoding: 'utf8' }).stdout.split('\n').filter((tag) => tag !== '');
    const before = made();
    const s = setup(policy({ images: [BUSYBOX], projects: { [project.id]: { kinds: ['command'], sandboxes: ['docker'], setups: 'any' } } }), undefined);
    // Unlike any other, so that an image left by a run before this one is not taken for it.
    const script = `id -u > /made-by; ls /job 2>/dev/null | wc -l >> /made-by; echo ${sha256Hex(systemRandom.bytes(8))} > /mark`;
    const look = 'cat /made-by; id -u; touch /made-here 2>/dev/null || echo closed';
    try {
      const first = s.run(sh(look, { needs: { setup: script } }));
      expect(await first.outcome).toMatchObject({ kind: 'exited', code: 0, message: `0\n0\n${process.getuid!()}\nclosed\n` });
      expect(first.output.join('')).toContain('nectary: running the setup, once');
      const second = s.run(sh(look, { needs: { setup: script } }));
      expect(await second.outcome).toMatchObject({ kind: 'exited', code: 0 });
      expect(second.output.join('')).not.toContain('running the setup');
      expect(await s.run(sh('true', { needs: { setup: 'echo no such luck; exit 7' } })).outcome).toMatchObject({ kind: 'crashed', reason: 'command_exit_nonzero', error: expect.stringContaining('code 7') });
      expect(made().filter((tag) => !before.includes(tag))).toHaveLength(1);
      expect(containersOf(s.dir)).toEqual([]);
    } finally {
      for (const tag of made().filter((each) => !before.includes(each))) spawnSync('docker', ['image', 'rm', tag], { stdio: 'ignore' });
    }
  });

  it('sees neither the donor\'s files, nor its environment, nor a network, and is not root', async () => {
    const s = setup(rules(), undefined);
    const r = s.run(sh(`ls ${process.cwd()} 2>&1; ls /sys/class/net; id -u; env | cut -d= -f1 | sort | tr '\\n' ' '; grep CapEff /proc/self/status`));
    const ended = await r.outcome;
    expect(ended).toMatchObject({ kind: 'exited', code: 0 });
    const text = (ended as { message: string }).message;
    expect(text).toMatch(/No such file/);
    expect(text).not.toMatch(/eth0/);
    expect(text).toContain(`\n${process.getuid!()}\n`);
    expect(text).toMatch(/CapEff:\s+0+\n/);
    expect(text).toMatch(/HOME HOSTNAME PATH PWD (SHLVL )?TMPDIR /);
  });

  it('writes nowhere but in its folders and in memory', async () => {
    const r = setup(rules(), undefined).run(sh('grep " / " /proc/mounts | cut -d" " -f4 | cut -d, -f1; for d in /job/work /job/home /tmp /var/tmp; do echo x > $d/x && echo "$d ok"; done; echo x > /x'));
    const { message } = (await r.outcome) as { message: string };
    // The refused write is on stderr: where it falls among the lines of stdout is not fixed.
    const lines = message.split('\n').filter((line) => line !== '');
    expect(lines.filter((line) => !line.includes('Read-only'))).toEqual(['ro', '/job/work ok', '/job/home ok', '/tmp ok', '/var/tmp ok']);
    expect(lines.filter((line) => line.includes('Read-only file system'))).toHaveLength(1);
  });

  it('reports a failing command with its code, and one it cannot find with 127', async () => {
    const s = setup(rules(), undefined);
    const [fails, missing] = [s.run(sh('echo no rule >&2; exit 3')), s.run(command(['no-such-command']))];
    expect(await fails.outcome).toMatchObject({ kind: 'exited', code: 3, message: 'no rule\n' });
    expect(await missing.outcome).toMatchObject({ kind: 'exited', code: 127 });
  });

  it('stop ends a job that ignores the polite signal, and removes the container', async () => {
    const s = setup(rules(), undefined);
    const r = s.run(sh(`trap '' TERM; echo up; while true; do sleep 1; done`));
    await until(() => r.output.join('').includes('up\n'), 20_000);
    r.handle.stop();
    expect(await r.outcome).toMatchObject({ kind: 'stopped' });
    expect(containersOf(s.dir)).toEqual([]);
  });

  it('ends a job that goes over its memory', async () => {
    const s = setup(rules(), undefined);
    const r = s.run(sh('tail /dev/zero', { needs: { resources: { memory_mb: 32 } } }));
    expect(await r.outcome).toMatchObject({ kind: 'exited', code: 137, message: expect.stringMatching(/over its 32 MB/) });
  });

  it('a donor that starts again removes the containers it left, and no other donor\'s', async () => {
    const [mine, other] = [setup(rules(), undefined), setup(rules(), undefined)];
    const runs = [mine, other].map((s) => s.run(sh('echo up; sleep 300')));
    await until(() => runs.every((r) => r.output.join('').includes('up\n')), 20_000);
    mine.runner.removeLeftovers();
    expect(containersOf(mine.dir)).toEqual([]);
    expect(containersOf(other.dir)).toHaveLength(1);
    expect(await runs[0]!.outcome).toMatchObject({ kind: 'crashed' });
    runs[1]!.handle.stop();
    await runs[1]!.outcome;
  });
});

/** The relay's image, already here: a test never pulls. */
const RELAY_HERE = BUSYBOX !== null && spawnSync('docker', ['image', 'inspect', DEFAULT_RELAY_IMAGE], { stdio: 'ignore', timeout: 10_000 }).status === 0;

describe.skipIf(!RELAY_HERE)('docker runner: the way out, with the real docker', { timeout: 60_000 }, () => {
  /** A site of the donor's machine, on every address it has: what a job must not reach on its own. */
  async function site(): Promise<{ port: number; seen: string[] }> {
    const seen: string[] = [];
    const server = createServer((req, res) => {
      seen.push(`${req.headers.host}${req.url}`);
      res.end('from the site');
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '0.0.0.0', resolve));
    return { port: (server.address() as AddressInfo).port, seen };
  }
  const own = Object.values(networkInterfaces()).flatMap((list) => list ?? []).find((address) => address.family === 'IPv4' && !address.internal)?.address;

  it('reaches a listed host, and neither one that is not, nor the donor\'s machine, nor a name that leads inside', async () => {
    const { port, seen } = await site();
    const rules = policy({ images: [BUSYBOX], egress: ['files.example', 'inside.example'] });
    const s = setup(rules, undefined, {
      // `files.example` stands for a public site; `inside.example` is judged as any name is.
      egress: { lookup: async (host) => [host === 'files.example' ? '127.0.0.1' : '10.0.0.5'], reachable: (address) => address === '127.0.0.1' || isPublicAddress(address) },
    });
    const direct = ['host.docker.internal', '172.17.0.1', '192.168.65.254', ...(own === undefined ? [] : [own])];
    const script = [
      `try() { if wget -T 3 -q -O - "$2" 2>/dev/null | grep -q site; then echo "$1 yes"; else echo "$1 no"; fi; }`,
      `try listed http://files.example:${port}/listed`,
      `try unlisted http://other.example:${port}/unlisted`,
      `try inside http://inside.example:${port}/inside`,
      `try private http://10.0.0.5:${port}/private`,
      'unset http_proxy https_proxy HTTP_PROXY HTTPS_PROXY',
      ...direct.map((host) => `try direct http://${host}:${port}/direct`),
      'ls /sys/class/net | tr "\\n" " "',
    ].join('\n');
    const r = s.run(command(['sh', '-c', script], { needs: { egress: ['files.example', 'inside.example'] } }));
    const ended = await r.outcome;
    expect(ended).toMatchObject({ kind: 'exited', code: 0 });
    const { message } = ended as { message: string };
    expect(message).toMatch(/listed yes\n/);
    expect(message).toMatch(/unlisted no\n/);
    expect(message).toMatch(/inside no\n/);
    expect(message).toMatch(/private no\n/);
    expect(message.match(/direct no\n/g)).toHaveLength(direct.length);
    expect(message).not.toMatch(/direct yes|eth0/);
    expect(seen).toEqual([`files.example:${port}/listed`]);
    expect(r.output.join('')).toMatch(/connection refused: other\.example is not among the hosts/);
    expect(r.output.join('')).toMatch(/connection refused: inside\.example leads to no public address/);
    expect(containersOf(s.dir)).toEqual([]);
  });
});
