// An agent job in a container, its credential outside. Twice: with a stand-in `docker` that runs the
// container's program on this machine (always), and with the real one (where Docker answers and the
// relay's image, which has Node, is already there: a test never pulls). The provider is a fake on
// loopback, the CLI `fake-agent.mjs`.

import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { type AgentAdapter, DEFAULT_RELAY_IMAGE, type DiskWorkspace, DiskWorkspaces, DockerRunner, fullImageName, parsePolicy, type RunOutcome } from '../../src/worker/index.ts';
import { JobSchema, sha256Hex, utf8, type Job } from '../../src/protocol/index.ts';
import { systemClock, systemRandom } from '../../src/runtime/index.ts';
import { agentJob, newKeyPair, SeededRandom } from '../../src/testkit/index.ts';
import { codexWithLogin, containedAgent, LOGIN, loggedInAgent } from './contained-agent.ts';

const KEY = 'sk-the-real-credential-of-the-worker';
const keys = new SeededRandom(5959);
const queen = newKeyPair(keys);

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
// As docker does: a variable given by name alone has the value it has here.
if (args[0] === 'create') {
  fs.appendFileSync(file('argv'), args.join(' '));
  fs.writeFileSync(file(all(args, '--name')[0]), JSON.stringify(args.map((arg, index) => (args[index - 1] === '--env' && !arg.includes('=') ? arg + '=' + process.env[arg] : arg))));
}
// What a setup makes is there once it is kept. The setup itself is not run: it would be on this machine.
if (args[0] === 'image' && args[1] === 'inspect' && args.at(-1).startsWith('nectary-setup:')) {
  if (!fs.existsSync(file(args.at(-1)))) process.exit(1);
  console.log('1000');
}
if (args[0] === 'commit') fs.writeFileSync(file(args.at(-1)), '');
if (args[0] === 'start' && args.at(-1).endsWith('-setup')) {
  fs.writeFileSync(file('ended'), '0');
  process.exit(0);
}
if (args[0] === 'run') spawnSync(process.execPath, args.slice(args.indexOf('--input-type=module-typescript')), { stdio: 'inherit' });
if (args[0] === 'start') {
  const made = JSON.parse(fs.readFileSync(file(args.at(-1))));
  const src = (dst) => all(made, '--mount').find((mount) => mount.endsWith('dst=' + dst)).split('src=')[1].split(',')[0];
  const env = Object.fromEntries(all(made, '--env').map((pair) => [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)]));
  const image = made.findIndex((arg) => arg.startsWith('--entrypoint=')) + 1;
  const ran = spawnSync(process.execPath, made.slice(image + 1), { stdio: 'inherit', cwd: src('/job/work'), env: { ...env, HOME: src('/job/home'), ...(env.CODEX_HOME === '/job/login' ? { CODEX_HOME: src('/job/login') } : {}) } });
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
  async function world(agent?: AgentAdapter, blobs = (): Promise<Uint8Array> => Promise.reject(new Error('no blobs')), lent: Record<string, unknown> = {}) {
    const provider = await site('forty-two');
    const policy = parsePolicy({
      queens: { [queen.id]: { kinds: ['agent'], sandboxes: ['docker'], ...lent } },
      adapters: ['claude', 'codex'],
      agent_images: { claude: [DEFAULT_RELAY_IMAGE], codex: [DEFAULT_RELAY_IMAGE] },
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
      adapters: [agent ?? containedAgent(`http://127.0.0.1:${provider.port}`, KEY)],
      egress: { lookup: async () => ['127.0.0.1'], reachable: () => true },
      ...(docker === undefined ? {} : { docker }),
    });
    const workspaces = new DiskWorkspaces({ root: dir, blobs, random: systemRandom });
    const start = (job: Job, space: DiskWorkspace, print: (chunk: string) => void) => runner.run(job, space, print);
    const turn = async (job: Job, space: DiskWorkspace, more?: string) => {
      const output: string[] = [];
      const followup = more === undefined ? undefined : { job_id: job.job_id, queen: queen.id, seq: 1, prev_result: 'a'.repeat(64), instructions: more, expires_at_ms: job.expires_at_ms };
      const late = new Promise<RunOutcome>((_, reject) => systemClock.after(45_000, () => reject(new Error(`no outcome: ${output.join('')}`))));
      const outcome = await Promise.race([runner.run(job, space, (chunk) => output.push(chunk), followup).outcome, late]);
      return { outcome, output: output.join('') };
    };
    const jobOf = (instructions: string, egress: string[] = []): Job =>
      JobSchema.parse(agentJob(queen, keys, { run: { kind: 'agent', instructions, adapters: [agent?.name ?? 'claude'] }, inputs: [], needs: { egress } }));
    return { provider, workspaces, turn, start, jobOf, dir, docker };
  }

  /** Every file of the job's folders, as bytes. */
  const everything = (dir: string): string =>
    readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => readFileSync(join(entry.parentPath, entry.name), 'latin1'))
      .join('\n');

  it.skipIf(!here)('reaches its provider with the worker\'s credential, which is nowhere the job can read, and goes on in a follow-up', async () => {
    const w = await world();
    const job = w.jobOf('What is it?');
    const space = w.workspaces.create(job.job_id) as DiskWorkspace;
    const first = await w.turn(job, space);
    expect(first.outcome).toMatchObject({ kind: 'exited', code: 0, message: 'provider said forty-two' });
    expect(Buffer.from(space.readOut('answer.txt')!).toString()).toBe('200 forty-two');
    // With what it may use of the machine, which it could not see for itself; its next turn goes on in the same session.
    expect(w.provider.seen[0]).toMatchObject({ body: expect.stringMatching(/^You have 2 CPUs and 512 MB of memory here\. .*\n\nWhat is it\?$/), headers: { 'x-api-key': KEY } });

    const second = await w.turn(job, space, 'And then?');
    expect(second.outcome).toMatchObject({ kind: 'exited', code: 0 });
    const seen = JSON.parse(Buffer.from(space.readOut('seen.json')!).toString()) as { args: string[]; env: Record<string, string> };
    expect(seen.env).toMatchObject({ OMP_NUM_THREADS: '2', PYTHON_CPU_COUNT: '2' });
    expect(seen.args).toEqual(expect.arrayContaining(['--resume', 'session-1']));
    expect(w.provider.seen[1]!.body).toBe('And then?');
    expect(w.provider.seen.map(({ headers }) => headers['x-api-key'])).toEqual([KEY, KEY]);

    // It printed and wrote all of its environment, HOME included.
    expect(first.output).toContain('my env: ');
    for (const text of [everything(space.dir), first.output, second.output, JSON.stringify([first.outcome, second.outcome])]) expect(text).not.toContain(KEY);
  });

  it.skipIf(!here)('gets what the job brings to work by, in place before it starts, with its first turn only', async () => {
    const rules = utf8('Use Vuetify.\n');
    const w = await world(undefined, async () => rules);
    const job = JobSchema.parse({ ...w.jobOf('What is it?'), run: { kind: 'agent', instructions: 'What is it?', adapters: ['claude'], context: ['context/AGENTS.md'] }, inputs: [{ kind: 'blob', sha256: sha256Hex(rules), size: rules.length, path: 'context/AGENTS.md' }] });
    const space = w.workspaces.create(job.job_id) as DiskWorkspace;
    expect((await w.turn(job, space)).outcome).toMatchObject({ kind: 'exited', code: 0 });
    expect((await w.turn(job, space, 'And then?')).outcome).toMatchObject({ kind: 'exited', code: 0 });
    expect(w.provider.seen[0]!.body).toMatch(/^You have 2 CPUs[^]*--- context\/AGENTS\.md ---\nUse Vuetify\.\n[^]*The work:\n\nWhat is it\?$/);
    expect(w.provider.seen[1]!.body).toBe('And then?');
  });

  it.skipIf(!here)('with a setup, runs in what it made of the image of its CLI, in a follow-up too; the setup is given none of its keys', async () => {
    const w = await world(undefined, undefined, { setups: 'any' });
    const setup = 'env > /opt/tool; echo installed >> /opt/tool';
    const plain = w.jobOf('look /opt/tool');
    const job = JobSchema.parse({ ...plain, needs: { ...plain.needs, setup } });
    const made = `nectary-setup:${sha256Hex(utf8(`${fullImageName(DEFAULT_RELAY_IMAGE)}\n${setup}`)).slice(0, 40)}`;
    const space = w.workspaces.create(job.job_id) as DiskWorkspace;
    try {
      const first = await w.turn(job, space);
      expect(first.outcome).toMatchObject({ kind: 'exited', code: 0, message: 'provider said forty-two' });
      expect(first.output).toContain('nectary: running the setup, once');
      const second = await w.turn(job, space, 'And now? look /opt/tool');
      expect(second.outcome).toMatchObject({ kind: 'exited', code: 0 });
      expect(second.output).not.toContain('running the setup');
      if (w.docker === undefined) {
        const tool = Buffer.from(space.readOut('look.txt')!).toString();
        expect(tool).toMatch(/installed\n$/);
        expect(tool).not.toMatch(/ANTHROPIC|HOME=\/job/);
      } else {
        const argv = readFileSync(join(w.docker, '..', 'argv.json'), 'utf8');
        expect(argv.split(`--entrypoint=node ${made} `)).toHaveLength(3);
        expect(argv.split('--entrypoint=/bin/sh').length).toBe(2);
      }
    } finally {
      if (w.docker === undefined) spawnSync('docker', ['image', 'rm', '--force', made], { stdio: 'ignore', timeout: 30_000 });
    }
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

  describe('with a login no proxy can add', () => {
    const TOKEN = 'sk-ant-oat01-the-subscription-of-the-worker-0123456789-abcdef';
    const forms = [TOKEN, Buffer.from(TOKEN).toString('base64'), Buffer.from(TOKEN).toString('hex'), TOKEN.slice(0, 30)];
    const go = async (instructions: string) => {
      const w = await world(loggedInAgent(TOKEN));
      const job = w.jobOf(instructions);
      const space = w.workspaces.create(job.job_id) as DiskWorkspace;
      return { w, job, space, ...(await w.turn(job, space)) };
    };

    it.skipIf(!here)('the CLI has it, and a way out, and docker\'s arguments do not show it', async () => {
      const r = await go('work');
      expect(r.outcome).toMatchObject({ kind: 'exited', code: 0, message: 'proxy yes' });
      expect(r.outcome.withheld).toBeUndefined();
      expect(Buffer.from(r.space.readOut('answer.txt')!).toString()).toBe(`login of ${TOKEN.length} characters`);
      if (r.w.docker !== undefined) {
        const argv = readFileSync(join(r.w.docker, '..', 'argv.json'), 'utf8');
        expect(argv).toContain(`--env ${LOGIN} `);
        expect(argv).not.toContain(TOKEN);
      }
    });

    it.skipIf(!here).each(['plain', 'base64', 'hex', 'half'])('written in out/ (%s), across two reads of the file, it is not sent', async (form) => {
      const { outcome } = await go(`write ${form}`);
      expect(outcome).toMatchObject({ kind: 'crashed', reason: 'secret_in_output', withheld: true, error: expect.stringMatching(/out\/answer\.txt/) });
      for (const text of forms) expect(JSON.stringify(outcome)).not.toContain(text);
    });

    it.skipIf(!here)('said in the final message, it is not sent; printed on the way, it is masked and the work goes on', async () => {
      const said = await go('say plain');
      expect(said.outcome).toMatchObject({ kind: 'crashed', reason: 'secret_in_output', withheld: true });
      expect(JSON.stringify(said.outcome) + said.output).not.toContain(TOKEN);
      const printed = await go('print base64');
      expect(printed.outcome).toMatchObject({ kind: 'exited', code: 0 });
      expect(printed.output).toContain('my login: [secret of the worker]');
      for (const text of forms) expect(printed.output).not.toContain(text);
    });

    // The stand-in has no containers to stop.
    it.skipIf(!here || makeDocker === standIn)('a run stopped with it in out/ sends nothing either', async () => {
      const w = await world(loggedInAgent(TOKEN));
      const job = w.jobOf('write plain, print plain, hang plain');
      const space = w.workspaces.create(job.job_id) as DiskWorkspace;
      let output = '';
      const handle = w.start(job, space, (chunk) => (output += chunk));
      for (let waited = 0; !output.includes('my login') && waited < 30_000; waited += 50) await new Promise<void>((resolve) => systemClock.after(50, resolve));
      handle.stop();
      expect(await handle.outcome).toMatchObject({ kind: 'crashed', reason: 'secret_in_output', withheld: true });
    });
  });

  describe('with a login that its CLI renews in a file', () => {
    const text = (which: string) => JSON.stringify({ tokens: { id_token: `h.p.id-${which}-0123456789`, access_token: `h.p.access-${which}-0123456789`, refresh_token: `rt-refresh-${which}-0123456789-0123456789-0123456789`, account_id: 'account-1' } });
    const go = async (instructions: string) => {
      const own = root();
      writeFileSync(join(own, 'auth.json'), text('old'), { mode: 0o600 });
      const w = await world(codexWithLogin(own), undefined, { agent_tools: ['Bash'] });
      const job = w.jobOf(instructions);
      const space = w.workspaces.create(job.job_id) as DiskWorkspace;
      return { w, job, space, login: () => readFileSync(join(own, 'auth.json'), 'utf8'), ...(await w.turn(job, space)) };
    };
    const seen = (space: DiskWorkspace) => JSON.parse(Buffer.from(space.readOut('seen.json')!).toString()) as { refresh: number; home: string[]; proxy: boolean; args: string[] };

    it.skipIf(!here)('the CLI has it, outside its HOME, and a way out; renewed, it is there for the follow-up and for the worker, and not in what stays of the job', async () => {
      const r = await go('[renew]');
      expect(r.outcome).toMatchObject({ kind: 'exited', code: 0, message: 'done' });
      expect(seen(r.space)).toMatchObject({ refresh: JSON.parse(text('old')).tokens.refresh_token.length, home: [], proxy: true });
      expect(r.login()).toBe(text('new'));
      expect(existsSync(join(r.space.dir, 'login', 'auth.json'))).toBe(false);
      expect(everything(r.space.dir)).not.toMatch(/refresh-(old|new)/);
      if (r.w.docker !== undefined) expect(readFileSync(join(r.w.docker, '..', 'argv.json'), 'utf8')).not.toMatch(/refresh-(old|new)/);
      const more = await r.w.turn(r.job, r.space, 'and now?');
      expect(more.outcome).toMatchObject({ kind: 'exited', code: 0 });
      expect(seen(r.space).args).toContain('resume');
      expect(r.login()).toBe(text('new'));
    });

    it.skipIf(!here)('what a job leaves in its place is not taken for it', async () => {
      expect((await go('[other]')).login()).toBe(text('old'));
      expect((await go('[link /etc/hosts]')).login()).toBe(text('old'));
    });

    it.skipIf(!here).each(['[tell]', '[renew] [tell]'])('in out/, as it was or renewed, it is not sent (%s)', async (instructions) => {
      const { outcome, output } = await go(instructions);
      expect(outcome).toMatchObject({ kind: 'crashed', reason: 'secret_in_output', withheld: true, error: expect.stringMatching(/out\/answer\.txt/) });
      expect(JSON.stringify(outcome) + output).not.toMatch(/refresh-(old|new)/);
    });
  });
});
