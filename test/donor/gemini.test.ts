// The Gemini adapter against what the real CLI printed. No real CLI runs.
//
// The gemini-* files beside this one are the output of @google/gemini-cli 0.74.1 on 2026-12-25, run
// with an empty home and no account. For all but the missing login a scripted provider on 127.0.0.1
// answered it: the shape of the stream and the CLI's words are real; the model's words and the token
// counts are not. The paths were changed.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GeminiAdapter } from '../../src/donor/adapters/gemini.ts';
import { ANY_COMMAND, WORKER_NOTE } from '../../src/donor/index.ts';

const recording = (name: string): string => readFileSync(join(import.meta.dirname, `gemini-${name}`), 'utf8');
const SESSION = '57ac2a07-6e37-43cf-b4a8-8d8706264251';
const HOME = '/home/donor';
const adapter = new GeminiAdapter({ home: HOME });
const turn = { instructions: 'do it', session: null, tools: [ANY_COMMAND] };
const line = (event: unknown): string => `${JSON.stringify(event)}\n`;

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nectary-gemini-'));
  dirs.push(dir);
  return dir;
}

function read(stdout: string, code: number, stderr = '', size = 1_000_000) {
  const reader = adapter.reader();
  let shown = stderr === '' ? '' : reader.stderr(stderr);
  for (let at = 0; at < stdout.length; at += size) shown += reader.stdout(stdout.slice(at, at + size));
  return { outcome: reader.end(code), shown, session: reader.session };
}

describe('gemini adapter: the command', () => {
  const FIRST = [
    'gemini', '--output-format=stream-json', '--approval-mode=yolo', '--skip-trust',
    '--extensions=none', '--allowed-mcp-server-names=nectary-none',
  ];

  it('is the same for a first turn and a follow-up, with the model and the session when there are', () => {
    expect(adapter.command(turn)).toEqual(FIRST);
    expect(adapter.command({ ...turn, model: 'gemini-2.5-pro' })).toEqual([...FIRST, '--model=gemini-2.5-pro']);
    expect(adapter.command({ ...turn, session: SESSION })).toEqual([...FIRST, `--resume=${SESSION}`]);
    expect(adapter.command({ ...turn, session: SESSION, model: 'm' })).toEqual([...FIRST, '--model=m', `--resume=${SESSION}`]);
    expect(new GeminiAdapter({ home: HOME, bin: '/opt/gemini' }).command(turn)[0]).toBe('/opt/gemini');
  });

  it('never has the instructions, which go on stdin with the worker\'s note on the first turn only', () => {
    const asked = { ...turn, instructions: '--help do it' };
    for (const given of [asked, { ...asked, session: SESSION }]) expect(adapter.command(given).join(' ')).not.toContain('do it');
    expect(adapter.stdin(asked)).toBe(`${WORKER_NOTE}\n\n--help do it`);
    expect(adapter.stdin({ ...asked, session: SESSION })).toBe('--help do it');
  });

  it('gives a follow-up that begins with a slash as text, not as a command of the CLI', () => {
    expect(adapter.stdin({ ...turn, instructions: '/init', session: SESSION })).toBe('\n/init');
  });

  it('refuses to run where the donor does not allow every command', () => {
    for (const tools of [undefined, [], ['Bash(make:*)']]) {
      expect(() => adapter.command({ instructions: 'x', session: null, tools })).toThrow(/gemini cannot be limited/);
    }
  });
});

describe('gemini adapter: the environment', () => {
  it('has the donor\'s HOME, nobody to ask and no second container, whatever the env file says', () => {
    const env = new GeminiAdapter({ home: HOME, env: { HOME: '/other', GEMINI_SANDBOX: 'docker', GEMINI_MODEL: 'm' } }).env();
    expect(env).toEqual({ HOME, GEMINI_SANDBOX: 'false', GEMINI_MODEL: 'm', NO_BROWSER: 'true', NO_COLOR: '1' });
  });

  it('says that a key is to be used when there is one, and leaves the login alone when there is none', () => {
    expect(new GeminiAdapter({ home: HOME, env: { GEMINI_API_KEY: 'k' } }).env()).toMatchObject({ GEMINI_API_KEY: 'k', GEMINI_CLI_AUTH_OVERRIDE: 'gemini-api-key' });
    expect(adapter.env()).not.toHaveProperty('GEMINI_CLI_AUTH_OVERRIDE');
  });
});

describe('gemini adapter: in a container', () => {
  const at = { home: '/job/home', address: 'http://127.0.0.1:9', token: 'run-token' };
  const contained = (env: Record<string, string>) => {
    const how = new GeminiAdapter({ home: HOME, bin: '/opt/gemini', env }).contained();
    if (typeof how === 'string') throw new Error(how);
    return how;
  };

  it('with a key, is told of the local address and the run\'s token, and gets nothing else of the donor\'s', () => {
    const how = contained({ GEMINI_API_KEY: 'real', GOOGLE_GEMINI_BASE_URL: 'https://p.example/g', GEMINI_MODEL: 'm', GEMINI_CLI_HOME: HOME, OTHER: 'real-too' });
    expect(how).toMatchObject({ provider: 'https://p.example/g', credential: 'real', left: ['GEMINI_CLI_HOME', 'OTHER'] });
    const inside = how.inside(at);
    expect(inside.env()).toMatchObject({
      HOME: at.home, GEMINI_API_KEY: at.token, GOOGLE_GEMINI_BASE_URL: at.address, GEMINI_CLI_AUTH_OVERRIDE: 'gemini-api-key', GEMINI_MODEL: 'm',
    });
    expect(JSON.stringify([inside.env(), inside.command(turn)])).not.toMatch(/real|\/home\/donor|\/opt\/|p\.example/);
  });

  it('goes to Google when the donor names no base URL', () => {
    expect(contained({ GEMINI_API_KEY: 'real' }).provider).toBe('https://generativelanguage.googleapis.com');
  });

  it('without a key, says why it cannot', () => {
    const without: Array<Record<string, string>> = [{}, { GEMINI_API_KEY: '' }, { GOOGLE_API_KEY: 'vertex' }];
    for (const env of without) {
      expect(new GeminiAdapter({ home: HOME, env }).contained()).toMatch(/login of its own.*GEMINI_API_KEY/);
    }
  });
});

describe('gemini adapter: the reader', () => {
  it('reads a turn that ends well', () => {
    const { outcome, shown, session } = read(recording('done.jsonl'), 0);
    expect(shown).toBe('gemini started (gemini-2.5-flash)\nSummary written to out/summary.md.\n');
    expect(session).toBe(SESSION);
    expect(outcome).toEqual({
      kind: 'exited',
      code: 0,
      message: 'Summary written to out/summary.md.',
      claimed: {
        adapter: 'gemini',
        model: 'gemini-2.5-flash',
        usage: { total_tokens: 110, input_tokens: 100, output_tokens: 10, cached: 0, input: 100, duration_ms: 208, tool_calls: 0 },
      },
    });
  });

  it('shows each tool on a line of its own, and takes as message only what was said after the last', () => {
    const { outcome, shown } = read(recording('tools.jsonl'), 0);
    expect(shown.split('\n')).toEqual([
      'gemini started (gemini-2.5-flash)',
      'I will read the notes.',
      '> run_shell_command mkdir -p out && cat notes.md > out/summary.md',
      '> read_file notes.md',
      '> read_file nothing.md',
      'Summary written to out/summary.md.',
      '',
    ]);
    expect(outcome).toMatchObject({ kind: 'exited', message: 'Summary written to out/summary.md.', claimed: { usage: { tool_calls: 3 } } });
  });

  it('reads the same however the pipe cuts it, and without the last line end', () => {
    for (const name of ['done.jsonl', 'tools.jsonl', 'rate-limited.jsonl']) {
      const whole = read(recording(name), 0);
      for (const size of [1, 7, 64, 333]) expect(read(recording(name), 0, '', size)).toEqual(whole);
      expect(read(recording(name).trimEnd(), 0).outcome).toEqual(whole.outcome);
    }
  });

  it('does not take for done a turn whose output was cut in the middle of a line', () => {
    const { outcome, session } = read(recording('done.jsonl').slice(0, -150), 0);
    expect(outcome).toMatchObject({ kind: 'crashed', reason: 'agent_crashed' });
    expect(session).toBe(SESSION);
  });

  it('claims the model that did the work, not the one asked for', () => {
    const used = { small: { total_tokens: 5 }, large: { total_tokens: 50 }, idle: { total_tokens: 0 } };
    const { outcome } = read(line({ type: 'init', session_id: SESSION, model: 'auto' }) + line({ type: 'result', status: 'success', stats: { models: used } }), 0);
    expect(outcome).toMatchObject({ claimed: { model: 'large' } });
  });

  it('tells a missing login, by its words and by its code', () => {
    const { outcome, session } = read('', 41, recording('not-logged-in.txt'));
    expect(outcome).toMatchObject({ kind: 'crashed', reason: 'cli_not_logged_in', error: expect.stringMatching(/^Please set an Auth method/) });
    expect(session).toBeNull();
    expect(read('', 1, recording('not-logged-in.txt')).outcome).toMatchObject({ reason: 'cli_not_logged_in' });
    for (const code of [41, 145]) expect(read('', code, 'words of another version\n').outcome).toMatchObject({ reason: 'cli_not_logged_in' });
  });

  it('tells a rate limit, by its words and by its code', () => {
    const { outcome, shown } = read(recording('rate-limited.jsonl'), 173);
    expect(outcome).toMatchObject({ kind: 'crashed', reason: 'provider_rate_limited', error: expect.stringContaining('exhausted your daily quota') });
    expect(shown).toContain('gemini: [API Error: You have exhausted your daily quota');
    expect(read(recording('rate-limited.jsonl'), 1).outcome).toMatchObject({ reason: 'provider_rate_limited' });
    expect(read('', 173, 'words of another version\n').outcome).toMatchObject({ reason: 'provider_rate_limited' });
  });

  it('does not blame a limit it got over for a failure that came after', () => {
    const failed = line({ type: 'result', status: 'error', error: { type: 'Error', message: '[API Error: An internal error has occurred.]' } });
    expect(read(failed, 244, 'Attempt 1 failed with status 429. Retrying with backoff...\n').outcome).toMatchObject({
      reason: 'agent_crashed',
      error: '[API Error: An internal error has occurred.]',
    });
  });

  it('takes for failed an empty answer of the model, which ends with code 0', () => {
    const message = 'The model returned an empty response with no text or thoughts.';
    const { outcome } = read(line({ type: 'error', severity: 'error', message }) + line({ type: 'result', status: 'error', stats: {} }), 0);
    expect(outcome).toMatchObject({ kind: 'crashed', reason: 'agent_crashed', error: message });
  });

  it('goes on after a warning', () => {
    const { outcome, shown } = read(line({ type: 'error', severity: 'warning', message: 'Loop detected' }) + line({ type: 'result', status: 'success' }), 0);
    expect(shown).toBe('gemini: Loop detected\n');
    expect(outcome).toMatchObject({ kind: 'exited' });
  });

  it('says the code when it ended with one and said nothing but what it says at every start', () => {
    const nothing = { kind: 'crashed', reason: 'agent_crashed', error: 'gemini ended with code 7 and no finished turn' };
    expect(read('', 7).outcome).toMatchObject(nothing);
    const notices = 'YOLO mode is enabled. All tool calls will be automatically approved.\nRipgrep is not available. Falling back to GrepTool.\n';
    expect(read('', 7, notices).outcome).toMatchObject(nothing);
    expect(read('', 7, `${notices}panic\n`).outcome).toMatchObject({ error: 'panic' });
  });

  it('reads what is not an event as the CLI\'s own words, and passes over events it does not know', () => {
    const { shown, outcome } = read('null\n"text"\n[1]\n{"type":"new.thing"}\n{}\nplain words\n', 1);
    expect(shown).toContain('plain words\n');
    expect(outcome).toMatchObject({ kind: 'crashed' });
  });
});

describe('gemini adapter: forget', () => {
  // As the CLI lays them out: the file's name has only the first 8 characters of the session.
  const OTHER = SESSION.replace(/.$/, '0');
  function keep(home: string, session: string, n: number): string[] {
    const project = join(home, '.gemini', 'tmp', 'work');
    const files = [
      join(project, 'chats', `session-2026-12-25T11-3${n}-${session.slice(0, 8)}.jsonl`),
      join(project, 'chats', session, `agent-${n}.jsonl`),
      join(project, 'logs', `session-${session}.jsonl`),
      join(project, 'tool-outputs', `session-${session}`, 'out.txt'),
      join(project, 'tool-outputs', `session-agent-${n}`, 'out.txt'),
      join(project, session, 'plans', 'plan.md'),
    ];
    for (const file of files) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, line({ sessionId: session, kind: 'main' }));
    }
    return files;
  }

  it('deletes all it kept of the session it is given, and nothing of another, twice over', () => {
    const home = tempDir();
    const [mine, others] = [keep(home, SESSION, 1), keep(home, OTHER, 2)];
    const gemini = new GeminiAdapter({ home });
    for (const odd of ['../..', '', '.', 'latest']) gemini.forget(odd);
    expect([...mine, ...others].every((file) => existsSync(file))).toBe(true);
    for (let time = 0; time < 2; time += 1) gemini.forget(SESSION);
    expect(mine.filter((file) => existsSync(file))).toEqual([]);
    expect(others.every((file) => existsSync(file))).toBe(true);
    expect(() => new GeminiAdapter({ home: tempDir() }).forget(SESSION)).not.toThrow();
  });

  it('looks where the donor told the CLI to live', () => {
    const elsewhere = tempDir();
    const files = keep(elsewhere, SESSION, 1);
    new GeminiAdapter({ home: tempDir(), env: { GEMINI_CLI_HOME: elsewhere } }).forget(SESSION);
    expect(files.filter((file) => existsSync(file))).toEqual([]);
  });
});
