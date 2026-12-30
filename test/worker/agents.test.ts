// The Kimi and Codex adapters against what the real CLIs printed (test/recordings), and the host
// runner driving a stand-in that replays it. No real CLI runs.

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { containable, hostAdapters, hostPolicyProblem, installedProblem } from '../../src/cli/worker.ts';
import {
  ANY_COMMAND,
  ClaudeAdapter,
  CodexAdapter,
  codexVersionProblem,
  parseClaudeEnv,
  DiskWorkspaces,
  HostRunner,
  KimiAdapter,
  parsePolicy,
  AGENT_NOTE,
  type AgentAdapter,
  type DiskWorkspace,
  type RunOutcome,
} from '../../src/worker/index.ts';
import { utf8, type Job, JobSchema } from '../../src/protocol/index.ts';
import { systemClock, systemRandom } from '../../src/runtime/index.ts';
import { agentJob, newKeyPair, SeededRandom } from '../../src/testkit/index.ts';

const RECORDINGS = join(import.meta.dirname, '..', 'recordings');
const FAKE_CLI = join(import.meta.dirname, 'fake-claude.mjs');
const recording = (path: string): string => readFileSync(join(RECORDINGS, path), 'utf8');
const keys = new SeededRandom(3232);
const queen = newKeyPair(keys);

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nectary-agents-'));
  dirs.push(dir);
  return dir;
}

const CLIS = [
  { name: 'kimi', make: (home: string, bin?: string): AgentAdapter => new KimiAdapter({ home, ...(bin === undefined ? {} : { bin }) }), session: 'session_c4ba37b2-c9a6-41ca-88e1-d47cf15facbb' },
  { name: 'codex', make: (home: string, bin?: string): AgentAdapter => new CodexAdapter({ home, ...(bin === undefined ? {} : { bin }) }), session: '01a29ca4-da92-7652-860e-ac440af585a6' },
] as const;

function read(adapter: AgentAdapter, stdout: string, code: number, stderr = '', size = 1_000_000) {
  const reader = adapter.reader();
  let shown = '';
  for (let at = 0; at < stdout.length; at += size) shown += reader.stdout(stdout.slice(at, at + size));
  if (stderr !== '') shown += reader.stderr(stderr);
  return { outcome: reader.end(code), shown, session: reader.session };
}

describe.each(CLIS)('$name adapter', ({ name, make, session }) => {
  const adapter = make('/home/worker');
  const turn = { instructions: '--help do it', session: null, tools: [ANY_COMMAND] };

  it('reads a done turn the same however the pipe cuts it', () => {
    const whole = read(adapter, recording(`${name}/done.jsonl`), 0);
    expect(whole.outcome).toMatchObject({ kind: 'exited', code: 0, message: 'Summary written to out/summary.md.', claimed: { adapter: name } });
    expect(whole.session).toBe(session);
    expect(whole.shown).toMatch(/started\n[\s\S]*> .*mkdir -p out[\s\S]*Summary written/);
    for (const size of [1, 7, 64, 333]) expect(read(adapter, recording(`${name}/done.jsonl`), 0, '', size)).toEqual(whole);
  });

  it('tells a missing login and a rate limit from a crash', () => {
    expect(read(adapter, '', 1, recording(`${name}/not-logged-in.stderr.txt`)).outcome).toMatchObject({ kind: 'crashed', reason: 'cli_not_logged_in' });
    expect(read(adapter, recording(`${name}/rate-limited.jsonl`), 1).outcome).toMatchObject({ kind: 'crashed', reason: 'provider_rate_limited' });
    expect(read(adapter, '', 1, 'panic\n').outcome).toMatchObject({ kind: 'crashed', reason: 'agent_crashed', error: 'panic' });
    expect(read(adapter, '', 0).outcome).toMatchObject({ kind: 'crashed', error: `${name} ended with code 0 and no finished turn` });
  });

  it('reads what is not an event as the CLI\'s own words, and passes over events it does not know', () => {
    const { shown, outcome } = read(adapter, 'null\n"text"\n[1]\n{"type":"new.thing"}\n{}\nplain words\n', 1);
    expect(shown).toContain('plain words\n');
    expect(outcome).toMatchObject({ kind: 'crashed' });
  });

  it('gives the instructions so that they cannot become a flag, with the worker\'s note only on the first turn', () => {
    const words = (given: typeof turn | (Omit<typeof turn, 'session'> & { session: string })) =>
      `${adapter.command(given).find((arg) => arg.startsWith('--prompt=')) ?? ''}${adapter.stdin!(given)}`;
    expect(adapter.command(turn)).not.toContain('--help do it');
    expect(words(turn)).toContain(`${AGENT_NOTE}\n\n--help do it`);
    expect(words({ ...turn, session })).not.toContain(AGENT_NOTE);
    expect(adapter.command({ ...turn, session }).some((arg) => arg.includes(session))).toBe(true);
    expect(adapter.command({ ...turn, model: 'm1' })).toContain('--model=m1');
  });

  it('refuses to run where the worker does not allow every command', () => {
    for (const tools of [undefined, [], ['Bash(make:*)']]) {
      expect(() => adapter.command({ instructions: 'x', session: null, ...(tools === undefined ? {} : { tools }) })).toThrow(/cannot be limited/);
    }
  });

  it('gives the CLI the worker\'s HOME whatever its env file says', () => {
    expect(adapter.env().HOME).toBe('/home/worker');
  });

  it('forgets the session it is given, and no other', () => {
    const home = tempDir();
    const place = (id: string) =>
      name === 'kimi' ? join(home, '.kimi-code/sessions/wd_work_0a1b', id, 'state.json') : join(home, '.codex/sessions/2026/12/22', `rollout-2026-12-22T08-00-00-${id}.jsonl`);
    const other = session.replace(/.$/, '0');
    for (const id of [session, other]) {
      mkdirSync(dirname(place(id)), { recursive: true });
      writeFileSync(place(id), '{}');
    }
    make(home).forget!('../..', '/work');
    make(home).forget!(session, '/work');
    expect([session, other].map((id) => existsSync(place(id)))).toEqual([false, true]);
    expect(() => make(tempDir()).forget!(session, '/work')).not.toThrow();
  });

  it('runs a turn and its follow-up on the same session, though the job would now prefer another CLI', async () => {
    const home = tempDir();
    chmodSync(FAKE_CLI, 0o755);
    const replay = { recording: join(RECORDINGS, name, 'done.jsonl') };
    writeFileSync(join(home, 'fake-claude.json'), JSON.stringify({ first: { ...replay, out: 'one\n' }, followup: { ...replay, out: 'two\n' } }));
    const workspaces = new DiskWorkspaces({ root: tempDir(), blobs: async () => utf8(''), random: systemRandom });
    const others = CLIS.filter((cli) => cli.name !== name).map((cli) => cli.make(home, '/nonexistent'));
    const runner = new HostRunner({ clock: systemClock, adapters: [make(home, FAKE_CLI), ...others], toolsFor: () => [ANY_COMMAND] });
    const jobFor = (adapters: string[]): Job => ({ ...base, run: { kind: 'agent', instructions: 'Summarise', adapters } });
    const base = JobSchema.parse({ ...agentJob(queen, keys), inputs: [], needs: { sandbox: 'host' } });
    const space = workspaces.create(base.job_id) as DiskWorkspace;
    const within = (outcome: Promise<RunOutcome>) =>
      Promise.race([outcome, new Promise<RunOutcome>((_, reject) => systemClock.after(10_000, () => reject(new Error('no outcome'))))]);

    expect(await within(runner.run(jobFor([name]), space, () => undefined).outcome)).toMatchObject({ kind: 'exited', code: 0 });
    const followup = { job_id: base.job_id, queen: queen.id, seq: 1, prev_result: 'a'.repeat(64), instructions: 'More', expires_at_ms: base.expires_at_ms };
    const preferring = jobFor([...CLIS.map((cli) => cli.name).filter((other) => other !== name), name]);
    expect(await within(runner.run(preferring, space, () => undefined, followup).outcome)).toMatchObject({ kind: 'exited', code: 0 });
    expect(space.readOut('summary.md')).toEqual(utf8('two\n'));

    const [one, two] = readFileSync(join(home, 'calls.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as { argv: string[]; stdin: string });
    expect(`${one!.argv.join(' ')}${one!.stdin}`).toContain('Summarise');
    expect(two!.argv.join(' ')).toContain(session);
    expect(`${two!.argv.join(' ')}${two!.stdin}`).toContain('More');
  });
});

describe('kimi adapter: limits', () => {
  it('forgets a limit it got over: a later failure is not blamed on it', () => {
    const retry = '{"role":"meta","type":"turn.step.retrying","status_code":429,"error_message":"slow down"}\n';
    const answered = '{"role":"assistant","content":"Working"}\n';
    expect(read(CLIS[0].make('/h'), retry + answered, 1, 'panic\n').outcome).toMatchObject({ reason: 'agent_crashed' });
    expect(read(CLIS[0].make('/h'), answered + retry, 1, 'panic\n').outcome).toMatchObject({ reason: 'provider_rate_limited' });
  });

  it('cannot tell an exhausted quota: 2.8.1 does not say why the turn failed', () => {
    const { outcome } = read(CLIS[0].make('/h'), recording('kimi/quota.jsonl'), 1, recording('kimi/quota.stderr.txt'));
    expect(outcome).toMatchObject({ kind: 'crashed', reason: 'agent_crashed', error: expect.stringContaining('reason: failed') });
  });
});

describe('a policy that lists a CLI that runs any command', () => {
  const policy = (adapters: string[], agent_tools: string[], kinds = ['agent']) =>
    parsePolicy({ queens: { [queen.id]: { kinds, sandboxes: ['host'], agent_tools } }, adapters, resources: { cpu: 1, memory_mb: 1 }, max_wall_s: 1, max_out_bytes: 1, slots: 1, keep_idle_ms: 0 });

  it('is accepted only when every queen with agent jobs may run any command', () => {
    for (const name of ['kimi', 'codex', 'gemini', 'opencode', 'qwen']) {
      expect(hostPolicyProblem(policy([name], [ANY_COMMAND]))).toBeNull();
      expect(hostPolicyProblem(policy(['claude', name], ['Bash(make:*)']))).toMatch(new RegExp(`${name} runs any command.*agent_tools`));
      expect(hostPolicyProblem(policy([name], [], ['command']))).toBeNull();
    }
    expect(hostPolicyProblem(policy(['claude'], []))).toBeNull();
  });

  it('is refused with a codex too old to have exec, or none, and not asked when codex is not listed', () => {
    expect(codexVersionProblem('codex-cli 0.179.0\n')).toBeNull();
    expect(codexVersionProblem('0.1.2505172129\n')).toMatch(/update it/);
    expect(installedProblem(policy(['codex'], [ANY_COMMAND]), '/nonexistent/codex')).toMatch(/cannot run/);
    expect(installedProblem(policy(['kimi'], [ANY_COMMAND]), '/nonexistent/codex')).toBeNull();
    // In Docker it is the one of the image, and this machine may have none. Docker itself is asked for first.
    const inDocker = policy(['codex'], [ANY_COMMAND]);
    for (const own of Object.values(inDocker.queens)) own.sandboxes = ['docker'];
    expect(installedProblem(inDocker, '/nonexistent/codex') ?? '').not.toMatch(/codex/);
  });
});

describe('an agent CLI in a container', () => {
  const at = { home: '/job/home', address: 'http://127.0.0.1:9', token: 'run-token' };
  const turn = { instructions: 'x', session: null, tools: [ANY_COMMAND] };
  const cases: Array<[string, AgentAdapter, string, Record<string, string>]> = [
    ['claude, a key', new ClaudeAdapter({ home: '/home/worker', bin: '/opt/claude', configDir: '/home/worker/c', env: { ANTHROPIC_API_KEY: 'real', ANTHROPIC_MODEL: 'm', OTHER: 'real-too' } }), 'https://api.anthropic.com', { ANTHROPIC_API_KEY: 'run-token', ANTHROPIC_BASE_URL: at.address, ANTHROPIC_MODEL: 'm' }],
    ['claude, another provider', new ClaudeAdapter({ home: '/home/worker', env: { ANTHROPIC_AUTH_TOKEN: 'real', ANTHROPIC_BASE_URL: 'https://p.example/anthropic' } }), 'https://p.example/anthropic', { ANTHROPIC_AUTH_TOKEN: 'run-token', ANTHROPIC_BASE_URL: at.address }],
    ['kimi', new KimiAdapter({ home: '/home/worker', bin: '/opt/kimi', env: { KIMI_MODEL_NAME: 'k', KIMI_MODEL_API_KEY: 'real', KIMI_MODEL_BASE_URL: 'https://k.example/v1' } }), 'https://k.example/v1', { KIMI_MODEL_NAME: 'k', KIMI_MODEL_API_KEY: 'run-token', KIMI_MODEL_BASE_URL: at.address }],
    ['codex', new CodexAdapter({ home: '/home/worker', bin: '/opt/codex', env: { CODEX_API_KEY: 'real', OTHER: 'real-too' } }), 'https://api.openai.com/v1', { CODEX_API_KEY: 'run-token' }],
  ];

  it.each(cases)('%s: is told of the local address and the run\'s token, and gets nothing else of the worker\'s', (_name, adapter, provider, env) => {
    const contained = adapter.contained!();
    if (typeof contained === 'string' || 'secrets' in contained) throw new Error('its credential does not stay outside');
    expect(contained).toMatchObject({ provider, credential: 'real' });
    const inside = contained.inside(at);
    expect(inside.env()).toMatchObject({ ...env, HOME: '/job/home' });
    const all = JSON.stringify([inside.env(), inside.command(turn)]);
    expect(all).not.toMatch(/real|\/home\/worker|\/opt\//);
    if (adapter.name === 'codex') expect(inside.command(turn)).toEqual(expect.arrayContaining(['danger-full-access', `openai_base_url="${at.address}"`]));
  });

  it('claude with a subscription\'s token gives it to be added apart, and goes to Anthropic only', () => {
    const home = '/home/worker';
    const contained = new ClaudeAdapter({ home, bin: '/opt/claude', env: { CLAUDE_CODE_OAUTH_TOKEN: 'real', ANTHROPIC_MODEL: 'm', OTHER: 'real-too' } }).contained();
    if (typeof contained === 'string' || !('secrets' in contained)) throw new Error('not a login');
    expect(contained).toMatchObject({ secrets: { CLAUDE_CODE_OAUTH_TOKEN: 'real' }, hosts: ['api.anthropic.com'], left: ['OTHER'] });
    const inside = contained.inside({ home: '/job/home' });
    expect(inside.env()).toMatchObject({ HOME: '/job/home', ANTHROPIC_MODEL: 'm' });
    expect(JSON.stringify([inside.env(), inside.command(turn)])).not.toMatch(/real|\/home\/worker|\/opt\//);
    expect(new ClaudeAdapter({ home, env: { CLAUDE_CODE_OAUTH_TOKEN: 'a', ANTHROPIC_API_KEY: 'b' } }).contained()).toMatch(/both/);
    expect(new ClaudeAdapter({ home, env: { CLAUDE_CODE_OAUTH_TOKEN: 'a', ANTHROPIC_BASE_URL: 'https://p.example' } }).contained()).toMatch(/for Anthropic only/);
  });

  it('codex with a login made for this worker has it lent in its file, and goes to ChatGPT only', () => {
    const folder = tempDir();
    const codex = (env: Record<string, string>) => new CodexAdapter({ home: '/home/worker', bin: '/opt/codex', env }).contained();
    expect(codex({ CODEX_HOME: folder })).toMatch(/no ChatGPT login in .*codex login --device-auth/);
    writeFileSync(join(folder, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'sk-1', tokens: null }));
    expect(codex({ CODEX_HOME: folder })).toMatch(/no ChatGPT login in/);
    writeFileSync(join(folder, 'auth.json'), JSON.stringify({ tokens: { id_token: 'real-id', access_token: 'real-access', refresh_token: 'real-refresh', account_id: 'a' } }));
    const contained = codex({ CODEX_HOME: folder, OTHER: 'real-too' });
    if (typeof contained === 'string' || !('secrets' in contained)) throw new Error('not a login');
    expect(contained).toMatchObject({ secrets: {}, file: { path: join(folder, 'auth.json'), variable: 'CODEX_HOME' }, hosts: ['chatgpt.com', 'auth.openai.com'], left: ['OTHER'] });
    const inside = contained.inside({ home: '/job/home' });
    expect(inside.env()).toEqual({ HOME: '/job/home' });
    expect(inside.command(turn)).toContain('danger-full-access');
    expect(JSON.stringify([inside.env(), inside.command(turn)])).not.toMatch(/real|openai_base_url|\/home\/worker|\/opt\//);
    expect(codex({ CODEX_HOME: folder, CODEX_API_KEY: 'k' })).toMatch(/both/);
  });

  it('codex finds that login by what its owner writes in the env file, and forgets a session of that folder', () => {
    const folder = tempDir();
    writeFileSync(join(folder, 'auth.json'), JSON.stringify({ tokens: { id_token: 'a', access_token: 'b', refresh_token: 'c' } }));
    const adapter = hostAdapters({ codex: { env: parseClaudeEnv(`CODEX_HOME=${folder}\n`) } }).find(({ name }) => name === 'codex')!;
    expect(adapter.contained!()).toMatchObject({ file: { path: join(folder, 'auth.json') } });
    const id = '01a29ca4-da92-7652-860e-ac440af585a6';
    const kept = join(folder, 'sessions/2026/12/30', `rollout-2026-12-30T08-00-00-${id}.jsonl`);
    mkdirSync(dirname(kept), { recursive: true });
    writeFileSync(kept, '{}');
    adapter.forget!(id, '/work');
    expect(existsSync(kept)).toBe(false);
  });

  it('one with a login of its own, or a way to its provider the proxy cannot take, says it cannot', () => {
    const home = '/home/worker';
    for (const adapter of [new ClaudeAdapter({ home }), new KimiAdapter({ home }), new CodexAdapter({ home })]) expect(adapter.contained!()).toMatch(/login of its own/);
    expect(new ClaudeAdapter({ home, env: { ANTHROPIC_API_KEY: 'a', ANTHROPIC_AUTH_TOKEN: 'b' } }).contained()).toMatch(/both/);
    expect(new ClaudeAdapter({ home, env: { ANTHROPIC_API_KEY: 'a', ANTHROPIC_CUSTOM_HEADERS: 'x: b' } }).contained()).toMatch(/ANTHROPIC_CUSTOM_HEADERS/);
  });
});

describe('several providers behind one agent CLI', () => {
  const FAKE = { first: { recording: join(RECORDINGS, 'claude', 'done.jsonl'), out: 'x\n' }, followup: { recording: join(RECORDINGS, 'claude', 'followup.jsonl'), out: 'y\n' } };
  const calls = (home: string) => readFileSync(join(home, 'calls.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as { argv: string[]; env: string[] });
  const modelOf = ({ argv }: { argv: string[] }) => argv[argv.indexOf('--model') + 1];

  it('a job runs with the variables of the provider of its model, the first when it names none, and its follow-up stays there', async () => {
    const home = tempDir();
    chmodSync(FAKE_CLI, 0o755);
    writeFileSync(join(home, 'fake-claude.json'), JSON.stringify(FAKE));
    const own = new ClaudeAdapter({ home, bin: FAKE_CLI, models: ['sonnet', 'haiku'] });
    const other = new ClaudeAdapter({ home, bin: FAKE_CLI, models: ['deepseek'], env: { ANTHROPIC_AUTH_TOKEN: 't' } });
    let adapters = [own, other];
    const runner = new HostRunner({ clock: systemClock, adapters: () => adapters });
    const workspaces = new DiskWorkspaces({ root: tempDir(), blobs: () => Promise.reject(new Error('no blobs')), random: systemRandom });
    const turn = async (job: Job, space: DiskWorkspace, followup?: Parameters<HostRunner['run']>[3]) => {
      expect(await runner.run(job, space, () => undefined, followup).outcome).toMatchObject({ kind: 'exited', code: 0 });
      const last = calls(home).at(-1)!;
      return [modelOf(last), last.env.includes('ANTHROPIC_AUTH_TOKEN')];
    };
    const jobOf = (model?: string): Job => JobSchema.parse({ ...agentJob(queen, keys), run: { kind: 'agent', instructions: 'x', adapters: ['claude'], ...(model === undefined ? {} : { model }) }, inputs: [], needs: { sandbox: 'host' } });
    const [named, unnamed] = [jobOf('deepseek'), jobOf()];
    const spaces = [named, unnamed].map((job) => workspaces.create(job.job_id) as DiskWorkspace);
    expect(await turn(named, spaces[0]!)).toEqual(['deepseek', true]);
    expect(await turn(unnamed, spaces[1]!)).toEqual(['sonnet', false]);

    // The owner puts the other provider first meanwhile.
    adapters = [other, own];
    const followup = { job_id: unnamed.job_id, queen: queen.id, seq: 1, prev_result: 'a'.repeat(64), instructions: 'more', expires_at_ms: unnamed.expires_at_ms };
    expect(await turn(unnamed, spaces[1]!, followup)).toEqual(['sonnet', false]);

    const lost = await runner.run(jobOf('opus'), workspaces.create('f'.repeat(32)) as DiskWorkspace, () => undefined).outcome;
    expect(lost).toMatchObject({ kind: 'crashed', error: expect.stringContaining('no adapter for claude with the model opus') });
  });

  it('the worker makes one of each CLI for each provider of the policy, with the variables of its file', () => {
    const rules = (more: Record<string, unknown>) =>
      parsePolicy({ queens: {}, adapters: ['claude'], resources: { cpu: 1, memory_mb: 512 }, max_wall_s: 60, max_out_bytes: 1000, slots: 1, keep_idle_ms: 0, ...more });
    const several = rules({ providers: { claude: [{ models: ['sonnet'] }, { env: 'deepseek.env', models: ['deepseek'] }] }, agent_images: { claude: ['x@sha256:1'] } });
    const files: Record<string, Record<string, string>> = { 'deepseek.env': { ANTHROPIC_BASE_URL: 'https://deepseek.example', ANTHROPIC_AUTH_TOKEN: 'secret-key' } };
    const envOf = (path: string) => files[path] ?? {};
    const claudes = (env: Record<string, string>) => hostAdapters({ claude: { env } }, several, envOf).filter(({ name }) => name === 'claude');
    expect(claudes({ MINE: '1' }).map((adapter) => [adapter.models, adapter.env().MINE, adapter.env().ANTHROPIC_BASE_URL])).toEqual([
      [['sonnet'], '1', undefined],
      [['deepseek'], undefined, 'https://deepseek.example'],
    ]);
    expect(hostAdapters({}, rules({ models: { claude: 'sonnet' } })).map(({ name, models }) => [name, models])).toEqual([
      ['claude', ['sonnet']],
      ['kimi', undefined],
      ['codex', undefined],
      ['gemini', undefined],
      ['opencode', undefined],
      ['qwen', undefined],
    ]);

    // In Docker only when every one of them can be kept outside.
    expect(containable(several, claudes({ ANTHROPIC_API_KEY: 'k' })).policy.agent_images).toHaveProperty('claude');
    const { policy: left, notes } = containable(several, claudes({}));
    expect(left.agent_images).toEqual({});
    expect(notes).toEqual([expect.stringMatching(/claude does not run in Docker: claude \(sonnet\): claude uses a login of its own/)]);
    expect(hostPolicyProblem(rules({ providers: { kimi: [{ models: ['k'] }] } }))).toMatch(/providers\.kimi: kimi is not among adapters/);
  });

  it('an env file that others can read, or that is not there, is refused by name and never by its content', () => {
    const dir = tempDir();
    const file = join(dir, 'open.env');
    writeFileSync(file, 'ANTHROPIC_AUTH_TOKEN=secret-key\n', { mode: 0o644 });
    chmodSync(file, 0o644);
    const with_ = (env: string) => parsePolicy({ queens: {}, adapters: ['claude'], providers: { claude: [{ env, models: ['m'] }] }, resources: { cpu: 1, memory_mb: 512 }, max_wall_s: 60, max_out_bytes: 1000, slots: 1, keep_idle_ms: 0 });
    for (const [path, why] of [[file, /open\.env: others can read it.*chmod 600/], [join(dir, 'gone.env'), /gone\.env: ENOENT/]] as const) {
      expect(() => hostAdapters({}, with_(path))).toThrow(why);
      expect(() => hostAdapters({}, with_(path))).not.toThrow(/secret-key/);
    }
  });

  it('kimi is not asked by name for the model its variables define, which it knows by no name', () => {
    const adapter = new KimiAdapter({ home: '/home/worker', env: { KIMI_MODEL_NAME: 'kimi-k2' } });
    const argv = (model: string) => adapter.command({ instructions: 'x', session: null, tools: [ANY_COMMAND], model }).join(' ');
    expect(argv('kimi-k2')).not.toContain('--model');
    expect(argv('kimi-k3')).toContain('--model=kimi-k3');
  });
});
