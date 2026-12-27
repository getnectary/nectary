// The three start commands as real processes on 127.0.0.1, on the real clock. Kept short: every
// wait here is bounded and measured in milliseconds of work.

import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { afterEach, describe, expect, it } from 'vitest';
import { OPTIONS as BRIDGE_OPTIONS } from '../../src/cli/bridge.ts';
import { OPTIONS as DONOR_OPTIONS } from '../../src/cli/donor.ts';
import { OPTIONS as NODE_OPTIONS } from '../../src/cli/node.ts';
import { DEFAULT_RELAY_IMAGE, HttpSession, NoReply } from '../../src/donor/index.ts';
import { keyPairFromSeed, toHex } from '../../src/protocol/index.ts';
import { standInDocker } from './stand-in-docker.ts';

const ROOT = join(import.meta.dirname, '..', '..');
const CLI = (name: string) => join(ROOT, 'src', 'cli', `${name}.ts`);
/** A test never pulls. */
const RELAY_HERE = spawnSync('docker', ['image', 'inspect', DEFAULT_RELAY_IMAGE], { stdio: 'ignore', timeout: 10_000 }).status === 0;
const FAKE_RUNNER = join(ROOT, 'test', 'cli', 'fake-runner.ts');

interface Proc {
  child: ChildProcess;
  lines: string[];
  errors: string[];
  /** Resolves with the first stdout line that matches, rejects after `ms`. */
  line(pattern: RegExp, ms?: number): Promise<string>;
  exit(): Promise<number | null>;
}

const running: Proc[] = [];
const dirs: string[] = [];

afterEach(() => {
  for (const proc of running.splice(0)) proc.child.kill('SIGKILL');
  // A killed process may write one more file before it is gone: the folder is then not empty for a moment.
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

function start(command: string, args: string[], env: Record<string, string> = {}): Proc {
  const child = spawn(process.execPath, [CLI(command), ...args], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...env } });
  const lines: string[] = [];
  const errors: string[] = [];
  const waiters: Array<{ pattern: RegExp; resolve: (line: string) => void }> = [];
  createInterface({ input: child.stdout! }).on('line', (line) => {
    lines.push(line);
    for (const waiter of [...waiters]) {
      if (waiter.pattern.test(line)) {
        waiters.splice(waiters.indexOf(waiter), 1);
        waiter.resolve(line);
      }
    }
  });
  createInterface({ input: child.stderr! }).on('line', (line) => errors.push(line));
  const exited = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)));
  const proc: Proc = {
    child,
    lines,
    errors,
    line: (pattern, ms = 10_000) => {
      const seen = lines.find((line) => pattern.test(line));
      if (seen !== undefined) return Promise.resolve(seen);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`no line ${pattern} in ${ms} ms; stderr: ${errors.join(' | ')}`)), ms);
        waiters.push({ pattern, resolve: (line) => (clearTimeout(timer), resolve(line)) });
      });
    },
    exit: () => exited,
  };
  running.push(proc);
  return proc;
}

function workDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nectary-cli-'));
  dirs.push(dir);
  return dir;
}

/** A key file with a known seed, so the test knows the key id before the process starts. */
function keyFile(dir: string, name: string, fill: number): { path: string; id: string } {
  const seed = new Uint8Array(32).fill(fill);
  const path = join(dir, name);
  writeFileSync(path, toHex(seed) + '\n', { mode: 0o600 });
  return { path, id: keyPairFromSeed(seed).id };
}

function policyFile(dir: string, project: string, sandbox: 'docker' | 'host' = 'docker'): string {
  const path = join(dir, 'policy.json');
  writeFileSync(
    path,
    JSON.stringify({
      projects: { [project]: { kinds: ['command'], sandboxes: [sandbox] } },
      resources: { cpu: 4, memory_mb: 4096 },
      max_wall_s: 3600,
      max_out_bytes: 100_000_000,
      slots: 1,
      keep_idle_ms: 60_000,
      // A test keeps nobody's machine awake, and where the system would refuse, the donor would say so among its lines.
      stay_awake: false,
    }),
  );
  return path;
}

/** An MCP client of a bridge process: `rpc` for any method, `tool` for a tool's structured answer. */
function bridgeClient(proc: Proc) {
  let next = 1;
  const rpc = async (method: string, params: Record<string, unknown> = {}) => {
    const id = next++;
    proc.child.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    const line = await proc.line(new RegExp(`^\\{"jsonrpc":"2.0","id":${id},`), 30_000);
    return JSON.parse(line) as { result?: Record<string, unknown> };
  };
  const tool = async (name: string, args: Record<string, unknown> = {}) => {
    const reply = await rpc('tools/call', { name, arguments: args });
    return reply.result as { isError: boolean; structuredContent: Record<string, unknown> & { error?: { code: string } } };
  };
  return { rpc, tool };
}

async function startNode(dir: string, project: string, donor: string, listen = '127.0.0.1:0'): Promise<{ proc: Proc; url: string }> {
  const proc = start('node', ['--listen', listen, '--project', project, '--donor', donor, '--store', join(dir, 'node.db')]);
  const line = await proc.line(/listening on /);
  return { proc, url: line.slice(line.indexOf('http')) };
}

describe('the start commands', () => {
  it.each([
    ['bridge', ['--helpme'], "Unknown option '--helpme'"],
    ['node', ['--helpme'], "Unknown option '--helpme'"],
    ['donor', ['--helpme'], "Unknown option '--helpme'"],
    ['node', ['stray'], "Unexpected argument 'stray'"],
    // A message of several lines, as parseArgs words it.
    ['donor', ['--key', '--plain'], "Option '--key' argument is ambiguous"],
  ])('%s %j: a wrong flag is said in one line, with no stack trace', (command, args, says) => {
    const ran = spawnSync(process.execPath, [join(ROOT, 'src', 'cli', `${command}.ts`), ...args], { encoding: 'utf8', timeout: 20_000 });
    expect(ran.status).toBe(2);
    expect(ran.stdout).toBe('');
    // Node itself may warn on stderr before it.
    const lines = ran.stderr.trim().split('\n').filter((line) => !/ExperimentalWarning|--trace-warnings/.test(line));
    expect(lines).toEqual([expect.stringContaining(says)]);
  });

  it.each([
    ['bridge', BRIDGE_OPTIONS],
    ['node', NODE_OPTIONS],
    ['donor', DONOR_OPTIONS],
  ])('%s --help: prints one line of usage and one for each flag it takes, and exits 0', (command, options) => {
    const ran = spawnSync(process.execPath, [CLI(command), '--help'], { encoding: 'utf8', timeout: 20_000 });
    expect(ran.status).toBe(0);
    const [first, ...rows] = ran.stdout.trimEnd().split('\n');
    expect(first).toBe(`Usage: node src/cli/${command}.ts [flags]`);
    // Every row names a flag and says something of it.
    for (const row of rows) expect(row).toMatch(/^  --[a-z-]+( <[^>]+>)? {2,}\S/);
    expect(rows.map((row) => row.trim().split(' ')[0]).sort()).toEqual([...Object.keys(options), 'help'].map((name) => `--${name === 'donor' ? 'worker' : name}`).sort());
  });

  it.each([
    ['bridge', ['--node', 'http://127.0.0.1:9', '--donor', 'x', '--help']],
    ['node', ['--listen', 'nowhere', '--bogus', '--help']],
    ['donor', ['--key', '--help']],
  ])('%s %j: --help wins over the other flags, and nothing is started', (command, args) => {
    const dir = workDir();
    const ran = spawnSync(process.execPath, [CLI(command), ...args], { cwd: dir, encoding: 'utf8', timeout: 20_000 });
    expect(ran.status).toBe(0);
    expect(ran.stdout).toMatch(/^Usage: /);
    // No key, store or folder of state was made.
    expect(readdirSync(dir)).toEqual([]);
  });

  it('node: starts on loopback, prints its URL, and exits 0 on SIGTERM', async () => {
    const dir = workDir();
    const { proc, url } = await startNode(dir, keyFile(dir, 'p.key', 1).id, keyFile(dir, 'd.key', 2).id);
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    const reply = await fetch(`${url}/v1/workers`);
    expect(reply.status).toBe(401);
    proc.child.kill('SIGTERM');
    expect(await proc.exit()).toBe(0);
  });

  it('a key file others can read is refused, and the key is not shown', async () => {
    const dir = workDir();
    const { path, id } = keyFile(dir, 'd.key', 2);
    chmodSync(path, 0o644);
    const proc = start('donor', ['--node', 'http://127.0.0.1:9', '--key', path, '--policy', policyFile(dir, id)]);
    expect(await proc.exit()).not.toBe(0);
    expect(proc.errors.join('\n')).toMatch(/others can read this key.*chmod 600/);
    expect(proc.errors.join('\n')).not.toContain(readFileSync(path, 'utf8').trim());
  });

  it('donor: a fault nobody caught is written with its stack before the process ends, not with 0', async () => {
    const dir = workDir();
    const policy = policyFile(dir, keyFile(dir, 'p.key', 1).id);
    const crashing = join(ROOT, 'test', 'cli', 'crashing-runner.ts');
    const proc = start('donor', ['--node', 'http://127.0.0.1:9', '--key', keyFile(dir, 'd.key', 2).path, '--policy', policy, '--runner', crashing]);
    expect(await proc.exit()).toBe(1);
    expect(proc.errors.join('\n')).toMatch(/stopped by a fault nobody caught[\s\S]*a fault nobody caught\n\s+at .*crashing-runner/);
  });

  it('bridge: speaks MCP, keeps its key owner-only in a git-ignored directory, and exits 0 when stdin ends', async () => {
    const dir = workDir();
    const donor = keyFile(dir, 'd.key', 2);
    const state = join(dir, '.nectary');
    // The node admits a project it cannot know yet: the bridge makes its key on first start.
    const bridgeFirst = start('bridge', ['--node', 'http://127.0.0.1:9', '--dir', state, '--donor', donor.id]);
    bridgeFirst.child.stdin!.end();
    expect(await bridgeFirst.exit()).toBe(0);
    const projectKey = join(state, 'project.key');
    expect(statSync(projectKey).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(state, '.gitignore'), 'utf8')).toBe('*\n');
    const project = keyPairFromSeed(new Uint8Array(Buffer.from(readFileSync(projectKey, 'utf8').trim(), 'hex')));

    const { url } = await startNode(dir, project.id, donor.id);
    const bridge = start('bridge', ['--node', url, '--dir', state, '--donor', donor.id]);
    const { rpc, tool } = bridgeClient(bridge);
    expect((await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {} })).result).toMatchObject({
      protocolVersion: '2025-06-18',
      serverInfo: { name: 'nectary-bridge' },
    });
    expect((await tool('workers')).structuredContent.workers).toEqual([expect.objectContaining({ donor: donor.id, online: false })]);
    const missing = await tool('status', { job_id: 'f'.repeat(32) });
    expect(missing.isError).toBe(true);
    expect(missing.structuredContent.error?.code).toBe('not_found');
    bridge.child.stdin!.end();
    expect(await bridge.exit()).toBe(0);
  });

  it('donor: on its own machine, refuses a policy that offers Docker with no image to run, and says why', async () => {
    const dir = workDir();
    const first = policyFile(dir, keyFile(dir, 'p.key', 1).id);
    writeFileSync(first, JSON.stringify({ ...JSON.parse(readFileSync(first, 'utf8')), general_image: false }));
    const donor = start('donor', ['--node', 'http://127.0.0.1:9', '--key', join(dir, 'd.key'), '--policy', first]);
    expect(await donor.exit()).toBe(2);
    expect(donor.errors.join('\n')).toMatch(/offers docker.*images is empty/);

    const policy = join(dir, 'agents.json');
    const projectId = keyFile(dir, 'p.key', 1).id;
    writeFileSync(policy, JSON.stringify({ ...JSON.parse(readFileSync(policyFile(dir, projectId, 'host'), 'utf8')), adapters: ['cursor'] }));
    const agents = start('donor', ['--node', 'http://127.0.0.1:9', '--key', join(dir, 'd.key'), '--policy', policy]);
    expect(await agents.exit()).toBe(2);
    expect(agents.errors.join('\n')).toMatch(/drives claude, kimi, codex, gemini, opencode, qwen only, not cursor/);
  });

  it('donor: with no image in its policy, starts work in a small one and builds the general one behind, with nothing else to run', { timeout: 30_000 }, async () => {
    const dir = workDir();
    standInDocker(dir);
    const policy = policyFile(dir, keyFile(dir, 'p.key', 1).id);
    const donor = start('donor', ['--node', 'http://127.0.0.1:9', '--key', join(dir, 'd.key'), '--policy', policy, '--work', join(dir, 'work')], { PATH: `${dir}:${process.env.PATH ?? ""}` });
    await donor.line(/working for/, 25_000);
    expect(donor.errors.join('\n')).toMatch(/getting a small image to begin with/);
    await expect.poll(() => (JSON.parse(readFileSync(policy, 'utf8')) as { images: string[] }).images[0], { timeout: 15_000 }).toMatch(/^nectary-general@sha256:/);
  });

  it('node: off loopback only with a certificate, which clients check', { timeout: 30_000 }, async () => {
    const dir = workDir();
    const [project, donor] = [keyFile(dir, 'p.key', 1), keyFile(dir, 'd.key', 2)];
    const admitted = ['--project', project.id, '--donor', donor.id, '--store', join(dir, 'n.db')];
    // Off loopback it never speaks plain HTTP, and an address that says so is refused.
    const plain = start('node', ['--listen', '0.0.0.0:0', '--public-url', 'http://node.example', '--own-key', join(dir, 'tls.key'), ...admitted]);
    expect(await plain.exit()).toBe(2);
    expect(plain.errors.join('\n')).toMatch(/speaks TLS, so its address is https/);
    // In a container who reaches it is said outside; the URL it is known by has to be given all the same.
    const lost = start('node', ['--listen', '0.0.0.0:0', '--in-container', ...admitted]);
    expect(await lost.exit()).toBe(2);
    expect(lost.errors.join('\n')).toMatch(/give --public-url/);
    const inside = start('node', ['--listen', '0.0.0.0:0', '--in-container', '--public-url', 'https://node.example', '--own-key', join(dir, 'tls.key'), ...admitted]);
    expect(await inside.line(/listening on/)).toMatch(/https:\/\/0\.0\.0\.0:\d+#[\w-]{43}$/);
    // Plain HTTP is for what speaks TLS in front of it: in a container or on this machine, and with the address of that.
    const behind = ['--behind-proxy', '--public-url', 'https://node.example', ...admitted];
    const proxied = start('node', ['--listen', '0.0.0.0:0', '--in-container', ...behind]);
    expect(await proxied.line(/listening on/)).toMatch(/http:\/\/0\.0\.0\.0:\d+$/);
    for (const [args, why] of [
      [['--listen', '0.0.0.0:0', ...behind], /to the network/],
      [['--listen', '127.0.0.1:0', '--behind-proxy', ...admitted], /give --public-url/],
      [['--listen', '127.0.0.1:0', '--own-certificate', ...behind], /speaks no TLS itself/],
    ] as const) {
      const refused = start('node', [...args]);
      expect(await refused.exit()).toBe(2);
      expect(refused.errors.join('\n')).toMatch(why);
    }
    const room = start('node', ['--listen', '127.0.0.1:0', '--max-gb', 'much', ...admitted]);
    expect(await room.exit()).toBe(2);
    expect(room.errors.join('\n')).toMatch(/number of gigabytes/);

    const [cert, certKey] = [join(dir, 'cert.pem'), join(dir, 'cert.key')];
    execFileSync(
      'openssl',
      ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=nectary-test', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', certKey, '-out', cert],
      { stdio: 'ignore' },
    );
    const both = start('node', ['--listen', '127.0.0.1:0', '--own-certificate', ...admitted, '--tls-cert', cert, '--tls-key', certKey]);
    expect(await both.exit()).toBe(2);
    expect(both.errors.join('\n')).toMatch(/one or the other/);
    const nameless = start('node', ['--listen', '0.0.0.0:0', ...admitted, '--tls-cert', cert, '--tls-key', certKey]);
    expect(await nameless.exit()).toBe(2);
    expect(nameless.errors.join('\n')).toMatch(/give --public-url/);
    const node = start('node', ['--listen', '127.0.0.1:0', ...admitted, '--tls-cert', cert, '--tls-key', certKey]);
    const url = (await node.line(/listening on https:/)).split(' ').at(-1)!;
    const workers = ['workers', '--json', '--node', url, '--donor', donor.id, '--dir', join(dir, 'bridge'), '--key', project.path];
    const trusts = start('jobs', workers, { NODE_EXTRA_CA_CERTS: cert });
    expect(await trusts.exit()).toBe(0);
    expect(trusts.lines.join('')).toContain(donor.id);
    // A certificate nobody vouches for is no node: the call is never made.
    const session = new HttpSession({ url, key: keyPairFromSeed(new Uint8Array(32).fill(1)), role: 'project' });
    await expect(session.call({ method: 'GET', path: '/v1/workers' })).rejects.toBeInstanceOf(NoReply);
    expect(session.opened).toBe(0);
  });

  it('donor: refuses a --claude-env file others can read, or one it cannot read, and never prints a value', async () => {
    const dir = workDir();
    const policy = policyFile(dir, keyFile(dir, 'p.key', 1).id, 'host');
    const env = join(dir, 'claude.env');
    writeFileSync(env, 'ANTHROPIC_AUTH_TOKEN=secret-value\n', { mode: 0o644 });
    const open = start('donor', ['--node', 'http://127.0.0.1:9', '--key', join(dir, 'd.key'), '--policy', policy, '--claude-env', env]);
    expect(await open.exit()).toBe(2);
    expect(open.errors.join('\n')).toMatch(/others can read it.*chmod 600/);

    writeFileSync(join(dir, 'bad.env'), 'HOME=secret-value\n', { mode: 0o600 });
    const bad = start('donor', ['--node', 'http://127.0.0.1:9', '--key', join(dir, 'd.key'), '--policy', policy, '--claude-env', join(dir, 'bad.env')]);
    expect(await bad.exit()).toBe(2);
    expect(bad.errors.join('\n')).toMatch(/line 1: HOME/);
    expect([...open.errors, ...bad.errors].join('\n')).not.toContain('secret-value');
  });

  it('a command job that names no sandbox runs for real on a host donor, with an input from the queen, and comes back',{ timeout: 30_000 }, async () => {
    const dir = workDir();
    const project = keyFile(dir, 'p.key', 1);
    const donorKey = keyFile(dir, 'd.key', 2);
    const node = await startNode(dir, project.id, donorKey.id);
    const donor = start('donor', [
      '--node', node.url,
      '--key', donorKey.path,
      '--policy', policyFile(dir, project.id, 'host'),
      '--work', join(dir, 'work'),
      '--claim-every-ms', '100',
      '--beat-every-ms', '100',
    ]);
    await donor.line(/working for/);
    writeFileSync(join(dir, 'words.txt'), 'hello donor');
    const bridge = start('bridge', ['--node', node.url, '--dir', join(dir, '.nectary'), '--key', project.path, '--donor', donorKey.id]);
    const { tool } = bridgeClient(bridge);

    const script = "const fs = require('fs'); fs.writeFileSync('out/upper.txt', fs.readFileSync('words.txt', 'utf8').toUpperCase()); console.log('upper done')";
    const started = await tool('start', {
      run: { kind: 'command', argv: [process.execPath, '-e', script] },
      files: [{ from: join(dir, 'words.txt') }],
    });
    expect(started.isError).toBe(false);
    const jobId = String(started.structuredContent.job_id);
    let view = (await tool('wait', { job_id: jobId, max_s: 5 })).structuredContent;
    for (let tries = 0; view.settled !== true && tries < 5; tries += 1) {
      view = (await tool('wait', { job_id: jobId, max_s: 5 })).structuredContent;
    }
    expect(view.state).toBe('done');
    expect((await tool('result', { job_id: jobId })).structuredContent).toMatchObject({ exit_code: 0, message: 'upper done\n' });
    expect((await tool('get_file', { job_id: jobId, name: 'upper.txt' })).structuredContent).toMatchObject({ text: 'HELLO DONOR' });

    bridge.child.stdin!.end();
    donor.child.kill('SIGTERM');
    node.proc.child.kill('SIGTERM');
    expect(await Promise.all([bridge.exit(), donor.exit(), node.proc.exit()])).toEqual([0, 0, 0]);
  });

  it('an idle donor starts each job as it is sent, however seldom it would ask', { timeout: 30_000 }, async () => {
    const dir = workDir();
    const project = keyFile(dir, 'p.key', 1);
    const donorKey = keyFile(dir, 'd.key', 2);
    const node = await startNode(dir, project.id, donorKey.id);
    const donor = start('donor', ['--node', node.url, '--key', donorKey.path, '--policy', policyFile(dir, project.id, 'host'), '--work', join(dir, 'work'), '--claim-every-ms', '60000']);
    await donor.line(/connected to the node/);
    const { tool } = bridgeClient(start('bridge', ['--node', node.url, '--dir', join(dir, '.nectary'), '--key', project.path, '--donor', donorKey.id]));
    for (const code of [0, 3]) {
      const started = await tool('start', { run: { kind: 'command', argv: [process.execPath, '-e', `process.exit(${code})`] } });
      const view = (await tool('wait', { job_id: String(started.structuredContent.job_id), max_s: 10 })).structuredContent;
      expect(view).toMatchObject({ settled: true, state: code === 0 ? 'done' : 'failed' });
    }
  });

  it.skipIf(!RELAY_HERE)('an agent job of a project that allows Docker only runs in a container, its key outside, through node, donor and bridge', { timeout: 60_000 }, async () => {
    const dir = workDir();
    const project = keyFile(dir, 'p.key', 1);
    const donorKey = keyFile(dir, 'd.key', 2);
    const node = await startNode(dir, project.id, donorKey.id);
    const asked: unknown[] = [];
    const provider = createServer((req, res) => (asked.push(req.headers['x-api-key']), req.resume(), void res.end('forty-two')));
    await new Promise<void>((done) => provider.listen(0, '127.0.0.1', done));
    try {
      const policy = join(dir, 'policy.json');
      const rules = JSON.parse(readFileSync(policyFile(dir, project.id), 'utf8')) as Record<string, unknown>;
      writeFileSync(policy, JSON.stringify({ ...rules, projects: { [project.id]: { kinds: ['agent'], sandboxes: ['docker'] } }, adapters: ['claude'], agent_images: { claude: [DEFAULT_RELAY_IMAGE] } }));
      const donor = start(
        'donor',
        ['--node', node.url, '--key', donorKey.path, '--policy', policy, '--runner', join(ROOT, 'test', 'cli', 'contained-runner.ts'), '--claim-every-ms', '100', '--beat-every-ms', '100'],
        { TEST_POLICY: policy, TEST_WORK: join(dir, 'work'), TEST_PROVIDER: `http://127.0.0.1:${(provider.address() as AddressInfo).port}`, TEST_KEY: 'the-real-key' },
      );
      await donor.line(/working for/);
      const { tool } = bridgeClient(start('bridge', ['--node', node.url, '--dir', join(dir, '.nectary'), '--key', project.path, '--donor', donorKey.id]));
      const started = await tool('start', { run: { kind: 'agent', instructions: 'What is it?', adapters: ['claude'] }, context: [] });
      const jobId = String(started.structuredContent.job_id);
      let view = (await tool('wait', { job_id: jobId, max_s: 10 })).structuredContent;
      for (let tries = 0; view.settled !== true && tries < 4; tries += 1) view = (await tool('wait', { job_id: jobId, max_s: 10 })).structuredContent;
      const result = (await tool('result', { job_id: jobId })).structuredContent;
      expect(result).toMatchObject({ status: 'done', message: 'provider said forty-two' });
      expect((await tool('get_file', { job_id: jobId, name: 'answer.txt' })).structuredContent).toMatchObject({ text: '200 forty-two' });
      expect(asked).toEqual(['the-real-key']);
    } finally {
      provider.close();
    }
  });

  it('a command job goes through node, donor and bridge as three processes, and each stops cleanly', { timeout: 30_000 }, async () => {
    const dir = workDir();
    const project = keyFile(dir, 'p.key', 1);
    const donorKey = keyFile(dir, 'd.key', 2);
    const node = await startNode(dir, project.id, donorKey.id);
    const donor = start('donor', [
      '--node', node.url,
      '--key', donorKey.path,
      '--policy', policyFile(dir, project.id),
      '--runner', FAKE_RUNNER,
      '--claim-every-ms', '100',
      '--beat-every-ms', '100',
    ]);
    await donor.line(/working for/);
    const bridge = start('bridge', ['--node', node.url, '--dir', join(dir, '.nectary'), '--key', project.path, '--donor', donorKey.id, '--allow-path', dir]);
    const { tool } = bridgeClient(bridge);

    const started = await tool('start', { run: { kind: 'command', argv: ['make', 'shaders'] }, request_id: 'build-1' });
    const jobId = String(started.structuredContent.job_id);
    let view = (await tool('wait', { job_id: jobId, max_s: 5 })).structuredContent;
    for (let tries = 0; view.settled !== true && tries < 5; tries += 1) {
      view = (await tool('wait', { job_id: jobId, max_s: 5 })).structuredContent;
    }
    expect(view.state).toBe('done');
    expect((await tool('result', { job_id: jobId })).structuredContent).toMatchObject({ status: 'done', message: 'built 2 shaders', donor: donorKey.id });
    const saveTo = join(dir, 'got', 'shaders.pak');
    expect((await tool('get_file', { job_id: jobId, name: 'shaders.pak', save_to: saveTo })).structuredContent).toMatchObject({ saved_to: saveTo });
    expect(readFileSync(saveTo, 'utf8')).toBe('packed shaders');
    // Neither is on a terminal here: plain lines, one per event, and no escape code.
    const id = jobId.slice(0, 8);
    expect(donor.lines).toEqual([
      expect.stringMatching(/^nectary worker .* working for /),
      expect.stringMatching(/^\d\d:\d\d:\d\d connected to the node$/),
      expect.stringMatching(new RegExp(`job ${id} started, for queen `)),
      expect.stringMatching(new RegExp(`job ${id} done in `)),
    ]);
    const states = node.proc.lines.slice(1).map((line) => line.replace(/^\d\d:\d\d:\d\d job \w+ of \w+ /, ''));
    expect(states[0]).toBe('submitted');
    expect(states.at(-1)).toMatch(/-> done$/);
    expect([...donor.lines, ...node.proc.lines].join('')).not.toContain('\x1b');
    expect((await tool('close', { job_id: jobId })).structuredContent).toMatchObject({ state: 'closed' });

    bridge.child.stdin!.end();
    donor.child.kill('SIGTERM');
    node.proc.child.kill('SIGTERM');
    expect(await Promise.all([bridge.exit(), donor.exit(), node.proc.exit()])).toEqual([0, 0, 0]);
  });
  it('donor: a result finished while the node was down survives the donor being killed, and is delivered by the next one', { timeout: 30_000 }, async () => {
    const dir = workDir();
    const project = keyFile(dir, 'p.key', 1);
    const donorKey = keyFile(dir, 'd.key', 2);
    const first = await startNode(dir, project.id, donorKey.id);
    const port = new URL(first.url).port;
    const donorArgs = ['--node', first.url, '--key', donorKey.path, '--policy', policyFile(dir, project.id, 'host'), '--work', join(dir, 'work'), '--claim-every-ms', '100', '--beat-every-ms', '100'];
    const donor = start('donor', donorArgs);
    const bridge = start('bridge', ['--node', first.url, '--dir', join(dir, '.nectary'), '--key', project.path, '--donor', donorKey.id]);
    const { tool } = bridgeClient(bridge);
    const ran = join(dir, 'ran');
    const script = `require('fs').appendFileSync(${JSON.stringify(ran)}, 'x'); setTimeout(() => require('fs').writeFileSync('out/a.txt', 'made'), 800)`;
    const started = await tool('start', { run: { kind: 'command', argv: [process.execPath, '-e', script] }, needs: { sandbox: 'host' } });
    const jobId = String(started.structuredContent.job_id);
    await donor.line(/started/);
    first.proc.child.kill('SIGKILL');
    await donor.line(/ done in/);
    donor.child.kill('SIGKILL');
    await Promise.all([first.proc.exit(), donor.exit()]);

    await startNode(dir, project.id, donorKey.id, `127.0.0.1:${port}`);
    const again = start('donor', donorArgs);
    await again.line(/carried over from before the worker stopped/);
    let view = (await tool('wait', { job_id: jobId, max_s: 5 })).structuredContent;
    for (let tries = 0; view.settled !== true && tries < 5; tries += 1) view = (await tool('wait', { job_id: jobId, max_s: 5 })).structuredContent;
    expect(view).toMatchObject({ state: 'done' });
    expect((await tool('get_file', { job_id: jobId, name: 'a.txt' })).structuredContent).toMatchObject({ text: 'made' });
    expect(readFileSync(ran, 'utf8')).toBe('x');
  });
  it('a node and a bridge started again over their files carry on with a job started before', { timeout: 30_000 }, async () => {
    const dir = workDir();
    const project = keyFile(dir, 'p.key', 1);
    const donorKey = keyFile(dir, 'd.key', 2);
    const state = join(dir, '.nectary');
    const first = await startNode(dir, project.id, donorKey.id);
    const port = new URL(first.url).port;
    const bridge = start('bridge', ['--node', first.url, '--dir', state, '--key', project.path, '--donor', donorKey.id]);
    const started = await bridgeClient(bridge).tool('start', { run: { kind: 'command', argv: ['make', 'shaders'] }, request_id: 'build-1' });
    const jobId = String(started.structuredContent.job_id);
    bridge.child.stdin!.end();
    first.proc.child.kill('SIGTERM');
    expect(await Promise.all([bridge.exit(), first.proc.exit()])).toEqual([0, 0]);

    const second = await startNode(dir, project.id, donorKey.id, `127.0.0.1:${port}`);
    const again = start('bridge', ['--node', second.url, '--dir', state, '--key', project.path, '--donor', donorKey.id]);
    const { tool } = bridgeClient(again);
    expect((await tool('status', { job_id: jobId })).structuredContent).toMatchObject({ state: 'queued' });
    expect((await tool('start', { run: { kind: 'command', argv: ['make', 'shaders'] }, request_id: 'build-1' })).structuredContent).toEqual({ job_id: jobId });
    const donor = start('donor', [
      '--node', second.url,
      '--key', donorKey.path,
      '--policy', policyFile(dir, project.id),
      '--runner', FAKE_RUNNER,
      '--claim-every-ms', '100',
      '--beat-every-ms', '100',
    ]);
    let view = (await tool('wait', { job_id: jobId, max_s: 5 })).structuredContent;
    for (let tries = 0; view.settled !== true && tries < 5; tries += 1) view = (await tool('wait', { job_id: jobId, max_s: 5 })).structuredContent;
    expect(view.state).toBe('done');
    expect((await tool('result', { job_id: jobId })).structuredContent).toMatchObject({ status: 'done', message: 'built 2 shaders' });

    again.child.stdin!.end();
    donor.child.kill('SIGTERM');
    second.proc.child.kill('SIGTERM');
    expect(await Promise.all([again.exit(), donor.exit(), second.proc.exit()])).toEqual([0, 0, 0]);
  });

  it('jobs: starts, waits for and collects a job over HTTP with no flags but those of the bridge started before', { timeout: 30_000 }, async () => {
    const dir = workDir();
    const project = keyFile(dir, 'p.key', 1);
    const donorKey = keyFile(dir, 'd.key', 2);
    const state = join(dir, '.nectary');
    const nothing = start('jobs', ['workers', '--dir', state]);
    expect(await nothing.exit()).toBe(2);
    expect(nothing.errors.join('\n')).toMatch(/--node <url> is required/);

    const node = await startNode(dir, project.id, donorKey.id);
    const donor = start('donor', [
      '--node', node.url,
      '--key', donorKey.path,
      '--policy', policyFile(dir, project.id, 'host'),
      '--work', join(dir, 'work'),
      '--claim-every-ms', '100',
      '--beat-every-ms', '100',
    ]);
    await donor.line(/working for/);
    const bridge = start('bridge', ['--node', node.url, '--dir', state, '--key', project.path, '--donor', donorKey.id]);
    bridge.child.stdin!.end();
    expect(await bridge.exit()).toBe(0);

    const jobs = async (...args: string[]) => {
      const proc = start('jobs', [args[0]!, '--dir', state, '--key', project.path, ...args.slice(1)]);
      proc.child.stdin!.end();
      const code = await proc.exit();
      return { code, lines: proc.lines, errors: proc.errors };
    };
    const script = "require('fs').writeFileSync('out/a.txt', 'made'); console.log('working'); process.exitCode = Number(process.argv[1])";
    const [good, bad] = await Promise.all(['0', '4'].map((code) => jobs('start', '--', process.execPath, '-e', script, code)));
    const goodId = good!.lines[0]!;
    const waited = await Promise.all([jobs('wait', goodId), jobs('wait', bad!.lines[0]!)]);
    expect(waited.map((each) => each.code)).toEqual([0, 1]);
    expect(waited[0]!.lines.at(-1)).toMatch(/done: Done/);
    const [status, logs, result, file, workers] = await Promise.all([
      jobs('status', goodId, '--json'),
      jobs('logs', goodId),
      jobs('result', goodId),
      jobs('get', goodId, 'a.txt'),
      jobs('workers'),
    ]);
    expect(JSON.parse(status.lines.join('\n'))).toMatchObject({ job_id: goodId, state: 'done' });
    expect(logs.lines).toEqual(['nectary: fetching inputs', 'working']);
    expect(result.lines).toContain('working');
    expect(file.lines).toEqual(['made']);
    expect(workers.lines.join()).toMatch(/is online/);
    expect((await jobs('close', goodId)).code).toBe(0);
    expect((await jobs('open')).lines).toEqual(['no job waits or runs']);
    const waiting = (await jobs('start', '--agent', 'none', '--instructions', project.path)).lines[0]!;
    expect((await jobs('line')).lines).toEqual([expect.stringMatching(new RegExp(`^${waiting.slice(0, 8)} Queued for`))]);
    expect(await jobs('line', '--dir', join(dir, 'elsewhere'))).toEqual({ code: 0, lines: [], errors: [] });

    donor.child.kill('SIGTERM');
    node.proc.child.kill('SIGTERM');
    expect(await Promise.all([donor.exit(), node.proc.exit()])).toEqual([0, 0]);
  });

  it('donor: takes up an edited policy without a restart, and keeps the last good one when the edit is wrong', { timeout: 30_000 }, async () => {
    const dir = workDir();
    const project = keyFile(dir, 'p.key', 1);
    const donorKey = keyFile(dir, 'd.key', 2);
    const node = await startNode(dir, project.id, donorKey.id);
    const policy = policyFile(dir, project.id, 'host');
    const donor = start('donor', ['--node', node.url, '--key', donorKey.path, '--policy', policy, '--work', join(dir, 'work'), '--claim-every-ms', '50']);
    await donor.line(/working for/);
    const { tool } = bridgeClient(start('bridge', ['--node', node.url, '--dir', join(dir, '.nectary'), '--key', project.path, '--donor', donorKey.id]));
    const slots = async (want: number) => {
      for (let tries = 0; tries < 200; tries += 1) {
        const [worker] = (await tool('workers')).structuredContent.workers as Array<{ free_slots: number }>;
        if (worker!.free_slots === want) return want;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      return null;
    };
    expect(await slots(1)).toBe(1);
    const first = JSON.parse(readFileSync(policy, 'utf8')) as Record<string, unknown>;
    writeFileSync(policy, JSON.stringify({ ...first, slots: 0 }));
    await expect.poll(() => donor.errors.join('\n'), { timeout: 5_000 }).toMatch(/slots.*still using the previous policy/);
    expect(await slots(1)).toBe(1);
    writeFileSync(policy, JSON.stringify({ ...first, slots: 4 }));
    expect(await slots(4)).toBe(4);
    expect(donor.errors.join('\n')).toMatch(/policy reloaded/);
  });

  it('node and bridge: take up edited lists of keys without a restart, and keep the last good one when the edit is wrong', { timeout: 30_000 }, async () => {
    const dir = workDir();
    const project = keyFile(dir, 'p.key', 1);
    const [one, two] = [keyFile(dir, 'd1.key', 2), keyFile(dir, 'd2.key', 3)];
    const admitted = join(dir, 'admitted.json');
    const admit = (donors: unknown) => writeFileSync(admitted, JSON.stringify({ projects: [project.id], donors }));
    admit([one.id, two.id]);
    const node = start('node', ['--listen', '127.0.0.1:0', '--admitted', admitted, '--admitted-every-ms', '50', '--store', join(dir, 'node.db')]);
    const line = await node.line(/listening on /);
    const url = line.slice(line.indexOf('http'));
    const session = new HttpSession({ url, key: keyPairFromSeed(new Uint8Array(32).fill(2)), role: 'donor' });
    const claim = () =>
      session
        .call({ method: 'POST', path: '/v1/claims', json: { claim_id: 'c1', offer: { kinds: ['command'], adapters: [], sandboxes: ['host'], images: [], resources: {}, projects: [project.id], free_slots: 1 } } })
        .then(() => 'taken', (thrown: { code?: string }) => thrown.code);
    expect(await claim()).toBe('taken');
    admit(['not a key']);
    await node.line(/not a key id.*still using the previous list of keys/);
    expect(await claim()).toBe('taken');
    admit([two.id]);
    await node.line(/list of keys reloaded/);
    expect(await claim()).toBe('forbidden');

    const state = join(dir, '.nectary');
    const bridge = start('bridge', ['--node', url, '--dir', state, '--key', project.path, '--donor', one.id, '--donor', two.id]);
    const { tool } = bridgeClient(bridge);
    const names = async () => ((await tool('workers')).structuredContent.workers as Array<{ donor: string }>).map((worker) => worker.donor);
    expect(await names()).toEqual([one.id, two.id]);
    writeFileSync(join(state, 'bridge.json'), '{');
    expect(await names()).toEqual([one.id, two.id]);
    writeFileSync(join(state, 'bridge.json'), JSON.stringify({ node: url, donors: [two.id] }));
    expect(await names()).toEqual([two.id]);
    expect(bridge.errors.join('\n')).toMatch(/still using the previous accepted workers[\s\S]*accepted workers reloaded/);
    bridge.child.stdin!.end();
    expect(await bridge.exit()).toBe(0);

    // Started again with no flags, it goes by the file.
    const again = start('bridge', ['--dir', state, '--key', project.path]);
    expect(((await bridgeClient(again).tool('workers')).structuredContent.workers as unknown[]).length).toBe(1);
  });

  it('node: takes the admitted keys from flags or from a file, never both', async () => {
    const dir = workDir();
    const donor = keyFile(dir, 'd.key', 2);
    const path = join(dir, 'admitted.json');
    writeFileSync(path, JSON.stringify({ projects: [], donors: [] }));
    const node = start('node', ['--listen', '127.0.0.1:0', '--admitted', path, '--donor', donor.id, '--store', join(dir, 'n.db')]);
    expect(await node.exit()).toBe(2);
    expect(node.errors.join('\n')).toMatch(/in one place/);
  });

  it('donor: refuses a --claude-config-dir that is not there', async () => {
    const dir = workDir();
    const policy = policyFile(dir, keyFile(dir, 'p.key', 1).id, 'host');
    const donor = start('donor', ['--node', 'http://127.0.0.1:9', '--key', join(dir, 'd.key'), '--policy', policy, '--claude-config-dir', join(dir, 'none')]);
    expect(await donor.exit()).toBe(2);
    expect(donor.errors.join('\n')).toMatch(/no such folder/);
  });
});
