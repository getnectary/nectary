// Public images a queen names by itself, with a stand-in `docker` that has a registry behind it and
// keeps what is pulled. Real processes on the real clock, every wait bounded.

import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DiskWorkspaces, DockerRunner, misfitReason, offerFrom, parsePolicy, type Policy, type RunOutcome } from '../../src/worker/index.ts';
import { JobSchema, type Job, type JobDraft } from '../../src/protocol/index.ts';
import { systemClock, systemRandom } from '../../src/runtime/index.ts';
import { agentJob, commandJob, newKeyPair, SeededRandom } from '../../src/testkit/index.ts';

const keys = new SeededRandom(6464);
const [queen, other] = [newKeyPair(keys), newKeyPair(keys)];
const named = (name: string, digit: string): string => `${name}@sha256:${digit.repeat(64)}`;
const OWN = named('nectary-general', '0');
const [RUST, GCC, BIG] = [named('rust', 'a'), named('ghcr.io/someone/gcc', 'b'), named('big', 'c')];

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Image {
  /** As it travels. Null: the registry does not say. */
  travels: number | null;
  disk: number;
  volumes?: string[];
}

const STAND_IN = `
const fs = require('fs');
const args = process.argv.slice(2);
const read = (name) => JSON.parse(fs.readFileSync(__dirname + '/' + name, 'utf8'));
fs.appendFileSync(__dirname + '/calls', JSON.stringify(args) + '\\n');
const die = (text) => { console.error(text); process.exit(1); };
const at = (image) => __dirname + '/image-' + image.split(':').at(-1);
const registry = read('registry.json');
const [one, two] = args;
const image = args.at(-1);
if (one === 'image' && two === 'inspect') {
  if (!fs.existsSync(at(image))) die('No such image');
  if (args.includes('{{json .Config.Volumes}}')) console.log(JSON.stringify(registry[image]?.volumes ? Object.fromEntries(registry[image].volumes.map((path) => [path, {}])) : null));
} else if (one === 'manifest') {
  const known = registry[image];
  if (!known || known.travels === null) die('no answer');
  console.log(JSON.stringify({ config: { size: 0 }, layers: [{ size: known.travels }] }));
} else if (one === 'pull') {
  if (!registry[image]) die('not found in the registry');
  console.log('aaaaaaaaaaaa: Pulling fs layer\\nbbbbbbbbbbbb: Pulling fs layer\\naaaaaaaaaaaa: Pull complete');
  fs.writeFileSync(at(image), image);
} else if (one === 'images') {
  for (const [name, { disk }] of Object.entries(registry)) if (fs.existsSync(at(name))) console.log(name.split('@')[1] + ' ' + disk + 'B');
} else if (one === 'image' && two === 'rm') {
  if (!fs.existsSync(at(image))) die('No such image');
  fs.rmSync(at(image));
} else if (one === 'start') {
  const wait = () => fs.existsSync(__dirname + '/hold') ? setTimeout(wait, 20) : undefined;
  wait();
} else if (one === 'inspect') console.log(JSON.stringify({ Status: 'exited', ExitCode: 0, OOMKilled: false, Error: '' }));
`;

function worker(overrides: Record<string, unknown> = {}, registry: Record<string, Image> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'nectary-guest-'));
  dirs.push(dir);
  const bin = join(dir, 'docker');
  writeFileSync(bin, `#!${process.execPath}\n${STAND_IN}`);
  chmodSync(bin, 0o755);
  const all: Record<string, Image> = { [RUST]: { travels: 100, disk: 300 }, [GCC]: { travels: 100, disk: 300 }, [BIG]: { travels: 5_000, disk: 9_000 }, ...registry };
  writeFileSync(join(dir, 'registry.json'), JSON.stringify(all));
  const at = (image: string) => join(dir, `image-${image.split(':').at(-1)!}`);
  writeFileSync(at(OWN), OWN);
  let policy = rules(overrides);
  const work = join(dir, 'work');
  const make = () => new DockerRunner({ clock: systemClock, random: systemRandom, root: work, policy: () => policy, docker: bin });
  let runner = make();
  const workspaces = new DiskWorkspaces({ root: work, blobs: () => Promise.reject(new Error('no blobs')), random: systemRandom });
  const start = (job: Job) => {
    let output = '';
    const handle = runner.run(job, workspaces.create(job.job_id), (chunk) => (output += chunk));
    return { ...handle, output: () => output };
  };
  return {
    start,
    run: (job: Job): Promise<RunOutcome> => start(job).outcome,
    has: (image: string) => existsSync(at(image)),
    put: (image: string) => writeFileSync(at(image), image),
    hold: () => writeFileSync(join(dir, 'hold'), ''),
    letGo: () => rmSync(join(dir, 'hold')),
    edit: (change: Record<string, unknown>) => (policy = rules(change)),
    restart: () => (runner = make()),
    // The file is there, and empty, for a moment before its first line is.
    calls: (name: string) => (existsSync(join(dir, 'calls')) ? readFileSync(join(dir, 'calls'), 'utf8') : '[]').split('\n').filter((line) => line !== '').map((line) => JSON.parse(line) as string[]).filter((call) => call[0] === name),
  };
}

function rules(overrides: Record<string, unknown> = {}): Policy {
  return parsePolicy({
    queens: { [queen.id]: { kinds: ['command', 'agent'], sandboxes: ['docker'], images: 'any' }, [other.id]: { kinds: ['command'], sandboxes: ['docker'] } },
    adapters: ['claude'],
    agent_images: { claude: [OWN] },
    images: [OWN],
    resources: { cpu: 2, memory_mb: 256, gpu: true, os: 'linux' },
    max_wall_s: 3600,
    max_out_bytes: 100_000_000,
    slots: 2,
    keep_idle_ms: 0,
    ...overrides,
  });
}

const asks = (image: string, needs: Record<string, unknown> = {}, from = queen): Job =>
  JobSchema.parse(commandJob(from, keys, { run: { kind: 'command', argv: ['true'] }, needs: { image, ...needs } } as Partial<JobDraft>));

async function until(check: () => boolean): Promise<void> {
  for (let waited = 0; !check(); waited += 25) {
    if (waited > 10_000) throw new Error('not so after 10 s');
    await new Promise<void>((resolve) => systemClock.after(25, resolve));
  }
}

const REFUSED = { kind: 'refused', reason: 'policy_image' };

describe('images: "any" in the policy', () => {
  it('lets a command job of that queen name any image, and of no other', () => {
    const policy = rules();
    expect(misfitReason(asks(RUST), policy)).toBeNull();
    expect(misfitReason(asks(GCC), policy)).toBeNull();
    expect(misfitReason(asks(RUST, {}, other), policy)).toBe('policy_image');
    expect(misfitReason(asks(OWN, {}, other), policy)).toBeNull();
    expect(offerFrom(policy, 1, []).any_image).toEqual([queen.id]);
    expect(offerFrom(rules({ queens: { [other.id]: { kinds: ['command'], sandboxes: ['docker'] } } }), 1, [])).not.toHaveProperty('any_image');
  });

  it('never for a job with a GPU nor for an agent, which keep to the lists of the owner', () => {
    const policy = rules();
    expect(misfitReason(asks(RUST, { resources: { gpu: true } }), policy)).toBe('policy_image');
    expect(misfitReason(asks(OWN, { resources: { gpu: true } }), policy)).toBeNull();
    const agent = (image: string) => JobSchema.parse(agentJob(queen, keys, { run: { kind: 'agent', adapters: ['claude'], instructions: 'x' }, needs: { image } } as Partial<JobDraft>));
    expect(misfitReason(agent(RUST), policy)).toBe('policy_image');
    expect(misfitReason(agent(OWN), policy)).toBeNull();
  });

  it('only from the registries allowed, read from the name as docker reads it', () => {
    const policy = rules();
    for (const name of ['quay.io/a/b', 'localhost/a', 'localhost:5000/a', 'evil.example/docker.io/a']) expect(misfitReason(asks(named(name, 'd')), policy)).toBe('policy_image');
    for (const name of ['a', 'library/a', 'docker.io/library/a', 'ghcr.io/a/b']) expect(misfitReason(asks(named(name, 'd')), policy)).toBeNull();
    expect(misfitReason(asks(named('quay.io/a/b', 'd')), rules({ image_registries: ['quay.io'] }))).toBeNull();
    expect(misfitReason(asks(RUST), rules({ image_registries: ['quay.io'] }))).toBe('policy_image');
  });
});

describe('the images queens name, on the worker', { timeout: 30_000 }, () => {
  it('are pulled once, saying how far, and the job runs in them', async () => {
    const d = worker();
    const first = d.start(asks(RUST));
    expect(await first.outcome).toMatchObject({ kind: 'exited', code: 0 });
    expect(first.output()).toContain(`nectary: pulling image ${RUST}\n`);
    expect(first.output()).toContain(`nectary: pulling image ${RUST}: 1 of 2 layers\n`);
    expect(await d.run(asks(RUST))).toMatchObject({ kind: 'exited', code: 0 });
    expect(d.calls('pull')).toHaveLength(1);
    expect(d.calls('create').map((call) => call.at(-1))).toEqual([RUST, RUST]);
  });

  it('over the size allowed are refused before the pull; when the registry does not say it, after, and nothing stays', async () => {
    const d = worker({ max_image_bytes: 1_000 }, { [GCC]: { travels: null, disk: 2_000 } });
    expect(await d.run(asks(BIG))).toMatchObject({ ...REFUSED, message: expect.stringMatching(/takes 5000 bytes .* at most 1000/) });
    expect(d.calls('pull')).toHaveLength(0);
    expect(await d.run(asks(GCC))).toMatchObject({ ...REFUSED, message: expect.stringMatching(/takes 2000 bytes/) });
    expect(d.calls('pull')).toHaveLength(1);
    expect([d.has(BIG), d.has(GCC)]).toEqual([false, false]);
    expect(d.calls('create')).toHaveLength(0);
  });

  it('over the cache go, the least used first; never one the owner had or lists, also after a restart', async () => {
    const third = named('third', 'd');
    const had = named('had', 'e');
    const d = worker({ image_cache_bytes: 700 }, { [third]: { travels: 100, disk: 300 }, [had]: { travels: 100, disk: 300 } });
    d.put(had);
    await d.run(asks(had));
    await d.run(asks(RUST));
    await d.run(asks(GCC));
    await d.run(asks(RUST));
    d.restart();
    await d.run(asks(third));
    expect([RUST, GCC, third, had, OWN].map(d.has)).toEqual([true, false, true, true, true]);
    // Listed by the owner since: no longer the queen's, so it neither counts nor goes.
    d.edit({ image_cache_bytes: 1, images: [OWN, RUST] });
    await d.run(asks(third));
    expect([RUST, third].map(d.has)).toEqual([true, false]);
  });

  it('are not removed under a running job, but once it ends', async () => {
    const d = worker({ image_cache_bytes: 1 });
    d.hold();
    const [a, b] = [d.start(asks(RUST)), d.start(asks(GCC))];
    await until(() => d.calls('start').length === 2);
    expect([d.has(RUST), d.has(GCC)]).toEqual([true, true]);
    d.letGo();
    await Promise.all([a.outcome, b.outcome]);
    expect([d.has(RUST), d.has(GCC)]).toEqual([false, false]);
  });

  it('one the machine had already is asked of the registry all the same: a private one of the owner is not for queens', async () => {
    const d = worker();
    const mine = named('my-private-app', 'f');
    d.put(mine);
    expect(await d.run(asks(mine))).toMatchObject({ kind: 'crashed', error: expect.stringMatching(/could not pull/) });
    expect(d.calls('create')).toHaveLength(0);
    expect(d.has(mine)).toBe(true);
  });

  it('get memory and not disk for the volumes they declare; one whose volume cannot be written so is refused', async () => {
    const odd = named('odd', 'd');
    const d = worker({}, { [RUST]: { travels: 1, disk: 1, volumes: ['/var/lib/data', '/tmp/'] }, [odd]: { travels: 1, disk: 1, volumes: ['/data:rw,size=1'] } });
    await d.run(asks(RUST));
    const create = d.calls('create')[0]!;
    expect(create.filter((_, index) => create[index - 1] === '--tmpfs')).toEqual(['/var/tmp', '/var/lib/data']);
    expect(await d.run(asks(odd))).toMatchObject(REFUSED);
  });

  it('with "any" taken out while a job runs: that one goes on, the next is refused', async () => {
    const d = worker();
    d.hold();
    const running = d.start(asks(RUST));
    await until(() => d.calls('start').length === 1);
    const without = { queens: { [queen.id]: { kinds: ['command'], sandboxes: ['docker'] } } };
    d.edit(without);
    expect(misfitReason(asks(RUST), rules(without))).toBe('policy_image');
    d.letGo();
    expect(await running.outcome).toMatchObject({ kind: 'exited', code: 0 });
  });
});
