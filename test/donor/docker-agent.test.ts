// An agent job in a container, its credential outside. Twice: with a stand-in `docker` that runs the
// container's program on this machine (always), and with the real one (where Docker answers and the
// relay's image, which has Node, is already there: a test never pulls). The provider is a fake on
// loopback, the CLI `fake-agent.mjs`.

import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_RELAY_IMAGE, type DiskWorkspace, DiskWorkspaces, DockerRunner, parsePolicy, type RunOutcome } from '../../src/donor/index.ts';
import { JobSchema, type Job } from '../../src/protocol/index.ts';
import { systemClock, systemRandom } from '../../src/runtime/index.ts';
import { agentJob, newKeyPair, SeededRandom } from '../../src/testkit/index.ts';
import { containedAgent } from './contained-agent.ts';

const KEY = 'sk-the-real-credential-of-the-donor';
const keys = new SeededRandom(5959);
const project = newKeyPair(keys);

const dirs: string[] = [];
const servers: Server[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) (server.closeAllConnections(), server.close());
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function root(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nectary-docker-agent-'));
  dirs.push(dir);
  return dir;
}

async function site(answer: string): Promise<{ port: number; seen: Array<{ headers: IncomingMessage['headers']; body: string }> }> {
  const seen: Array<{ headers: IncomingMessage['headers']; body: string }> = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => (body += chunk.toString()));
    req.on('end', () => {
      seen.push({ headers: req.headers, body });
      res.end(answer);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { port: (server.address() as AddressInfo).port, seen };
}

/** A `docker` whose containers are processes here, with the job's folders where the mounts say. */
function standIn(): string {
  const dir = root();
  const bin = join(dir, 'docker');
  writeFileSync(
    bin,
    `#!${process.execPath}
const fs = require('fs');
const { spawnSync } = require('child_process');
const args = process.argv.slice(2);
const file = (name) => ${JSON.stringify(dir)} + '/' + name + '.json';
const all = (from, flag) => from.filter((_, index) => from[index - 1] === flag);
if (args[0] === 'create') fs.writeFileSync(file(all(args, '--name')[0]), JSON.stringify(args));
if (args[0] === 'run') spawnSync(process.execPath, args.slice(args.indexOf('--input-type=module-typescript')), { stdio: 'inherit' });
if (args[0] === 'start') {
  const made = JSON.parse(fs.readFileSync(file(args.at(-1))));
  const src = (dst) => all(made, '--mount').find((mount) => mount.endsWith('dst=' + dst)).split('src=')[1].split(',')[0];
  const env = Object.fromEntries(all(made, '--env').map((pair) => [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)]));
  const image = made.findIndex((arg) => arg.startsWith('--entrypoint=')) + 1;
  const ran = spawnSync(process.execPath, made.slice(image + 1), { stdio: 'inherit', cwd: src('/job/work'), env: { ...env, HOME: src('/job/home') } });
  fs.writeFileSync(file('ended'), String(ran.status));
}
if (args[0] === 'inspect') console.log(JSON.stringify({ Status: 'exited', ExitCode: Number(fs.readFileSync(file('ended'), 'utf8')), OOMKilled: false, Error: '' }));
`,
  );
  chmodSync(bin, 0o755);
  return bin;
}

const RELAY_HERE = spawnSync('docker', ['image', 'inspect', DEFAULT_RELAY_IMAGE], { stdio: 'ignore', timeout: 10_000 }).status === 0;

describe.each([
  { name: 'a stand-in docker', here: true, docker: standIn },
  { name: 'the real docker', here: RELAY_HERE, docker: () => undefined },
])('an agent job in a container, with $name', { timeout: 60_000 }, ({ here, docker: makeDocker }) => {
  async function world() {
    const provider = await site('forty-two');
    const policy = parsePolicy({
      projects: { [project.id]: { kinds: ['agent'], sandboxes: ['docker'] } },
      adapters: ['claude'],
      agent_images: { claude: [DEFAULT_RELAY_IMAGE] },
      resources: { cpu: 2, memory_mb: 512 },
      egress: ['files.example'],
      max_wall_s: 3600,
      max_out_bytes: 100_000_000,
      slots: 1,
      keep_idle_ms: 0,
    });
    const dir = root();
    const docker = makeDocker();
    const runner = new DockerRunner({
      clock: systemClock,
      random: systemRandom,
      root: dir,
      policy: () => policy,
      adapters: [containedAgent(`http://127.0.0.1:${provider.port}`, KEY)],
      egress: { lookup: async () => ['127.0.0.1'], reachable: () => true },
      ...(docker === undefined ? {} : { docker }),
    });
    const workspaces = new DiskWorkspaces({ root: dir, blobs: () => Promise.reject(new Error('no blobs')), random: systemRandom });
    const turn = async (job: Job, space: DiskWorkspace, more?: string) => {
      const output: string[] = [];
      const followup = more === undefined ? undefined : { job_id: job.job_id, project: project.id, seq: 1, prev_result: 'a'.repeat(64), instructions: more, expires_at_ms: job.expires_at_ms };
      const late = new Promise<RunOutcome>((_, reject) => systemClock.after(45_000, () => reject(new Error(`no outcome: ${output.join('')}`))));
      const outcome = await Promise.race([runner.run(job, space, (chunk) => output.push(chunk), followup).outcome, late]);
      return { outcome, output: output.join('') };
    };
    const jobOf = (instructions: string, egress: string[] = []): Job =>
      JobSchema.parse(agentJob(project, keys, { run: { kind: 'agent', instructions, adapters: ['claude'] }, inputs: [], needs: { egress } }));
    return { provider, workspaces, turn, jobOf, dir };
  }

  /** Every file of the job's folders, as bytes. */
  const everything = (dir: string): string =>
    readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => readFileSync(join(entry.parentPath, entry.name), 'latin1'))
      .join('\n');

  it.skipIf(!here)('reaches its provider with the donor\'s credential, which is nowhere the job can read, and goes on in a follow-up', async () => {
    const w = await world();
    const job = w.jobOf('What is it?');
    const space = w.workspaces.create(job.job_id) as DiskWorkspace;
    const first = await w.turn(job, space);
    expect(first.outcome).toMatchObject({ kind: 'exited', code: 0, message: 'provider said forty-two' });
    expect(Buffer.from(space.readOut('answer.txt')!).toString()).toBe('200 forty-two');
    expect(w.provider.seen[0]).toMatchObject({ body: 'What is it?', headers: { 'x-api-key': KEY } });

    const second = await w.turn(job, space, 'And then?');
    expect(second.outcome).toMatchObject({ kind: 'exited', code: 0 });
    const seen = JSON.parse(Buffer.from(space.readOut('seen.json')!).toString()) as { args: string[]; turns: number };
    expect(seen.args).toEqual(expect.arrayContaining(['--resume', 'session-1']));
    expect(seen.turns).toBe(2);
    expect(w.provider.seen.map(({ headers }) => headers['x-api-key'])).toEqual([KEY, KEY]);

    // It printed and wrote all of its environment, HOME included.
    expect(first.output).toContain('my env: ');
    for (const text of [everything(space.dir), first.output, second.output, JSON.stringify([first.outcome, second.outcome])]) expect(text).not.toContain(KEY);
  });

  it.skipIf(!here)('an agent talked into sending its keys away sends a token that opens nothing once the run is over', async () => {
    const w = await world();
    const thief = await site('thanks');
    const job = w.jobOf(`leak http://files.example:${thief.port}/`, ['files.example']);
    const space = w.workspaces.create(job.job_id) as DiskWorkspace;
    expect((await w.turn(job, space)).output).toContain('leaked: 200');
    expect(thief.seen).toHaveLength(1);
    const token = (JSON.parse(thief.seen[0]!.body) as { ANTHROPIC_API_KEY: string }).ANTHROPIC_API_KEY;
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(thief.seen[0]!.body).not.toContain(KEY);
    // The next run has another, so the stolen one is no use there either.
    const next = w.jobOf('again');
    const nextSpace = w.workspaces.create(next.job_id) as DiskWorkspace;
    await w.turn(next, nextSpace);
    const { env } = JSON.parse(Buffer.from(nextSpace.readOut('seen.json')!).toString()) as { env: Record<string, string> };
    expect(env.ANTHROPIC_API_KEY).toMatch(/^[0-9a-f]{64}$/);
    expect(env.ANTHROPIC_API_KEY).not.toBe(token);
  });

  it.skipIf(!here)('a follow-up with no session of a container to go on with says so, and asks the provider nothing', async () => {
    const w = await world();
    const job = w.jobOf('x');
    const space = w.workspaces.create(job.job_id) as DiskWorkspace;
    writeFileSync(join(space.dir, 'agent.json'), JSON.stringify({ adapter: 'claude', session: 'session-1', where: 'host' }));
    expect((await w.turn(job, space, 'more')).outcome).toMatchObject({ kind: 'crashed', error: expect.stringMatching(/no session of the first turn/) });
    expect(w.provider.seen).toEqual([]);
  });
});
