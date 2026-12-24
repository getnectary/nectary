// The general image: built by hand, and by a donor that starts. With a stand-in `docker`.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { buildBehind, buildImage, loadImage, readyImages, saveImage, SMALL_NOTES, type ImageCommand } from '../../src/cli/image.ts';
import { hostPolicyProblem } from '../../src/cli/donor.ts';
import { DEFAULT_RELAY_IMAGE, parsePolicy } from '../../src/donor/index.ts';
import { MAX_IMAGE_NOTES } from '../../src/node/index.ts';
import { newKeyPair, SeededRandom } from '../../src/testkit/index.ts';
import { standInDocker, type State } from './stand-in-docker.ts';

const project = newKeyPair(new SeededRandom(64)).id;
const GCC = `gcc@sha256:${'c'.repeat(64)}`;

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** `beside`: a second donor on the same machine, with a policy of its own and the same docker. */
function machine(policy: Record<string, unknown> = {}, beside?: { command: ImageCommand; dir: string }) {
  const dir = mkdtempSync(join(tmpdir(), 'nectary-image-'));
  dirs.push(dir);
  const at = { ...(beside === undefined ? standInDocker(dir) : { docker: beside.command.docker!, state: join(beside.dir, 'state.json') }), policy: join(dir, 'policy.json'), folder: join(dir, 'general') };
  mkdirSync(at.folder);
  const rules = { projects: { [project]: { kinds: ['command'], sandboxes: ['docker'] } }, resources: { cpu: 1, memory_mb: 512 }, max_wall_s: 60, max_out_bytes: 1_000, slots: 1, keep_idle_ms: 0, ...policy };
  writeFileSync(at.policy, JSON.stringify(rules), { mode: 0o600 });
  const said: string[] = [];
  const command: ImageCommand = { policy: at.policy, docker: at.docker, folder: at.folder, say: (line) => void said.push(line) };
  return {
    dir,
    command,
    said,
    dockerfile: (version: number | string, words = 'gcc 12, make', more = '') => writeFileSync(join(at.folder, 'Dockerfile'), `FROM base\n${more}\nLABEL nectary.general=${version}\nLABEL nectary.notes="${words}"\n`),
    text: () => readFileSync(at.policy, 'utf8'),
    policy: () => parsePolicy(JSON.parse(readFileSync(at.policy, 'utf8'))),
    edit: (change: Record<string, unknown>) => writeFileSync(at.policy, JSON.stringify({ ...JSON.parse(readFileSync(at.policy, 'utf8')), ...change })),
    state: () => JSON.parse(readFileSync(at.state, 'utf8')) as State,
    setState: (change: Partial<State>) => writeFileSync(at.state, JSON.stringify({ ...JSON.parse(readFileSync(at.state, 'utf8')), ...change })),
    calls: () => (existsSync(join(dir, 'calls')) ? readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as string[]) : []),
  };
}

// Each call to docker is a process: under the whole suite's load, several take seconds.
describe('the general image', { timeout: 30_000 }, () => {
  it('build puts it first in the policy, with its version and words, and keeps the rest', () => {
    const m = machine({ images: [GCC], egress: ['example.org'] });
    m.dockerfile(1);
    expect(hostPolicyProblem(parsePolicy({ ...JSON.parse(m.text()), images: [] }))).toMatch(/images is empty/);
    buildImage(m.command);
    const policy = m.policy();
    expect(policy.images).toEqual([expect.stringMatching(/^nectary-general@sha256:[0-9a-f]{64}$/), GCC]);
    expect(policy).toMatchObject({ image_notes: 'general 1: gcc 12, make', egress: ['example.org'] });
    expect(hostPolicyProblem(policy)).toBeNull();
    // The provenance holds the time of the build: with it the same image has another digest each time.
    expect(m.calls().find((call) => call[0] === 'build')).toContain('--provenance=false');
    expect(statSync(m.command.policy).mode & 0o777).toBe(0o600);
    expect(readdirSync(m.dir).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  it('build again with nothing changed leaves the policy as it was, byte for byte, and the image there', () => {
    const m = machine();
    m.dockerfile(1);
    buildImage(m.command);
    const before = m.text();
    buildImage(m.command);
    expect(m.text()).toBe(before);
    expect(Object.keys(m.state().images)).toEqual([m.policy().images[0]!.split('@')[1]]);
    expect(Object.keys(m.state().tags)).toHaveLength(1);
  });

  it('a new version takes the place of the old one, which is in the policy and in docker no more', () => {
    const m = machine({ images: [GCC] });
    m.dockerfile(1);
    buildImage(m.command);
    const old = m.policy().images[0]!;
    m.dockerfile(2, 'gcc 14');
    buildImage(m.command);
    const policy = m.policy();
    expect(policy.images).toHaveLength(2);
    expect(policy.images).not.toContain(old);
    expect(policy.images[1]).toBe(GCC);
    expect(policy.image_notes).toBe('general 2: gcc 14');
    expect(Object.keys(m.state().images)).toEqual([policy.images[0]!.split('@')[1]]);
  });

  it('an old image a job still runs in stays, and the next build takes it away', () => {
    const m = machine();
    m.dockerfile(1);
    buildImage(m.command);
    const old = m.policy().images[0]!.split('@')[1]!;
    m.setState({ used: [old] });
    m.dockerfile(2);
    buildImage(m.command);
    expect(m.policy().image_notes).toMatch(/^general 2/);
    expect(m.said.join('\n')).toMatch(/stays for now.*container is using it/);
    expect(Object.keys(m.state().images)).toContain(old);
    m.setState({ used: [] });
    buildImage(m.command);
    expect(Object.keys(m.state().images)).not.toContain(old);
  });

  it('two donors on one machine: a build of one takes nothing from the other, whether their images are the same or not', () => {
    const one = machine();
    const other = machine({}, one);
    const digestOf = (m: typeof one) => m.policy().images[0]!.split('@')[1]!;
    one.dockerfile(1);
    buildImage(one.command);
    // The same version with other bytes, as when docker's cache was made again.
    other.dockerfile(1, 'gcc 12, make', 'RUN date');
    buildImage(other.command);
    expect(Object.keys(one.state().images).sort()).toEqual([digestOf(one), digestOf(other)].sort());
    expect(digestOf(one)).not.toBe(digestOf(other));

    // Now the same one for both: it stays for the one that still names it, and goes when nobody does.
    one.dockerfile(1, 'gcc 12, make', 'RUN date');
    buildImage(one.command);
    const shared = digestOf(other);
    expect(Object.keys(one.state().images)).toEqual([shared]);
    one.dockerfile(2);
    buildImage(one.command);
    expect(Object.keys(one.state().images)).toContain(shared);
    other.dockerfile(2);
    buildImage(other.command);
    expect(Object.keys(one.state().images)).toEqual([digestOf(one)]);
  });

  it('a file saved by one donor and loaded by another on the same machine leaves each with its own', () => {
    const one = machine();
    const other = machine({}, one);
    one.dockerfile(1);
    buildImage(one.command);
    const file = join(one.dir, 'general.tar');
    saveImage(file, one.command);
    loadImage(file, other.command);
    expect(Object.keys(one.state().tags)).toHaveLength(2);
    one.dockerfile(2);
    buildImage(one.command);
    expect(Object.keys(one.state().images)).toContain(other.policy().images[0]!.split('@')[1]);
  });

  it('a build that fails, or an image with no version or digest, leaves the policy and its image as they were', () => {
    const m = machine();
    m.dockerfile(1);
    buildImage(m.command);
    const before = m.text();
    const digest = m.policy().images[0]!.split('@')[1]!;
    m.dockerfile(2, 'x', 'RUN false');
    expect(() => buildImage(m.command)).toThrow(/docker build .*failed/);
    m.dockerfile('two');
    expect(() => buildImage(m.command)).toThrow(/no label nectary.general/);
    m.setState({ digests: false });
    m.dockerfile(3);
    expect(() => buildImage(m.command)).toThrow(/containerd image store/);
    expect(m.text()).toBe(before);
    expect(Object.keys(m.state().images)).toContain(digest);
  });

  it('a policy that cannot be read is said before anything is built', () => {
    const m = machine({ slots: 'many' });
    m.dockerfile(1);
    const before = m.text();
    expect(() => buildImage(m.command)).toThrow(/policy\.json/);
    expect(m.calls()).toEqual([]);
    expect(m.text()).toBe(before);
  });

  it("the owner's own words stay through a build, under the new version; the image's words follow the image", () => {
    const m = machine();
    m.dockerfile(1, 'gcc 12');
    buildImage(m.command);
    m.dockerfile(2, 'gcc 14');
    buildImage(m.command);
    expect(m.policy().image_notes).toBe('general 2: gcc 14');
    m.edit({ image_notes: 'general 2: gcc 14, on the fast machine' });
    m.dockerfile(3, 'gcc 15');
    buildImage(m.command);
    expect(m.policy().image_notes).toBe('general 3: gcc 14, on the fast machine');
  });

  it('load on another machine gives the digest save gave, first in its policy', () => {
    const [one, other] = [machine(), machine({ images: [GCC] })];
    one.dockerfile(4);
    buildImage(one.command);
    const file = join(one.dir, 'general.tar');
    saveImage(file, one.command);
    loadImage(file, other.command);
    expect(other.policy().images).toEqual([one.policy().images[0], GCC]);
    expect(other.policy().image_notes).toBe(one.policy().image_notes);
    expect(one.said.at(-1)).toContain(one.policy().images[0]!.split('@')[1]);
  });

  it('load refuses an image for another kind of machine, and save a policy with no general image', () => {
    const [one, other] = [machine(), machine()];
    one.dockerfile(1);
    buildImage(one.command);
    const file = join(one.dir, 'general.tar');
    saveImage(file, one.command);
    other.setState({ arch: 'amd64' });
    const before = other.text();
    expect(() => loadImage(file, other.command)).toThrow(/for arm64 machines and this one is amd64/);
    expect(other.text()).toBe(before);
    expect(other.state().images).toEqual({});
    expect(() => saveImage(file, other.command)).toThrow(/no general image: run build first/);
  });

  it('as a command: what it did on stdout, and a wrong call answered with the usage', () => {
    const m = machine();
    m.dockerfile(1);
    buildImage(m.command);
    const run = (...args: string[]) => spawnSync(process.execPath, [fileURLToPath(new URL('../../src/cli/image.ts', import.meta.url)), ...args, '--policy', m.command.policy, '--docker', m.command.docker!], { encoding: 'utf8' });
    const saved = run('save', join(m.dir, 'general.tar'));
    expect(saved).toMatchObject({ status: 0, stdout: expect.stringMatching(/general 1, sha256:[0-9a-f]{64}, for arm64/) });
    expect(run('publish')).toMatchObject({ status: 2, stderr: expect.stringMatching(/usage:/) });
  });

  it('the Dockerfile of the repo starts from a pinned image and says its version and what it carries', () => {
    const text = readFileSync(new URL('../../images/general/Dockerfile', import.meta.url), 'utf8');
    expect(text).toMatch(/^FROM \S+@sha256:[0-9a-f]{64}$/m);
    expect(text).toMatch(/^LABEL nectary\.general=\d+$/m);
    const words = /^LABEL nectary\.notes="(.+)"$/m.exec(text)?.[1] ?? '';
    expect(words).toContain('gcc');
    expect(`general 999: ${words}`.length).toBeLessThanOrEqual(MAX_IMAGE_NOTES);
  });
});

describe('a donor that starts', { timeout: 30_000 }, () => {
  const builds = (m: ReturnType<typeof machine>) => m.calls().filter((call) => call[0] === 'build').length;
  /** As a donor does: what a job runs in at once, and then, behind the work, the general image. */
  const starts = async (command: ImageCommand) => {
    const at: Array<string | null> = [];
    const ready = await readyImages(command);
    if (ready.behind) await buildBehind(command, (line) => void at.push(line)).done;
    return { ...ready, at };
  };

  it('has a small image at once, and the general one behind it, once: with it there it gets and builds nothing', async () => {
    const m = machine();
    m.dockerfile(1);
    expect(await readyImages(m.command)).toEqual({ problem: null, behind: true });
    expect(builds(m)).toBe(0);
    expect(m.policy()).toMatchObject({ images: [DEFAULT_RELAY_IMAGE], image_notes: SMALL_NOTES });
    expect(hostPolicyProblem(m.policy())).toBeNull();

    const { at } = await starts(m.command);
    expect(at).toEqual([expect.stringContaining('building the general image'), null]);
    expect(m.said.at(-1)).toMatch(/general 1/);
    expect(m.policy().images).toEqual([expect.stringMatching(/^nectary-general@sha256:/), DEFAULT_RELAY_IMAGE]);
    // The words of the small one are not its owner's: they go with it.
    expect(m.policy().image_notes).toBe('general 1: gcc 12, make');
    const before = m.text();
    expect(await starts(m.command)).toEqual({ problem: null, behind: false, at: [] });
    expect([builds(m), m.calls().filter((call) => call[0] === 'pull').length]).toEqual([1, 1]);
    expect(m.text()).toBe(before);
  });

  it('builds again when the Dockerfile is newer, or the image is gone from docker, and not when it is older; an older one works meanwhile', async () => {
    const m = machine();
    m.dockerfile(2);
    await starts(m.command);
    m.dockerfile(3);
    expect(await readyImages(m.command)).toEqual({ problem: null, behind: true });
    expect(m.policy().image_notes).toMatch(/^general 2/);
    await starts(m.command);
    expect(m.policy().image_notes).toMatch(/^general 3/);
    m.setState({ images: {}, tags: {} });
    await starts(m.command);
    expect(builds(m)).toBe(3);
    m.dockerfile(1);
    await starts(m.command);
    expect(builds(m)).toBe(3);
  });

  it('does nothing where no command job can run in Docker, nor when the policy says no, nor with a docker that does not answer', async () => {
    const only = (kinds: string[], sandboxes: string[]) => ({ projects: { [project]: { kinds, sandboxes } } });
    for (const m of [machine(only(['agent'], ['docker'])), machine(only(['command'], ['host'])), machine({ general_image: false, images: [GCC] })]) {
      m.dockerfile(1);
      const before = m.text();
      expect(await starts(m.command)).toMatchObject({ problem: null, behind: false });
      expect(builds(m)).toBe(0);
      expect(m.text()).toBe(before);
    }
    const m = machine();
    expect(await starts({ ...m.command, docker: join(m.dir, 'none') })).toMatchObject({ problem: null, behind: false });
  });

  it('with an image of its owner it gets no small one, and a build that fails leaves it at work with what there is, saying so', async () => {
    const other = machine({ images: [GCC] });
    other.dockerfile(1, 'x', 'RUN false');
    expect(await starts(other.command)).toMatchObject({ problem: null });
    expect(other.said.at(-1)).toMatch(/could not build the general image: docker build .*failed: RUN false: exit code 1\. It is tried again at the next start/);
    expect(other.policy().images).toEqual([GCC]);

    // Its own of before is gone from docker: it must not stay the first, or every job would try to pull it.
    const gone = machine({ images: [GCC] });
    gone.dockerfile(1);
    await starts(gone.command);
    gone.setState({ images: {}, tags: {} });
    gone.dockerfile(2, 'x', 'RUN false');
    expect(await starts(gone.command)).toMatchObject({ problem: null });
    expect(gone.policy().images).toEqual([GCC]);
    expect(gone.policy()).not.toHaveProperty('image_notes');
  });

  it('with no image at all and none to be had, it says why and does not start', async () => {
    const alone = machine();
    alone.dockerfile(1);
    alone.setState({ offline: true });
    expect(await readyImages(alone.command)).toEqual({ problem: expect.stringMatching(/docker could not get node:24-alpine.*no route to host.*no other image/), behind: false });
    expect(alone.policy().images).toEqual([]);
  });

  it('what the owner wrote while the image was built stays', async () => {
    const m = machine({ images: [GCC] });
    m.dockerfile(1);
    const { behind } = await readyImages(m.command);
    expect(behind).toBe(true);
    const building = buildBehind(m.command, () => undefined);
    m.edit({ egress: ['example.org'] });
    await building.done;
    expect(m.policy().images).toEqual([expect.stringMatching(/^nectary-general@/), GCC]);
    expect(m.policy().egress).toEqual(['example.org']);
  });
});
