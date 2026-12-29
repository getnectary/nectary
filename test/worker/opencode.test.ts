// The OpenCode adapter against what the real CLI, opencode-ai 1.19.6, printed (opencode-*.jsonl and .txt
// here): run through this adapter with no login, or with a scripted provider on 127.0.0.1 in the place of
// a real one. Only the machine's paths and name were changed in them. No real CLI runs.

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { OpencodeAdapter, type OpencodeAdapterOptions } from '../../src/worker/adapters/opencode.ts';
import { ANY_COMMAND, DiskWorkspaces, HostRunner, AGENT_NOTE, type DiskWorkspace } from '../../src/worker/index.ts';
import { JobSchema, utf8 } from '../../src/protocol/index.ts';
import { systemClock, systemRandom } from '../../src/runtime/index.ts';
import { agentJob, newKeyPair, SeededRandom } from '../../src/testkit/index.ts';

const recording = (name: string): string => readFileSync(join(import.meta.dirname, `opencode-${name}`), 'utf8');
const SESSION = 'ses_d5305ece3ffeIpa50FujW7aaXt';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nectary-opencode-'));
  dirs.push(dir);
  return dir;
}

const make = (options: Partial<OpencodeAdapterOptions> = {}) => new OpencodeAdapter({ home: '/home/worker', ...options });
const configOf = (adapter: { env(): Record<string, string> }) => JSON.parse(adapter.env().OPENCODE_CONFIG_CONTENT!) as Record<string, unknown>;

function read(stdout: string, code: number, stderr = '', size = 1_000_000) {
  const reader = make().reader();
  let shown = '';
  for (let at = 0; at < stderr.length; at += size) shown += reader.stderr(stderr.slice(at, at + size));
  for (let at = 0; at < stdout.length; at += size) shown += reader.stdout(stdout.slice(at, at + size));
  return { outcome: reader.end(code), shown, session: reader.session };
}

describe('opencode adapter: the command', () => {
  const turn = { instructions: '--help do it', session: null, tools: [ANY_COMMAND] };
  const base = ['opencode', 'run', '--format=json', '--auto', '--title=nectary', '--print-logs', '--log-level=ERROR'];

  it('is one unattended turn, with the model and the session when there are any', () => {
    expect(make().command(turn)).toEqual(base);
    expect(make().command({ ...turn, model: 'anthropic/m1' })).toEqual([...base, '--model=anthropic/m1']);
    expect(make().command({ ...turn, session: SESSION })).toEqual([...base, `--session=${SESSION}`]);
    expect(make({ bin: '/opt/opencode' }).command({ ...turn, session: SESSION, model: 'a/b/c' })).toEqual(['/opt/opencode', ...base.slice(1), '--model=a/b/c', `--session=${SESSION}`]);
  });

  it('gives the instructions on stdin, so that they stay text, with the worker\'s note only on the first turn', () => {
    expect(make().command(turn).join(' ')).not.toContain('--help');
    expect(make().stdin(turn)).toBe(`${AGENT_NOTE}\n\n--help do it`);
    expect(make().stdin({ ...turn, session: SESSION })).toBe('--help do it');
  });

  it('refuses to run where the worker does not allow every command', () => {
    for (const tools of [undefined, [], ['Bash(make:*)']]) {
      expect(() => make().command({ instructions: 'x', session: null, ...(tools === undefined ? {} : { tools }) })).toThrow(/opencode cannot be limited/);
    }
  });
});

describe('opencode adapter: the environment', () => {
  it('has the worker\'s HOME, and another config folder than the worker\'s', () => {
    const env = make({ env: { HOME: '/elsewhere', ANTHROPIC_API_KEY: 'k' } }).env();
    expect(env).toMatchObject({ HOME: '/home/worker', ANTHROPIC_API_KEY: 'k', OPENCODE_PURE: '1', OPENCODE_DISABLE_PROJECT_CONFIG: '1', OPENCODE_DISABLE_AUTOUPDATE: '1' });
    expect(env.XDG_CONFIG_HOME).toBe('/home/worker/.cache/nectary/opencode-config');
  });

  it('adds to the worker\'s config, and never lets it share or keep copies of the job\'s files', () => {
    const given = { share: 'auto', model: 'x/y', disabled_providers: ['groq'] };
    expect(configOf(make({ env: { OPENCODE_CONFIG_CONTENT: JSON.stringify(given) } }))).toEqual({
      model: 'x/y', share: 'disabled', snapshot: false, autoupdate: false, disabled_providers: ['groq', 'opencode'],
    });
  });

  it('refuses a config it cannot read, without repeating it', () => {
    for (const bad of ['{"apiKey": "secret-key"', '["secret-key"]', '"secret-key"']) {
      expect(() => make({ env: { OPENCODE_CONFIG_CONTENT: bad } })).toThrow(/^OPENCODE_CONFIG_CONTENT is not a JSON object on one line$/);
    }
  });

  it('keeps the work from the maker\'s free models unless the worker has a key there', () => {
    const off = (options: Partial<OpencodeAdapterOptions>) => configOf(make(options)).disabled_providers;
    const login = (logins: unknown): string => {
      const home = tempDir();
      mkdirSync(join(home, '.local/share/opencode'), { recursive: true });
      writeFileSync(join(home, '.local/share/opencode/auth.json'), JSON.stringify(logins));
      return home;
    };
    expect(off({ home: tempDir() })).toEqual(['opencode']);
    expect(off({ home: login({ anthropic: { type: 'api', key: 'k' } }) })).toEqual(['opencode']);
    expect(off({ home: login({ opencode: { type: 'api', key: 'k' } }) })).toBeUndefined();
    expect(off({ env: { OPENCODE_API_KEY: 'k' } })).toBeUndefined();
    expect(off({ env: { OPENCODE_AUTH_CONTENT: '{"opencode":{}}' } })).toBeUndefined();
    expect(off({ env: { OPENCODE_CONFIG_CONTENT: '{"provider":{"opencode":{"options":{"apiKey":"k"}}}}' } })).toBeUndefined();
  });
});

describe('opencode adapter: the reader', () => {
  it('reads a turn that ends well', () => {
    expect(read(recording('done.jsonl'), 0)).toEqual({
      outcome: {
        kind: 'exited', code: 0, message: 'scripted answer 1',
        claimed: { adapter: 'opencode', usage: { input: 60, output: 10, reasoning: 0, cache_read: 40, cache_write: 0 } },
      },
      shown: 'opencode started\nscripted answer 1\n',
      session: 'ses_d5305ebc9ffennzeqjiIO4eT0y',
    });
  });

  it('shows each tool with what it works on, and sums the usage of the steps', () => {
    const { outcome, shown, session } = read(recording('tools.jsonl'), 0);
    expect(shown).toBe(
      'opencode started\nReading the notes first.\n> read /work/job/notes.md\n> bash mkdir -p out && cp notes.md out/summary.md\n' +
        '> read /etc/hostname\n> bash exit 3\n> read /nonexistent/x (failed: File not found: /nonexistent/x)\nSummary written to out/summary.md.\n',
    );
    expect(outcome).toMatchObject({ kind: 'exited', message: 'Summary written to out/summary.md.', claimed: { usage: { input: 360, output: 60, cache_read: 240 } } });
    expect(session).toBe(SESSION);
    expect(read(recording('followup.jsonl'), 0).session).toBe(SESSION);
  });

  it('reads the same however the pipe cuts it', () => {
    for (const [name, code, errors] of [['tools', 0, ''], ['rate-limited', 1, recording('rate-limited.stderr.txt')]] as const) {
      const whole = read(recording(`${name}.jsonl`), code, errors);
      for (const size of [1, 7, 333]) expect(read(recording(`${name}.jsonl`), code, errors, size)).toEqual(whole);
    }
  });

  it('claims a cost only where the CLI knows one', () => {
    const step = (cost: number) => `{"type":"step_finish","sessionID":"ses_1","part":{"reason":"stop","cost":${cost},"tokens":{"input":1}}}\n`;
    expect(read(step(0.25) + step(0.5), 0).outcome.kind).toBe('exited');
    expect(read(step(0.25) + step(0.5), 0).outcome).toMatchObject({ claimed: { usage: { input: 2, cost_usd: 0.75 } } });
    expect(read(step(0), 0).outcome).toMatchObject({ claimed: { usage: { input: 1 } } });
  });

  it('tells a missing login from a crash: the events alone do not say it, the log does', () => {
    const { outcome, shown } = read(recording('not-logged-in.jsonl'), 1, recording('not-logged-in.stderr.txt'));
    expect(outcome).toMatchObject({ kind: 'crashed', reason: 'cli_not_logged_in', error: expect.stringContaining('No providers are available') });
    expect(shown).toContain('opencode: failed: ProviderNoProvidersError: No providers are available\n');
    expect(shown).not.toContain('chunk-');
    expect(read(recording('bad-key.jsonl'), 1).outcome).toMatchObject({ reason: 'cli_not_logged_in', error: 'Incorrect API key provided: x. (status 401)' });
  });

  it('tells a rate limit, and shows each time it tries again', () => {
    expect(read(recording('rate-limited.jsonl'), 1).outcome).toMatchObject({ kind: 'crashed', reason: 'provider_rate_limited', error: 'Rate limit reached for requests (status 429)' });
    const { outcome, shown } = read(recording('rate-limited.jsonl'), 1, recording('rate-limited.stderr.txt'));
    expect(outcome).toMatchObject({ kind: 'crashed', reason: 'provider_rate_limited' });
    expect(shown.match(/opencode: stream error: AI_APICallError: Rate limit reached for requests\n/g)).toHaveLength(6);
  });

  it('forgets a limit it got over: a later failure is not blamed on it', () => {
    const reader = make().reader();
    reader.stderr(recording('rate-limited.stderr.txt'));
    reader.stdout(recording('done.jsonl'));
    reader.stderr('panic\n');
    expect(reader.end(1)).toMatchObject({ kind: 'crashed', reason: 'agent_crashed', error: 'panic' });
  });

  it('does not take output cut in the middle of a line for a finished turn, and reads a last line with no end', () => {
    const whole = recording('tools.jsonl');
    const cut = read(whole.slice(0, -200), 137);
    expect(cut.outcome).toMatchObject({ kind: 'crashed', reason: 'agent_crashed' });
    expect(cut.session).toBe(SESSION);
    expect(read(whole.slice(0, -200), 0).outcome.kind).toBe('crashed');
    expect(read(whole.trimEnd(), 0).outcome).toEqual(read(whole, 0).outcome);
  });

  it('is not done after a step that calls tools, nor with an exit code that is not 0', () => {
    const toolStep = recording('tools.jsonl').split('\n').slice(0, 4).join('\n');
    expect(read(toolStep, 0).outcome).toMatchObject({ kind: 'crashed', error: 'opencode ended with code 0 and no finished turn' });
    expect(read(recording('done.jsonl'), 1).outcome).toMatchObject({ kind: 'crashed', reason: 'agent_crashed' });
  });

  it('says so when it ends with nothing said', () => {
    expect(read('', 3).outcome).toEqual({ kind: 'crashed', error: 'opencode ended with code 3 and no finished turn', reason: 'agent_crashed', claimed: { adapter: 'opencode' } });
  });

  it('shows the CLI\'s own words without their colours, and passes over events it does not know', () => {
    const { shown, outcome } = read('null\n[1]\n{"type":"new.thing"}\n{}\nplain words\n', 1, '\u001b[91m\u001b[1mError: \u001b[0mSession not found\n');
    expect(shown).toBe('Error: Session not found\nnull\nplain words\n');
    expect(outcome).toMatchObject({ kind: 'crashed', reason: 'agent_crashed', error: expect.stringContaining('Error: Session not found') });
  });
});

describe('opencode adapter: in a container', () => {
  const at = { home: '/job/home', address: 'http://127.0.0.1:9', token: 'run-token' };
  const turn = { instructions: 'x', session: null, tools: [ANY_COMMAND] };
  const withConfig = (config: unknown, more: Record<string, string> = {}) => make({ bin: '/opt/opencode', env: { OPENCODE_CONFIG_CONTENT: JSON.stringify(config), ...more } });

  it('is told of the local address and the run\'s token, and gets nothing else of the worker\'s', () => {
    const adapter = withConfig(
      {
        model: 'mine/m',
        mcp: { x: { headers: { a: 'real-mcp' } } },
        provider: { mine: { npm: '@ai-sdk/openai-compatible', options: { baseURL: 'https://p.example/v1', apiKey: '{env:MY_KEY}', headers: { b: 'real-header' } }, models: { m: { name: 'M', limit: { context: 9, output: 1 }, headers: { c: 'real-model' } } } } },
      },
      { MY_KEY: 'real', OTHER: 'real-too', OPENCODE_DISABLE_AUTOCOMPACT: '1' },
    );
    const contained = adapter.contained();
    if (typeof contained === 'string') throw new Error(contained);
    expect(contained).toMatchObject({ provider: 'https://p.example/v1', credential: 'real' });
    expect(contained.left).toEqual(['OTHER', ...['mcp', 'mine.options.headers', 'mine.m.headers'].map((name) => `OPENCODE_CONFIG_CONTENT: ${name}`)]);
    const inside = contained.inside(at);
    expect(inside.env()).toMatchObject({ HOME: '/job/home', OPENCODE_DISABLE_MODELS_FETCH: '1', OPENCODE_DISABLE_AUTOCOMPACT: '1' });
    expect(configOf(inside)).toMatchObject({
      model: 'mine/m',
      enabled_providers: ['mine'],
      provider: { mine: { npm: '@ai-sdk/openai-compatible', options: { baseURL: at.address, apiKey: 'run-token' }, models: { m: { name: 'M', limit: { context: 9, output: 1 } } } } },
    });
    expect(JSON.stringify([inside.env(), inside.command(turn)])).not.toMatch(/real|p\.example|\/home\/worker|\/opt\//);
  });

  it('says it cannot with a login of its own, a key that does not say where it goes, or two providers', () => {
    const provider = (options: Record<string, string>) => ({ options });
    expect(make().contained()).toMatch(/opencode uses a login of its own, which stays on this machine: give it/);
    expect(make({ env: { ANTHROPIC_API_KEY: 'k' } }).contained()).toMatch(/login of its own/);
    expect(withConfig({ provider: { a: provider({ baseURL: 'https://a.example' }) } }).contained()).toMatch(/login of its own/);
    expect(withConfig({ provider: { a: provider({ baseURL: 'https://a.example', apiKey: '{env:NOT_THERE}' }) } }).contained()).toMatch(/login of its own/);
    expect(withConfig({ provider: { a: provider({ baseURL: 'https://a.example', apiKey: '{file:~/key}' }) } }).contained()).toMatch(/login of its own/);
    expect(withConfig({ provider: { a: provider({ baseURL: 'a.example', apiKey: 'k' }) } }).contained()).toMatch(/not a URL/);
    const one = provider({ baseURL: 'https://a.example', apiKey: 'k' });
    expect(withConfig({ provider: { a: one, b: one } }).contained()).toMatch(/several providers.*keep one/);
  });
});

describe('opencode adapter: on the worker\'s machine', () => {
  it('forgets the session it is given through the CLI\'s own command, and nothing that is not a session', () => {
    const home = tempDir();
    const bin = join(home, 'fake-opencode.mjs');
    writeFileSync(bin, '#!/usr/bin/env node\nimport { appendFileSync } from "node:fs";\nappendFileSync(`${process.env.HOME}/calls`, `${process.argv.slice(2).join(" ")}\\n`);\n');
    chmodSync(bin, 0o755);
    const adapter = make({ home, bin });
    for (const other of ['../..', '--help', 'ses_1/../2', '']) adapter.forget(other, '/work');
    expect(existsSync(join(home, 'calls'))).toBe(false);
    adapter.forget(SESSION, join(home, 'gone'));
    adapter.forget(SESSION, home);
    expect(readFileSync(join(home, 'calls'), 'utf8')).toBe(`session delete ${SESSION}\n`.repeat(2));
    expect(() => make({ home, bin: '/nonexistent/opencode' }).forget(SESSION, home)).not.toThrow();
  });

  it('runs a turn and its follow-up on the same session', async () => {
    const home = tempDir();
    const bin = join(import.meta.dirname, 'fake-claude.mjs');
    chmodSync(bin, 0o755);
    const at = (name: string) => join(import.meta.dirname, `opencode-${name}.jsonl`);
    writeFileSync(join(home, 'fake-claude.json'), JSON.stringify({ first: { recording: at('tools'), out: 'one\n' }, followup: { recording: at('followup'), out: 'two\n' } }));
    const keys = new SeededRandom(3232);
    const queen = newKeyPair(keys);
    const job = JobSchema.parse({ ...agentJob(queen, keys), run: { kind: 'agent', instructions: 'Summarise', adapters: ['opencode'], model: 'mine/m' }, inputs: [], needs: { sandbox: 'host' } });
    const space = new DiskWorkspaces({ root: tempDir(), blobs: async () => utf8(''), random: systemRandom }).create(job.job_id) as DiskWorkspace;
    const runner = new HostRunner({ clock: systemClock, adapters: [make({ home, bin })], toolsFor: () => [ANY_COMMAND] });

    expect(await runner.run(job, space, () => undefined).outcome).toMatchObject({ kind: 'exited', code: 0 });
    const followup = { job_id: job.job_id, queen: queen.id, seq: 1, prev_result: 'a'.repeat(64), instructions: 'More', expires_at_ms: job.expires_at_ms };
    expect(await runner.run(job, space, () => undefined, followup).outcome).toMatchObject({ kind: 'exited', code: 0 });
    expect(space.readOut('summary.md')).toEqual(utf8('two\n'));

    const [one, two] = readFileSync(join(home, 'calls.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as { argv: string[]; stdin: string });
    expect(one!.argv).toContain('--model=mine/m');
    expect(one!.stdin).toContain('Summarise');
    expect(two!.argv).toContain(`--session=${SESSION}`);
    expect(two!.stdin).toBe('More');
  });
});
