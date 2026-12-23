// The node's image, with the real docker: the commands of docs/node-image.md. Built here from the repository, and
// taken away with its containers and volumes at the end.

import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, readFileSync, realpathSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { cleanUp, codeIn, folder, json, keyIn, nectary, up } from './homes.ts';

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
  docker('run', '--detach', '--name', name, '--volume', `${name}:/data`, '--publish', `127.0.0.1:${port}:7070`, ...shut, NAME, ...flags);
}

/** A node in a container, with a project and a donor of its own on this machine, set up as the docs say. */
async function group(letter: string) {
  const name = `${NAME}-${letter}`;
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  run(name, port, '--public-url', url, '--max-gb', '5');
  await expect.poll(() => docker('logs', name), { timeout: 20_000 }).toContain('its page is on');
  const node = (...args: string[]) => docker('exec', name, 'nectary', 'node', ...args);
  const [queen, worker] = [folder(), folder()];
  const project = keyIn(nectary(queen, ['init', '--node', url]).out);
  node('let-in', project, '--project');
  const joined = nectary(worker, ['join', codeIn(node('invite', project)), '--host', '--no-start']);
  expect(joined.out, joined.err).toContain('the node lets it in');
  const donor = keyIn(joined.out);
  expect(nectary(queen, ['accept', donor]).code).toBe(0);
  await up(worker, ['donor', '--claim-every-ms', '100', '--plain'], /connected to the node/);
  const jobs = (...args: string[]) => nectary(queen, ['jobs', ...args]);
  const job = (...words: string[]): string => {
    const started = jobs('start', '--', ...words);
    expect(started.code, started.err).toBe(0);
    return started.out.trim();
  };
  return { name, port, url, node, queen, project, donor, jobs, job, shown: () => JSON.parse(node('show', '--json')) as Record<string, any> };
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
    for (const letter of ['a', 'b']) {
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
    expect(a.shown()).toMatchObject({ projects: [{ key: a.project }], donors: [{ key: a.donor }], jobs: { settled: { done: 1 } }, room: { max_bytes: 5 * 1024 ** 3 } });
    expect(b.shown()).toMatchObject({ projects: [{ key: b.project }], donors: [{ key: b.donor }], jobs: { settled: { done: 1 } } });
    expect(b.jobs('status', ofA).code).not.toBe(0);

    // One stopped leaves the other working.
    docker('stop', a.name);
    expect(docker('inspect', '--format', '{{.State.ExitCode}}', a.name).trim()).toBe('0');
    const alone = b.job('echo', 'alone');
    expect(b.jobs('wait', alone, '--max-s', '20').code).toBe(0);

    // Another container over the same volume, told nothing: the flags, the keys and the jobs are those of before.
    docker('rm', a.name);
    run(a.name, a.port);
    await expect.poll(() => docker('logs', a.name), { timeout: 20_000 }).toContain('its page is on');
    expect(a.shown()).toMatchObject({ url: a.url, projects: [{ key: a.project }], donors: [{ key: a.donor }] });
    expect(a.jobs('result', ofA).out).toContain('from a');
    const after = a.job('echo', 'again');
    expect(a.jobs('wait', after, '--max-s', '40').code).toBe(0);
    expect(json(join(a.queen, 'project', 'bridge.json')).donors).toEqual([a.donor]);
  });
});
