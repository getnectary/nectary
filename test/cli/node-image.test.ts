// The node's image, with the real docker: the commands of docs/node-image.md. Built here from the repository, and
// taken away with its containers and volumes at the end.

import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, readFileSync, realpathSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { cleanUp, codeIn, folder, json, keyIn, nectary, up } from './homes.ts';
import { Browser, openPage, pastTheWarning } from './page-dom.ts';
import { pageHtml } from '../../src/cli/pages.ts';

const ROOT = join(import.meta.dirname, '..', '..');
const DOCKERFILE = 'images/node/Dockerfile';
const BASE = /^FROM (\S+) AS base$/m.exec(readFileSync(join(ROOT, DOCKERFILE), 'utf8'))![1]!;
/** A test never pulls. */
const HERE = spawnSync('docker', ['image', 'inspect', BASE], { stdio: 'ignore', timeout: 10_000 }).status === 0;
const NAME = `nectary-node-test-${process.pid}`;

const docker = (...args: string[]): string => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 });

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  await new Promise((done) => server.close(done));
  return port;
}

/** Nothing of the container is writable but its volume, and it has no privilege. */
function run(name: string, port: number, ...flags: string[]): void {
  const shut = ['--read-only', '--tmpfs', '/tmp', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--memory', '256m'];
  docker('run', '--detach', '--name', name, '--volume', `${name}:/data`, '--publish', `127.0.0.1:${port}:7443`, ...shut, NAME, ...flags);
}

/** A node in a container, with a queen and a worker of its own on this machine, set up as the docs say. */
async function group(letter: string) {
  const name = `${NAME}-${letter}`;
  const port = await freePort();
  const url = `https://127.0.0.1:${port}`;
  run(name, port, '--max-gb', '5');
  await expect.poll(() => docker('logs', name), { timeout: 20_000 }).toContain('nobody sends work through it yet');
  const node = (...args: string[]) => docker('exec', name, 'nectary', 'node', ...args);
  // What a browser sends at the first visit, which is all there is to set.
  const browser = new Browser(pastTheWarning);
  const code = /sets the password: (\S+)/.exec(docker('logs', name))![1]!;
  const first = await browser.fetch(`${url}/first`, { method: 'POST', body: JSON.stringify({ code, password: `the password of ${letter}`, address: url }) });
  expect(first.status, await first.text()).toBe(200);
  const [queenHome, workerHome] = [folder(), folder()];
  const connected = nectary(queenHome, ['join', codeIn(docker('exec', name, 'nectary', 'invite', 'queen', `queen-${letter}`))]);
  expect(connected.code, connected.err).toBe(0);
  const queen = keyIn(connected.out);
  const joined = nectary(workerHome, ['join', codeIn(nectary(queenHome, ['invite', 'worker']).out), '--host', '--no-start']);
  expect(joined.out, joined.err).toContain('the node lets it in');
  const worker = keyIn(joined.out);
  await up(workerHome, ['worker', '--claim-every-ms', '100', '--plain'], /connected to the node/);
  const jobs = (...args: string[]) => nectary(queenHome, ['jobs', ...args]);
  // Told of the worker before a job goes to it.
  expect(jobs('workers').err).toContain('new: worker');
  const job = (...words: string[]): string => {
    const started = jobs('start', '--', ...words);
    expect(started.code, started.err).toBe(0);
    return started.out.trim();
  };
  return { name, port, url, node, queenHome, queen, worker, jobs, job, shown: () => JSON.parse(node('show', '--json')) as Record<string, any> };
}

describe.skipIf(!HERE)('the image of the node', { timeout: 120_000 }, () => {
  beforeAll(() => {
    // In place of the stage that asks the registry for them.
    const deps = folder();
    cpSync(realpathSync(join(ROOT, 'node_modules', 'zod')), join(deps, 'deps', 'node_modules', 'zod'), { recursive: true });
    execFileSync('docker', ['build', '--quiet', '--network', 'none', '--build-context', `deps=${deps}`, '--tag', NAME, '--file', DOCKERFILE, '.'], { cwd: ROOT, stdio: ['ignore', 'ignore', 'pipe'] });
  }, 120_000);
  afterEach(cleanUp);
  afterAll(() => {
    for (const letter of ['a', 'b', 'try']) {
      spawnSync('docker', ['rm', '--force', `${NAME}-${letter}`], { stdio: 'ignore' });
      spawnSync('docker', ['volume', 'rm', `${NAME}-${letter}`], { stdio: 'ignore' });
    }
    spawnSync('docker', ['image', 'rm', NAME], { stdio: 'ignore' });
  });

  it('two of them on one machine: each does its own jobs, knows nothing of the other, and is all in its volume', async () => {
    const [a, b] = await Promise.all([group('a'), group('b')]);
    const [ofA, ofB] = [a.job('echo', 'from a'), b.job('echo', 'from b')];
    for (const [one, id, says] of [[a, ofA, 'from a'], [b, ofB, 'from b']] as const) {
      expect(one.jobs('wait', id, '--max-s', '20').code).toBe(0);
      expect(one.jobs('result', id).out).toContain(says);
    }
    expect(a.shown()).toMatchObject({ queens: [{ key: a.queen }], workers: [{ key: a.worker }], jobs: { settled: { done: 1 } }, room: { max_bytes: 5 * 1024 ** 3 } });
    expect(b.shown()).toMatchObject({ queens: [{ key: b.queen }], workers: [{ key: b.worker }], jobs: { settled: { done: 1 } } });
    expect(b.jobs('status', ofA).code).not.toBe(0);
    // What the image hands to a machine that joins is the whole program, the recipe of a worker's image included.
    // By the sums that its line and its script name them by.
    const script = await (await pastTheWarning(`${a.url}/install/${/\/install\/([0-9a-f]{64})/.exec(String(a.shown().install))![1]!}`, {})).text();
    const handed = Buffer.from(await (await pastTheWarning(`${a.url}/install/${/^PACKAGE='([0-9a-f]{64})'$/m.exec(script)![1]!}`, {})).arrayBuffer());
    const names = execFileSync('tar', ['-tzf', '-'], { input: handed, encoding: 'utf8' }).split('\n');
    expect(names).toEqual(expect.arrayContaining(['src/cli/nectary.ts', 'src/cli/install.sh', 'images/general/Dockerfile', 'node_modules/zod/package.json']));

    // One stopped leaves the other working.
    docker('stop', a.name);
    expect(docker('inspect', '--format', '{{.State.ExitCode}}', a.name).trim()).toBe('0');
    const alone = b.job('echo', 'alone');
    expect(b.jobs('wait', alone, '--max-s', '20').code).toBe(0);

    // Another container over the same volume, told nothing: the flags, the keys and the jobs are those of before.
    docker('rm', a.name);
    run(a.name, a.port);
    await expect.poll(() => docker('logs', a.name), { timeout: 20_000 }).toContain(`its page is on ${a.url}`);
    const back = await pastTheWarning(`${a.url}/enter`, { method: 'POST', body: JSON.stringify({ password: 'the password of a' }) });
    expect(back.status).toBe(200);
    expect(a.shown()).toMatchObject({ url: expect.stringMatching(new RegExp(`^${a.url}#`)), queens: [{ key: a.queen }], workers: [{ key: a.worker }] });
    expect(a.jobs('result', ofA).out).toContain('from a');
    const after = a.job('echo', 'again');
    expect(a.jobs('wait', after, '--max-s', '40').code).toBe(0);
    expect(json(join(a.queenHome, 'queen-key', 'bridge.json')).workers).toEqual([a.worker]);
  });

  it('with `try`, all of it in one container: a job done, on the pages that are published, and nothing left after', async () => {
    const name = `${NAME}-try`;
    const ports = [await freePort(), await freePort(), await freePort()] as const;
    docker('run', '--detach', '--rm', '--name', name, ...[7077, 7078, 7079].flatMap((port, at) => ['--publish', `127.0.0.1:${ports[at]}:${port}`]), '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', NAME, 'try');
    await expect.poll(() => docker('logs', name), { timeout: 40_000 }).toContain('Ctrl-C ends it');
    const said = docker('logs', name);
    const at = (port: number, published: number): string => new RegExp(`http://127\\.0\\.0\\.1:${port}/#\\S+`).exec(said)![0].replace(String(port), String(published));
    const jobs = await openPage(pageHtml('queen-page.html'), at(7077, ports[0]));
    expect(jobs.at('detail').textContent).toContain('Hello from Linux');
    expect((await openPage(pageHtml('worker-page.html'), at(7078, ports[1]))).at('works').textContent).toContain('you');
    expect((await openPage(pageHtml('node-page.html'), at(7079, ports[2]))).at('workers').textContent).toContain('helper');
    const another = docker('exec', name, 'nectary', 'jobs', 'start', '--', 'echo', 'another').trim();
    expect(docker('exec', name, 'nectary', 'jobs', 'wait', another, '--max-s', '20')).toBeDefined();
    docker('stop', '--time', '5', name);
    // Docker takes it away a moment after it has stopped.
    await expect.poll(() => spawnSync('docker', ['container', 'inspect', name], { stdio: 'ignore' }).status, { timeout: 10_000 }).not.toBe(0);
  });

  it('with `try`, takes nothing of a node that is there', () => {
    const name = `${NAME}-b`;
    const ran = spawnSync('docker', ['run', '--rm', '--volume', `${name}:/data`, NAME, 'try'], { encoding: 'utf8', timeout: 30_000 });
    expect(ran).toMatchObject({ status: 2, stderr: expect.stringContaining('for a container with no volume') });
  });
});
