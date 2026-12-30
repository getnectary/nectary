// The Docker runner, twice: with a stand-in `docker` that writes down how it was called (always),
// and with the real one (only where Docker answers and a busybox image is already there: a test
// never pulls). Real processes on the real clock, every wait bounded.

import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { containable, hostAdapters, hostPolicyProblem } from '../../src/cli/worker.ts';
import {
  type BlobSource,
  DEFAULT_DOCKER_IMAGE,
  DEFAULT_RELAY_IMAGE,
  DiskWorkspaces,
  DockerRunner,
  fullImageName,
  type DockerRunnerOptions,
  isPublicAddress,
  misfitReason,
  parsePolicy,
  type Policy,
  type Runner,
  type RunOutcome,
  sandboxFor,
  SandboxRunner,
} from '../../src/worker/index.ts';
import { JobSchema, sha256Hex, utf8, type Job, type JobDraft } from '../../src/protocol/index.ts';
import { systemClock, systemRandom } from '../../src/runtime/index.ts';
import { agentJob, commandJob, newKeyPair, SeededRandom } from '../../src/testkit/index.ts';

const keys = new SeededRandom(4242);
const queen = newKeyPair(keys);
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
    queens: { [queen.id]: { kinds: ['command'], sandboxes: ['docker'] } },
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
  return JobSchema.parse(commandJob(queen, keys, { run: { kind: 'command', argv }, ...overrides }));
}

/** The same job, asking for a Docker of its own. */
const withDocker = (job: Job): Job => ({ ...job, needs: { ...job.needs, docker: true } }) as Job;
const dockerFor = (entry: Record<string, unknown> = {}, more: Record<string, unknown> = {}) => policy({ queens: { [queen.id]: { kinds: ['command'], sandboxes: ['docker'], docker: true, ...entry } }, ...more });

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
if (args[0] === 'run' && args.includes('--input-type=module-typescript')) require('child_process').spawnSync(process.execPath, args.slice(args.indexOf('--input-type=module-typescript')), { stdio: 'inherit' });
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
  it('mounts the caches a job names, each of its queen, and the next job finds the same folder', async () => {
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
    await s.runner.caches.release(queen.id, []);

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
    expect(without.output.join('')).toContain('nectary: cache gradle: this worker keeps none, and the job runs without it');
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
    expect(create.filter((_, index) => create[index - 1] === '--env')).toEqual(expect.arrayContaining(['OMP_NUM_THREADS=1', 'PYTHON_CPU_COUNT=1']));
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

  it('stops a run whose folder grows past the worker\'s limit, and says why; one within it ends as it does', async () => {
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
      // What is local is said to the JVM in so many words: a library that reads the proxy's properties itself knows no other rule.
      expect(create.find((arg) => arg.startsWith('no_proxy='))).toBe('no_proxy=localhost,127.0.0.1,::1');
      expect(create.find((arg) => arg.startsWith('JAVA_TOOL_OPTIONS='))).toMatch(/ -Dhttp\.nonProxyHosts=localhost\|127\.\*\|\[::1\]$/);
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

  it('a job that asks for a Docker of its own gets a daemon beside it, on its loopback and with its folders, and nothing of it is left', async () => {
    const docker = standIn();
    const s = setup(dockerFor(), docker.bin);
    const r = s.run(withDocker(command(['docker', 'compose', 'up'])));
    expect(await r.outcome).toMatchObject({ kind: 'exited', code: 0 });
    const calls = docker.calls();
    const create = calls.find((call) => call[0] === 'create')!;
    const name = after(create, '--name')!;
    const [relay, daemon] = [calls.find((call) => call[0] === 'run' && !call.includes('--detach'))!, calls.find((call) => call[0] === 'run' && call.includes('--detach'))!];
    const mounts = (call: string[]) => call.flatMap((arg, at) => (arg === '--mount' ? [call[at + 1]!] : []));

    // With no host to reach, the loopback is still held by the relay: the daemon listens nowhere else.
    expect(after(relay, '--network')).toBe('none');
    expect(after(daemon, '--name')).toBe(`${name}-docker`);
    expect(after(daemon, '--network')).toBe(`container:${name}-net`);
    expect(daemon).toContain('--privileged');
    expect(daemon).toContain(DEFAULT_DOCKER_IMAGE);
    expect(daemon.slice(daemon.indexOf(DEFAULT_DOCKER_IMAGE) + 1)).toEqual(['dockerd', '--host=unix:///run/nectary/docker.sock', `--group=${process.getgid!()}`]);
    expect([after(daemon, '--cpus'), after(daemon, '--memory')]).toEqual(['2', '256m']);
    expect(daemon.find((arg) => arg.startsWith('https_proxy='))).toMatch(/^https_proxy=http:\/\/127\.0\.0\.1:\d+$/);
    // A path the job gives its daemon is the folder the job sees there.
    const folders = (call: string[]) => mounts(call).filter((mount) => mount.startsWith('type=bind'));
    expect(folders(daemon)).toEqual(folders(create));
    expect(folders(daemon).map((mount) => mount.split('dst=')[1])).toEqual(['/job/work', '/job/home', '/tmp']);
    expect(mounts(daemon)).toContain(`type=volume,src=${name}-docker,dst=/run/nectary`);

    // The job's own container is as closed as any other, and only told where its daemon is.
    expect(mounts(create)).toContain(`type=volume,src=${name}-docker,dst=/run/nectary`);
    expect(create).toContain('DOCKER_HOST=unix:///run/nectary/docker.sock');
    // Its daemon's containers answer on the addresses of its networks: those are not for the proxy, which would refuse them.
    expect(create.find((arg) => arg.startsWith('no_proxy='))).toBe('no_proxy=localhost,127.0.0.1,::1,172.16.0.0/12,192.168.0.0/16');
    expect(create.find((arg) => arg.startsWith('JAVA_TOOL_OPTIONS='))).toMatch(/ -Dhttp\.nonProxyHosts=localhost\|127\.\*\|\[::1\]\|172\.\*\|192\.168\.\*$/);
    expect(after(create, '--network')).toBe(`container:${name}-net`);
    expect(create).not.toContain('--privileged');
    expect(after(create, '--cap-drop')).toBe('ALL');
    expect(create).toContain('--read-only');

    // The daemon answers before the job is made, and what its containers wrote as root is handed back before it goes.
    const order = calls.map((call) => (call[0] === 'exec' ? `exec ${call[2]}` : call[0] === 'volume' ? `volume ${call[1]}` : call[0]));
    expect(order.indexOf('exec docker')).toBeGreaterThan(order.indexOf('volume create'));
    expect(order.indexOf('create')).toBeGreaterThan(order.indexOf('exec docker'));
    const chmod = calls.find((call) => call[0] === 'exec' && call[2] === 'chmod')!;
    expect(chmod.slice(1)).toEqual([`${name}-docker`, 'chmod', '-R', 'go+rX', '/job/work']);
    expect(calls.indexOf(chmod)).toBeLessThan(calls.findIndex((call) => call[0] === 'create'));
    const chown = calls.find((call) => call[0] === 'exec' && call[2] === 'chown')!;
    expect(chown.slice(1)).toEqual([`${name}-docker`, 'chown', '-R', `${process.getuid!()}:${process.getgid!()}`, '/job/work', '/job/home', '/tmp']);
    expect(calls.indexOf(chown)).toBeLessThan(calls.findIndex((call) => call[0] === 'rm'));
    expect(calls.filter((call) => call[0] === 'rm').flatMap((call) => call.slice(3))).toEqual([name, `${name}-net`, `${name}-docker`]);
    expect(calls.at(-1)).toEqual(['volume', 'rm', '--force', `${name}-docker`]);
    expect(r.output.join('')).toMatch(/starting a Docker of its own for this job/);
  });

  it('hands the cards of the machine on to its containers, in a job that has them, and in no other', async () => {
    const told = join(root(), 'cards');
    const docker = (said: string) => standIn(`if (args[0] === 'exec' && args.at(-1).includes('uname -m')) process.stdout.write(${JSON.stringify(said)});
if (args[0] === 'exec' && args.includes('--interactive')) fs.writeFileSync(${JSON.stringify(told)}, fs.readFileSync(0));`);
    const withCard = (job: Job): Job => ({ ...job, needs: { ...job.needs, resources: { ...job.needs.resources, gpu: true } } }) as Job;
    const lent = dockerFor({}, { resources: { cpu: 2, memory_mb: 256, gpu: true } });

    const card = docker('machine x86_64\nfile /usr/lib64/libcuda.so.1\ndevice /dev/nvidia0\n');
    const r = setup(lent, card.bin).run(withCard(withDocker(command(['true']))));
    expect(await r.outcome).toMatchObject({ kind: 'exited', code: 0 });
    const calls = card.calls();
    const daemon = calls.find((call) => call[0] === 'run' && call.includes('--detach'))!;
    expect(after(daemon, '--gpus')).toBe('all');
    // Docker looks for this program as it starts, so it is there from the first; and where the job cannot write.
    const hook = daemon.find((arg) => arg.endsWith(',dst=/usr/local/bin/nvidia-cdi-hook,readonly'))!;
    expect(hook).toContain(`src=${r.workspace.dir}/nvidia-cdi-hook`);
    expect(statSync(join(r.workspace.dir, 'nvidia-cdi-hook')).mode & 0o111).toBe(0o111);
    // The daemon knows of them before there is a job to ask for them.
    expect(JSON.parse(readFileSync(told, 'utf8'))).toMatchObject({ kind: 'nvidia.com/gpu', devices: [{ name: '0' }, { name: 'all' }] });
    expect(calls.findIndex((call) => call[0] === 'exec' && call.includes('--interactive'))).toBeLessThan(calls.findIndex((call) => call[0] === 'create'));
    expect(r.output.join('')).not.toMatch(/cannot have the card/);

    // The job has it all the same: that its containers cannot is said, and does not end it.
    const none = docker('machine x86_64\n');
    const without = setup(lent, none.bin).run(withCard(withDocker(command(['true']))));
    expect(await without.outcome).toMatchObject({ kind: 'exited', code: 0 });
    expect(without.output.join('')).toContain('nectary: the containers that this job starts cannot have the card: its Docker was given no NVIDIA device\n');

    const other = docker('');
    expect(await setup(lent, other.bin).run(withDocker(command(['true']))).outcome).toMatchObject({ kind: 'exited', code: 0 });
    expect(other.calls().find((call) => call[0] === 'run' && call.includes('--detach'))!.join(' ')).not.toMatch(/gpus|nvidia/);
    expect(other.calls().some((call) => call.at(-1)!.includes('uname -m'))).toBe(false);
  });

  it('gets none where the policy gives its queen none, nor when it does not ask: the job runs as any other', async () => {
    const ways = async (rules: Policy, job: Job) => {
      const docker = standIn();
      expect(await setup(rules, docker.bin).run(job).outcome).toMatchObject({ kind: 'exited', code: 0 });
      return docker.calls();
    };
    for (const calls of await Promise.all([ways(policy(), withDocker(command(['true']))), ways(dockerFor(), command(['true'])), ways(dockerFor({ docker: false }), withDocker(command(['true'])))])) {
      expect(calls.map((call) => call[0])).not.toContain('run');
      expect(calls.map((call) => call[0])).not.toContain('volume');
      expect(calls.find((call) => call[0] === 'create')!.join(' ')).not.toMatch(/DOCKER_HOST|run\/nectary/);
    }
  });

  it('takes the image of the daemon from the policy, pulls it when it is not there, and runs none that is not pinned', async () => {
    const pulls = standIn(`if (args[0] === 'image') process.exit(1);`);
    expect(await setup(dockerFor({}, { docker_image: OTHER_IMAGE }), pulls.bin).run(withDocker(command(['true']))).outcome).toMatchObject({ kind: 'exited', code: 0 });
    expect(pulls.calls().filter((call) => call[0] === 'pull').map((call) => call[1])).toEqual([FAKE_IMAGE, DEFAULT_RELAY_IMAGE, OTHER_IMAGE]);
    expect(pulls.calls().find((call) => call[0] === 'run' && call.includes('--detach'))).toContain(OTHER_IMAGE);
    const loose = standIn();
    expect(await setup(dockerFor({}, { docker_image: 'docker:dind' }), loose.bin).run(withDocker(command(['true']))).outcome).toMatchObject({ kind: 'crashed', error: expect.stringMatching(/docker_image.*not pinned/) });
    expect(loose.calls().map((call) => call[0])).not.toContain('create');
    expect(hostPolicyProblem(dockerFor({}, { docker_image: 'docker:dind' }))).toMatch(/docker_image: docker:dind is not pinned/);
  });

  it('a daemon that does not start ends the job saying what it said, and nothing of the job runs', async () => {
    const refused = standIn(`if (args[0] === 'run' && args.includes('--detach')) { console.error('privileged mode is incompatible'); process.exit(125); }`);
    const r = setup(dockerFor(), refused.bin).run(withDocker(command(['true'])));
    expect(await r.outcome).toMatchObject({ kind: 'crashed', error: expect.stringMatching(/could not start the job's Docker: privileged mode is incompatible/) });
    expect(refused.calls().map((call) => call[0])).not.toContain('create');
    expect(refused.calls().filter((call) => call[0] === 'rm').flatMap((call) => call.slice(3)).at(-1)).toMatch(/-docker$/);

    const died = standIn(`if (args[0] === 'exec') process.exit(1); if (args[0] === 'inspect') state.ExitCode = 1; if (args[0] === 'logs') console.error('failed to start daemon: no cgroup');`);
    const gone = setup(dockerFor(), died.bin).run(withDocker(command(['true'])));
    expect(await gone.outcome).toMatchObject({ kind: 'crashed', error: expect.stringMatching(/the job's Docker did not start: failed to start daemon: no cgroup/) });
    expect(died.calls().map((call) => call[0])).not.toContain('create');
  });

  it('a stop while the daemon starts ends at once, and removes it', async () => {
    const docker = standIn(`if (args[0] === 'exec' && args[2] === 'docker') { setInterval(() => {}, 1000); return; }`);
    const r = setup(dockerFor(), docker.bin).run(withDocker(command(['true'])));
    await until(() => docker.calls().some((call) => call[0] === 'exec'));
    r.handle.stop();
    expect(await r.outcome).toMatchObject({ kind: 'stopped' });
    await until(() => docker.calls().some((call) => call[0] === 'volume' && call[1] === 'rm'));
    expect(docker.calls().map((call) => call[0])).not.toContain('create');
  });

  it('pulls an image that is not there, and a pull that fails ends the job saying so', async () => {
    const pulls = standIn(`if (args[0] === 'image') process.exit(1);`);
    const ran = await setup(policy(), pulls.bin).run(command(['true'])).outcome;
    expect(ran).toMatchObject({ kind: 'exited', code: 0 });
    expect(ran).not.toHaveProperty('unbegun');
    expect(pulls.calls().map((call) => call[0])).toEqual(['image', 'pull', 'create', 'start', 'inspect', 'rm']);

    const fails = standIn(`if (args[0] === 'image') process.exit(1); if (args[0] === 'pull') { console.error('manifest unknown'); process.exit(1); }`);
    expect(await setup(policy(), fails.bin).run(command(['true'])).outcome).toMatchObject({ kind: 'crashed', error: expect.stringMatching(/could not pull.*manifest unknown/), unbegun: true });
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
  const both = policy({ queens: { [queen.id]: { kinds: ['agent', 'command'], sandboxes: ['host', 'docker'] } }, adapters: ['claude'] });
  const hostOnly = policy({ queens: { [queen.id]: { kinds: ['command'], sandboxes: ['host'] } } });
  const agent = JobSchema.parse(agentJob(queen, keys, { run: { kind: 'agent', instructions: 'x', adapters: ['claude'] }, needs: { sandbox: 'any' } }));

  it('a command that takes any sandbox goes to Docker when the queen may, an agent to the machine', () => {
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
    expect(hostPolicyProblem(policy({ queens: { [queen.id]: { kinds: ['agent'], sandboxes: ['docker'] } } }))).toMatch(/no agent CLI of this worker can run in Docker/);
    const agents = (agent_images: Record<string, string[]>) =>
      hostPolicyProblem(policy({ queens: { [queen.id]: { kinds: ['agent'], sandboxes: ['docker'] } }, images: [], adapters: ['claude'], agent_images }));
    expect(agents({ claude: [FAKE_IMAGE] })).toBeNull();
    expect(agents({ claude: ['claude:latest'] })).toMatch(/agent_images\.claude: claude:latest is not pinned/);
    expect(agents({ claude: [FAKE_IMAGE], kimi: [FAKE_IMAGE] })).toMatch(/kimi is not among adapters/);
  });

  it('an agent goes to Docker when its CLI has an image there, and to the machine only when Docker cannot take it', () => {
    const job = (needs: Record<string, unknown>, adapters = ['claude']) => JobSchema.parse(agentJob(queen, keys, { run: { kind: 'agent', instructions: 'x', adapters }, needs }));
    const rules = (sandboxes: string[], agent_images: Record<string, string[]>) =>
      policy({ queens: { [queen.id]: { kinds: ['agent'], sandboxes } }, adapters: ['claude', 'kimi'], agent_images });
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
    const folder = root();
    writeFileSync(join(folder, 'auth.json'), JSON.stringify({ tokens: { id_token: 'secret-1', access_token: 'secret-2', refresh_token: 'secret-3' } }));
    const noted = (slots: number) => containable({ ...rules, slots }, hostAdapters({ codex: { env: { CODEX_HOME: folder } } })).notes.filter((note) => note.startsWith('codex')).join('\n');
    expect(noted(1)).toMatch(/^codex in Docker is given .*auth\.json: a job can read it[^\n]*$/);
    expect(noted(2)).toMatch(/two jobs that do so at once end it for each other: give this worker 1 slot/);
    expect(noted(2)).not.toMatch(/secret-/);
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

  it('runs a command on its inputs and leaves out/ to collect, owned by the worker, with no container behind', async () => {
    const bytes = utf8('hello worker');
    const s = setup(rules(), undefined, { blobs: async () => bytes });
    const r = s.run(sh('tr a-z A-Z < in.txt > out/upper.txt; echo done', { inputs: [{ kind: 'blob', sha256: sha256Hex(bytes), size: bytes.length, path: 'in.txt' }] }));
    expect(await r.outcome).toMatchObject({ kind: 'exited', code: 0, message: 'done\n' });
    expect(r.workspace.readOut('upper.txt')).toEqual(utf8('HELLO WORKER'));
    expect(containersOf(s.dir)).toEqual([]);
  });

  it('runs a setup once, as root over the image, and the job in what it made: not root, and the image closed to it', async () => {
    // By its own name: another test may be making one at the same time.
    const imageOf = (setup: string) => `nectary-setup:${sha256Hex(utf8(`${fullImageName(BUSYBOX!)}\n${setup}`)).slice(0, 40)}`;
    const isThere = (image: string) => spawnSync('docker', ['image', 'inspect', image], { stdio: 'ignore' }).status === 0;
    const s = setup(policy({ images: [BUSYBOX], queens: { [queen.id]: { kinds: ['command'], sandboxes: ['docker'], setups: 'any' } } }), undefined);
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
      const fails = 'echo no such luck; exit 7';
      expect(await s.run(sh('true', { needs: { setup: fails } })).outcome).toMatchObject({ kind: 'crashed', reason: 'command_exit_nonzero', error: expect.stringContaining('code 7') });
      expect([isThere(imageOf(script)), isThere(imageOf(fails))]).toEqual([true, false]);
      expect(containersOf(s.dir)).toEqual([]);
    } finally {
      spawnSync('docker', ['image', 'rm', imageOf(script)], { stdio: 'ignore' });
    }
  });

  it('sees neither the worker\'s files, nor its environment, nor a network, and is not root', async () => {
    const s = setup(rules(), undefined);
    const r = s.run(sh(`ls ${process.cwd()} 2>&1; ls /sys/class/net; id -u; env | cut -d= -f1 | sort | tr '\\n' ' '; grep CapEff /proc/self/status`));
    const ended = await r.outcome;
    expect(ended).toMatchObject({ kind: 'exited', code: 0 });
    const text = (ended as { message: string }).message;
    expect(text).toMatch(/No such file/);
    expect(text).not.toMatch(/eth0/);
    expect(text).toContain(`\n${process.getuid!()}\n`);
    expect(text).toMatch(/CapEff:\s+0+\n/);
    expect(text).toMatch(/HOME HOSTNAME OMP_NUM_THREADS PATH PWD PYTHON_CPU_COUNT (SHLVL )?TMPDIR /);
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

  // The image of the daemon carries the client too, so the job runs in it. Never pulled here: only where both are there already.
  const there = (image: string) => spawnSync('docker', ['image', 'inspect', '--format', '{{.Id}}', image], { timeout: 10_000 }).status === 0;
  it.skipIf(!there(DEFAULT_DOCKER_IMAGE) || !there(DEFAULT_RELAY_IMAGE))('a job with a Docker of its own runs a container that sees its folder, as itself and with no network, and leaves nothing', async () => {
    const s = setup(dockerFor({}, { images: [DEFAULT_DOCKER_IMAGE], resources: { cpu: 2, memory_mb: 1024 } }), undefined);
    const seen = spawnSync('docker', ['volume', 'ls', '--quiet', '--filter', `label=nectary.work=${s.dir}`], { encoding: 'utf8' });
    expect(seen.stdout).toBe('');
    const r = s.run(withDocker(sh('id -u; docker version --format "server {{.Server.Version}}"; docker ps --all --quiet | wc -l; echo $DOCKER_HOST; wget -T 2 -qO- http://example.org >/dev/null 2>&1 || echo no network')));
    const outcome = await within(r.outcome, 50_000);
    expect(outcome).toMatchObject({ kind: 'exited', code: 0 });
    const lines = r.output.join('').split('\n');
    expect(lines).toContain(String(process.getuid!()));
    expect(lines.some((line) => /^server \d+\./.test(line))).toBe(true);
    // Its own daemon, and empty: it sees no container of this machine, not even its own.
    expect(lines).toContain('0');
    expect(lines).toContain('unix:///run/nectary/docker.sock');
    expect(lines).toContain('no network');
    expect(containersOf(s.dir)).toEqual([]);
    expect(spawnSync('docker', ['volume', 'ls', '--quiet', '--filter', `label=nectary.work=${s.dir}`], { encoding: 'utf8' }).stdout).toBe('');
  });

  it('a worker that starts again removes the containers it left, and no other worker\'s', async () => {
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
  /** A site of the worker's machine, on every address it has: what a job must not reach on its own. */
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

  it('reaches a listed host, and neither one that is not, nor the worker\'s machine, nor a name that leads inside', async () => {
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
