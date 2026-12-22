// The Docker runner, twice: with a stand-in `docker` that writes down how it was called (always),
// and with the real one (only where Docker answers and a busybox image is already there: a test
// never pulls). Real processes on the real clock, every wait bounded.

import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { hostPolicyProblem } from '../../src/cli/donor.ts';
import {
  type BlobSource,
  DiskWorkspaces,
  DockerRunner,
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
afterEach(() => {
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

function setup(rules: Policy, docker: string | undefined, options: { dir?: string; graceMs?: number; blobs?: BlobSource } = {}) {
  const dir = options.dir ?? root();
  const workspaces = new DiskWorkspaces({ root: dir, blobs: options.blobs ?? (() => Promise.reject(new Error('no blobs'))), random: systemRandom });
  const runner = new DockerRunner({
    clock: systemClock,
    random: systemRandom,
    root: dir,
    policy: () => rules,
    graceMs: options.graceMs ?? 1_000,
    ...(docker === undefined ? {} : { docker }),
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
if (args[0] === 'inspect') console.log(JSON.stringify(state));
`,
  );
  chmodSync(bin, 0o755);
  const calls = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as string[]) : []);
  return { bin, calls };
}

const after = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

describe('docker runner: how it calls docker', () => {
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

  it('opens the network only for a job that names hosts, under a policy that lets it reach any', async () => {
    const network = async (egress: 'any' | string[], asks: string[]) => {
      const docker = standIn();
      const r = setup(policy({ egress }), docker.bin).run(command(['true'], { needs: { egress: asks } }));
      await r.outcome;
      return { network: after(docker.calls().find((call) => call[0] === 'create')!, '--network'), output: r.output.join('') };
    };
    expect(await network('any', ['example.org'])).toMatchObject({ network: 'bridge' });
    expect(await network('any', [])).toMatchObject({ network: 'none' });
    // Docker cannot keep it to that host: none is safer than all, and the job's output says so.
    const limited = await network(['example.org'], ['example.org']);
    expect(limited.network).toBe('none');
    expect(limited.output).toMatch(/no network in the container/);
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
    const none = { writeOut: () => undefined, listOut: () => [], readOut: () => null };
    expect(await runner.run(agent, none, () => undefined).outcome).toMatchObject({ sandbox: 'host' });
    expect(await runner.run(command(['true']), none, () => undefined).outcome).toMatchObject({ sandbox: 'docker' });
  });

  it('a policy Docker cannot honour is refused before the first job', () => {
    expect(hostPolicyProblem(policy())).toBeNull();
    expect(hostPolicyProblem(both)).toBeNull();
    expect(hostPolicyProblem(policy({ images: [] }))).toMatch(/images is empty/);
    expect(hostPolicyProblem(policy({ images: ['node:24'] }))).toMatch(/node:24 is not pinned/);
    expect(hostPolicyProblem(policy({ projects: { [project.id]: { kinds: ['agent'], sandboxes: ['docker'] } } }))).toMatch(/agent jobs run on this machine only/);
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
