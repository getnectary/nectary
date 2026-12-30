// A job's setup, on the worker: run once over the job's image, kept as an image, and the job run in that. With a
// stand-in `docker` that keeps what is committed. Real processes on the real clock, every wait bounded.

import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DiskWorkspaces, DockerRunner, misfitReason, offerFrom, parsePolicy, sandboxFor, type Policy, type RunOutcome } from '../../src/worker/index.ts';
import { setupId } from '../../src/node/index.ts';
import { JobSchema, type Job, type JobDraft } from '../../src/protocol/index.ts';
import { systemClock, systemRandom } from '../../src/runtime/index.ts';
import { agentJob, commandJob, newKeyPair, SeededRandom } from '../../src/testkit/index.ts';

const keys = new SeededRandom(9191);
const [queen, other] = [newKeyPair(keys), newKeyPair(keys)];
const BASE = `nectary-general@sha256:${'0'.repeat(64)}`;
const OTHER_BASE = `nectary-other@sha256:${'1'.repeat(64)}`;
const VLC = 'apt-get update\napt-get install -y vlc';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// `exit`: the code the next setups end with. `size`: what docker says an image made here takes.
const STAND_IN = `
const fs = require('fs');
const args = process.argv.slice(2);
fs.appendFileSync(__dirname + '/calls', JSON.stringify(args) + '\\n');
const die = (text) => { console.error(text); process.exit(1); };
const at = (image) => __dirname + '/image-' + image.replace(/[^a-z0-9]/g, '_');
const said = (name, or) => fs.existsSync(__dirname + '/' + name) ? Number(fs.readFileSync(__dirname + '/' + name, 'utf8')) : or;
const [one, two] = args;
const last = args.at(-1);
if (one === 'image' && two === 'inspect') {
  if (!last.includes('@sha256:') && !fs.existsSync(at(last))) die('No such image');
  if (args.includes('{{.Size}}')) console.log(String(said('size', 1000)));
} else if (one === 'create' && fs.existsSync(__dirname + '/blind')) {
  die('Error response from daemon: invalid mount config for type "bind": bind source path does not exist: /host_mnt/x');
} else if (one === 'commit') {
  fs.writeFileSync(at(last), '');
} else if (one === 'image' && two === 'rm') {
  if (!fs.existsSync(at(last))) die('No such image');
  fs.rmSync(at(last));
} else if (one === 'start' && last.endsWith('-setup')) {
  console.log('Setting up vlc');
} else if (one === 'inspect') {
  console.log(JSON.stringify({ Status: 'exited', ExitCode: last.endsWith('-setup') ? said('exit', 0) : 0, OOMKilled: false, Error: '' }));
}
`;

function rules(overrides: Record<string, unknown> = {}, lent: Record<string, unknown> = { setups: 'any' }): Policy {
  return parsePolicy({
    queens: { [queen.id]: { kinds: ['command', 'agent'], sandboxes: ['docker', 'host'], ...lent } },
    adapters: ['fake'],
    images: [BASE, OTHER_BASE],
    resources: { cpu: 2, memory_mb: 512, os: 'linux' },
    egress: [],
    max_wall_s: 3600,
    max_out_bytes: 100_000_000,
    slots: 1,
    keep_idle_ms: 0,
    ...overrides,
  });
}

const brings = (setup: string, needs: JobDraft['needs'] = {}, from = queen): Job => JobSchema.parse(commandJob(from, keys, { run: { kind: 'command', argv: ['make', 'test'] }, needs: { setup, ...needs } }));

function worker(overrides: Record<string, unknown> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'nectary-setup-'));
  dirs.push(dir);
  const bin = join(dir, 'docker');
  writeFileSync(bin, `#!${process.execPath}\n${STAND_IN}`);
  chmodSync(bin, 0o755);
  const policy = rules(overrides);
  const workspaces = new DiskWorkspaces({ root: join(dir, 'work'), blobs: () => Promise.reject(new Error('no blobs')), random: systemRandom });
  const runner = new DockerRunner({ clock: systemClock, random: systemRandom, root: join(dir, 'work'), policy: () => policy, docker: bin, graceMs: 500 });
  const start = (job: Job) => {
    const said: string[] = [];
    const handle = runner.run(job, workspaces.create(job.job_id), (chunk) => said.push(chunk));
    const outcome = Promise.race([handle.outcome, new Promise<RunOutcome>((_, reject) => systemClock.after(25_000, () => reject(new Error('no outcome'))))]);
    return { outcome, output: () => said.join('') };
  };
  const calls = (...words: string[]) =>
    (existsSync(join(dir, 'calls')) ? readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n') : []).map((line) => JSON.parse(line) as string[]).filter((call) => words.every((word, at) => call[at] === word));
  const say = (name: string, value: number) => writeFileSync(join(dir, name), String(value));
  return { start, run: (job: Job) => start(job).outcome, calls, say };
}

const after = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

describe('a setup in the policy', () => {
  it('is run for a queen that may bring any, for one said yes to by its hash, and for the job its owner let have it: no other', () => {
    const job = brings(VLC);
    expect(misfitReason(job, rules())).toBeNull();
    expect(misfitReason(job, rules({}, {}))).toBe('policy_image');
    expect(misfitReason(job, rules({}, { setups: [setupId(VLC)] }))).toBeNull();
    expect(misfitReason(brings(`${VLC} gimp`), rules({}, { setups: [setupId(VLC)] }))).toBe('policy_image');
    const let_ = (grant: Record<string, unknown>) => rules({ grants: { [job.job_id]: { queen: queen.id, ...grant } } }, {});
    expect(misfitReason(job, let_({ setup: setupId(VLC) }))).toBeNull();
    expect(misfitReason(job, let_({ setup: setupId('other') }))).toBe('policy_image');
    expect(misfitReason(job, rules({ grants: { [job.job_id]: { queen: other.id, setup: setupId(VLC) } } }, {}))).toBe('policy_image');
  });

  it('never outside Docker', () => {
    expect(misfitReason(brings(VLC, { sandbox: 'host' }), rules())).toBe('policy_sandbox');
    expect(misfitReason(brings(VLC), rules({}, { setups: 'any', sandboxes: ['host'] }))).toBe('policy_sandbox');
    expect(misfitReason(brings(VLC, { sandbox: 'any' }), rules())).toBeNull();
  });

  it('of an agent job is run by the same yes, over the image of its CLI and so in Docker, and one with a GPU is as any', () => {
    const agent = JobSchema.parse(agentJob(queen, keys, { needs: { setup: VLC, sandbox: 'any' } }));
    const images = { agent_images: { fake: [BASE] } };
    expect(misfitReason(agent, rules(images))).toBeNull();
    expect(sandboxFor(agent, rules(images))).toBe('docker');
    expect(misfitReason(agent, rules(images, {}))).toBe('policy_image');
    expect(misfitReason(agent, rules(images, { setups: [setupId(VLC)] }))).toBeNull();
    // Its CLI runs on the machine alone there: nothing to run the setup over.
    expect(misfitReason(agent, rules())).toBe('policy_sandbox');
    const cards = { resources: { cpu: 2, memory_mb: 512, os: 'linux', gpu: true } };
    expect(misfitReason(brings(VLC, { resources: { gpu: true } }), rules(cards))).toBeNull();
    expect(misfitReason(brings(VLC, { resources: { gpu: true } }), rules(cards, {}))).toBe('policy_image');
    expect(misfitReason(JobSchema.parse(agentJob(queen, keys, { needs: { setup: VLC, resources: { gpu: true } } })), rules({ ...images, ...cards }))).toBeNull();
  });

  it('is offered per queen with jobs in Docker: those said yes to, or any; a hash that is none is refused in the file', () => {
    expect(offerFrom(rules(), 1, []).setups_for).toEqual({ [queen.id]: 'any' });
    expect(offerFrom(rules({}, {}), 1, []).setups_for).toEqual({ [queen.id]: [] });
    expect(offerFrom(rules({}, { setups: [setupId(VLC)] }), 1, []).setups_for).toEqual({ [queen.id]: [setupId(VLC)] });
    expect(offerFrom(rules({}, { sandboxes: ['host'] }), 1, [])).not.toHaveProperty('setups_for');
    expect(offerFrom(rules({}, { kinds: ['agent'], setups: 'any' }), 1, []).setups_for).toEqual({ [queen.id]: 'any' });
    const job = brings(VLC);
    expect(offerFrom(rules({ grants: { [job.job_id]: { queen: queen.id, setup: setupId(VLC) } } }, {}), 1, []).grants).toEqual({ [job.job_id]: { setup: setupId(VLC) } });
    expect(() => rules({}, { setups: ['vlc'] })).toThrow(/setups/);
  });
});

describe('a job, on a worker whose folder Docker lost sight of', { timeout: 30_000 }, () => {
  it('fails saying what to do about it', async () => {
    const d = worker();
    d.say('blind', 1);
    const job = JobSchema.parse(commandJob(queen, keys, { run: { kind: 'command', argv: ['make'] } }));
    expect(await d.run(job)).toMatchObject({ kind: 'crashed', error: expect.stringMatching(/start Docker Desktop again\. Docker says: .*does not exist/) });
  });
});

describe('a setup, on the worker', { timeout: 30_000 }, () => {
  it('runs once over the image, as root and with none of the job\'s folders, and the job runs in what it made, closed as any other', async () => {
    const d = worker();
    const first = d.start(brings(VLC));
    expect(await first.outcome).toMatchObject({ kind: 'exited', code: 0 });
    expect(first.output()).toMatch(/^nectary: fetching inputs\nnectary: running the setup, once[^\n]*\nSetting up vlc\n/);
    const [made, job] = d.calls('create') as [string[], string[]];
    expect(after(made, '--user')).toBe('0:0');
    expect(made).not.toContain('--mount');
    expect(made).not.toContain('--read-only');
    expect(made).not.toContain('--env');
    expect(after(made, '--network')).toBe('none');
    expect(after(made, '--memory')).toBe('512m');
    expect(made.slice(-4)).toEqual(['--entrypoint=/bin/sh', BASE, '-c', VLC]);
    const [commit] = d.calls('commit') as [string[]];
    expect(commit[1]).toBe(after(made, '--name'));
    expect(commit[2]).toMatch(/^nectary-setup:[0-9a-f]{40}$/);
    expect(after(job, '--user')).toBe(`${process.getuid!()}:${process.getgid!()}`);
    expect(after(job, '--cap-drop')).toBe('ALL');
    expect(job).toContain('--read-only');
    expect(job.slice(-3)).toEqual(['--entrypoint=make', commit[2], 'test']);
    // Nothing of the setup stays but the image.
    expect(d.calls('rm').some((call) => call.includes(after(made, '--name')!))).toBe(true);
  });

  it('of a job with a GPU is run without the cards, and the job has them', async () => {
    const d = worker({ resources: { cpu: 2, memory_mb: 512, os: 'linux', gpu: true } });
    expect(await d.run(brings(VLC, { resources: { gpu: true } }))).toMatchObject({ kind: 'exited', code: 0 });
    const [made, job] = d.calls('create') as [string[], string[]];
    expect(made).not.toContain('--gpus');
    expect(after(job, '--gpus')).toBe('all');
    expect(job.at(-2)).toMatch(/^nectary-setup:/);
  });

  it('is not run again for a job that brings the same over the same image; another setup, or another image, makes another', async () => {
    const d = worker();
    for (const job of [brings(VLC), brings(VLC), brings(`${VLC} gimp`), brings(VLC, { image: OTHER_BASE })]) expect(await d.run(job)).toMatchObject({ kind: 'exited' });
    const tags = d.calls('create').filter((call) => !call.includes('--entrypoint=/bin/sh')).map((call) => call.at(-2));
    expect(d.calls('commit')).toHaveLength(3);
    expect(tags[0]).toBe(tags[1]);
    expect(new Set(tags).size).toBe(3);
  });

  it('that fails ends the job failed with its code and what it printed, keeps nothing, and the job never runs', async () => {
    const d = worker();
    d.say('exit', 100);
    const run = d.start(brings(VLC));
    expect(await run.outcome).toMatchObject({ kind: 'crashed', reason: 'command_exit_nonzero', error: expect.stringContaining('the setup ended with code 100') });
    expect(run.output()).toContain('Setting up vlc');
    expect(d.calls('commit')).toHaveLength(0);
    expect(d.calls('create')).toHaveLength(1);
    // Mended, it is run again: a failure is not remembered.
    d.say('exit', 0);
    expect(await d.run(brings(VLC))).toMatchObject({ kind: 'exited', code: 0 });
    expect(d.calls('commit')).toHaveLength(1);
  });

  it('that makes an image over the size allowed is refused, and the image is gone', async () => {
    const d = worker({ max_image_bytes: 500 });
    expect(await d.run(brings(VLC))).toMatchObject({ kind: 'refused', reason: 'policy_image', message: expect.stringContaining('takes 1000 bytes') });
    expect(d.calls('image', 'rm')).toHaveLength(1);
    expect(d.calls('create')).toHaveLength(1);
  });

  it('images are counted with those pulled: past the cache the least used goes', async () => {
    const d = worker({ image_cache_bytes: 2_500 });
    for (const setup of ['one', 'two', 'three']) expect(await d.run(brings(setup))).toMatchObject({ kind: 'exited' });
    const tags = d.calls('commit').map((call) => call[2]);
    expect(d.calls('image', 'rm').map((call) => call.at(-1))).toEqual([`docker.io/library/${tags[0]}`]);
  });
});
