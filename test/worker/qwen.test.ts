// The Qwen adapter against what the real CLI printed (qwen-*.jsonl beside this file), and the host
// runner driving a stand-in that replays it. No real CLI runs.
//
// The recordings are of @qwen-code/qwen-code 0.31.1 on 2026-12-25, with an empty home and no
// account, against a scripted provider on 127.0.0.1: the shape of the stream and the words of the
// CLI are real; the model's words, the provider's errors and the token counts are not. The job's
// folder was renamed in them. qwen-not-logged-in.jsonl had no provider at all. For
// qwen-rate-limited.* the CLI's waits between tries, more than ten minutes in all, were shortened.

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { QwenAdapter } from '../../src/worker/adapters/qwen.ts';
import { ANY_COMMAND, DiskWorkspaces, HostRunner, AGENT_NOTE, type DiskWorkspace } from '../../src/worker/index.ts';
import { JobSchema, utf8 } from '../../src/protocol/index.ts';
import { systemClock, systemRandom } from '../../src/runtime/index.ts';
import { agentJob, newKeyPair, SeededRandom } from '../../src/testkit/index.ts';

const FAKE_CLI = join(import.meta.dirname, 'fake-claude.mjs');
const recordingPath = (name: string): string => join(import.meta.dirname, `qwen-${name}`);
const recording = (name: string): string => readFileSync(recordingPath(name), 'utf8');
const SESSION = 'bf37240e-2ead-4c47-bf4a-e04cc2a84ba0';
const BANNER = '\u26a0 SAFE MODE \u2014 all customizations disabled (hooks, extensions, skills, MCP servers, QWEN.md). Restart without --safe-mode to resume normal operation.\n';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nectary-qwen-'));
  dirs.push(dir);
  return dir;
}

const adapter = new QwenAdapter({ home: '/home/worker' });
const turn = { instructions: '--help do it', session: null, tools: [ANY_COMMAND] };
const line = (event: object): string => `${JSON.stringify(event)}\n`;

function read(stdout: string, code: number, stderr = '', size = 1_000_000) {
  const reader = adapter.reader();
  let shown = stderr === '' ? '' : reader.stderr(stderr);
  for (let at = 0; at < stdout.length; at += size) shown += reader.stdout(stdout.slice(at, at + size));
  return { outcome: reader.end(code), shown, session: reader.session };
}

describe('qwen adapter: the command', () => {
  const FIRST = ['qwen', '--output-format', 'stream-json', '--approval-mode', 'yolo', '--safe-mode'];

  it('is one unattended turn, with a model and a session when there are', () => {
    expect(adapter.command(turn)).toEqual(FIRST);
    expect(adapter.command({ ...turn, model: 'm1' })).toEqual([...FIRST, '--model=m1']);
    expect(adapter.command({ ...turn, session: SESSION })).toEqual([...FIRST, `--resume=${SESSION}`]);
    expect(adapter.command({ ...turn, session: SESSION, model: 'm1' })).toEqual([...FIRST, '--model=m1', `--resume=${SESSION}`]);
    expect(new QwenAdapter({ home: '/h', bin: '/opt/qwen' }).command(turn)[0]).toBe('/opt/qwen');
  });

  it('names the interface of the key it is given, so that a login in the worker\'s settings does not win', () => {
    const argv = (env: Record<string, string>) => new QwenAdapter({ home: '/h', env }).command(turn);
    expect(argv({ OPENAI_API_KEY: 'k' })).toContain('--auth-type=openai');
    expect(argv({ OPENAI_API_KEY: 'k', OPENAI_WIRE_API: 'Responses' })).toContain('--auth-type=openai-responses');
    expect(argv({ OPENAI_API_KEY: 'k' }).join(' ')).not.toMatch(/=k\b/);
    expect(argv({ OPENAI_MODEL: 'm' }).join(' ')).not.toContain('--auth-type');
  });

  it('gives the instructions on stdin, with the worker\'s note only on the first turn', () => {
    expect(adapter.command(turn).join(' ')).not.toContain('do it');
    expect(adapter.stdin(turn)).toBe(`${AGENT_NOTE}\n\n--help do it`);
    expect(adapter.stdin({ ...turn, session: SESSION })).toBe('--help do it');
  });

  it('keeps a follow-up that opens with a slash from being a command of the CLI', () => {
    for (const instructions of ['/clear', ' \n/model other']) {
      const words = adapter.stdin({ ...turn, session: SESSION, instructions });
      expect(words).toMatch(/^The next instructions/);
      expect(words.endsWith(instructions)).toBe(true);
    }
    expect(adapter.stdin({ ...turn, session: SESSION, instructions: 'see /etc' })).toBe('see /etc');
  });

  it('refuses to run where the worker does not allow every command', () => {
    for (const tools of [undefined, [], ['Bash(make:*)'], ['run_shell_command(make)']]) {
      expect(() => adapter.command({ instructions: 'x', session: null, ...(tools === undefined ? {} : { tools }) })).toThrow(/qwen cannot be limited/);
    }
  });

  it('gives the CLI the worker\'s HOME and keeps its sessions there, whatever the env file says', () => {
    const env = new QwenAdapter({ home: '/home/worker', env: { HOME: '/x', QWEN_RUNTIME_DIR: '/x', MINE: '1' } }).env();
    expect(env).toMatchObject({ HOME: '/home/worker', QWEN_RUNTIME_DIR: '/home/worker/.qwen', MINE: '1', QWEN_CODE_DISABLE_CRON: '1' });
    // With it a rate limit would hold the job until its wall time.
    expect(env).not.toHaveProperty('QWEN_CODE_UNATTENDED_RETRY');
  });
});

describe('qwen adapter: the reader', () => {
  it('reads a done turn that calls tools, the same however the pipe cuts it', () => {
    const whole = read(recording('done.jsonl'), 0, BANNER);
    expect(whole.shown).toBe(
      'qwen 0.31.1 started (qwen3-coder-plus)\n' +
        'I will read the notes first.\n' +
        '> read_file /job/work/notes.md\n' +
        '> run_shell_command mkdir -p out && echo "Six minutes on the big machine." > out/summary.md\n' +
        'Summary written to out/summary.md.\n',
    );
    expect(whole.session).toBe(SESSION);
    expect(whole.outcome).toEqual({
      kind: 'exited',
      code: 0,
      message: 'Summary written to out/summary.md.',
      claimed: {
        adapter: 'qwen',
        cli_version: '0.31.1',
        model: 'qwen3-coder-plus',
        usage: { input_tokens: 3600, output_tokens: 90, cache_read_input_tokens: 3000, total_tokens: 3690, duration_api_ms: expect.any(Number), turns: 3 },
      },
    });
    for (const size of [1, 7, 64, 333]) expect(read(recording('done.jsonl'), 0, BANNER, size)).toEqual(whole);
    // The last line without its end.
    expect(read(recording('done.jsonl').trimEnd(), 0, BANNER)).toEqual(whole);
  });

  it('does not call done a turn whose output was cut in the middle of a line', () => {
    const { outcome, session } = read(recording('done.jsonl').trimEnd().slice(0, -200), 0);
    expect(session).toBe(SESSION);
    expect(outcome).toMatchObject({ kind: 'crashed', reason: 'agent_crashed' });
  });

  it('tells a missing login, and gives no session to continue', () => {
    const { outcome, session, shown } = read(recording('not-logged-in.jsonl'), 1, BANNER);
    expect(outcome).toMatchObject({ kind: 'crashed', reason: 'cli_not_logged_in', error: expect.stringMatching(/^No auth type is selected/) });
    expect(session).toBeNull();
    expect(shown).toMatch(/^qwen: No auth type is selected/);
  });

  it('tells a key the provider refuses, once', () => {
    const { outcome, shown } = read(recording('bad-key.jsonl'), 1);
    expect(outcome).toMatchObject({ kind: 'crashed', reason: 'cli_not_logged_in', error: '[API Error: 401 Incorrect API key provided.]' });
    expect(shown.match(/API Error/g)).toHaveLength(1);
  });

  it('tells a used-up quota, and a rate limit, whether it gave up or was still trying', () => {
    expect(read(recording('quota.jsonl'), 1).outcome).toMatchObject({ kind: 'crashed', reason: 'provider_rate_limited', error: expect.stringMatching(/^Quota exhausted/) });
    const [stdout, stderr] = [recording('rate-limited.jsonl'), recording('rate-limited.stderr.txt')];
    const limited = read(stdout, 1, stderr);
    expect(limited.outcome).toMatchObject({ kind: 'crashed', reason: 'provider_rate_limited', error: expect.stringMatching(/^\[API Error: 429/) });
    // Ended before its last try: only stderr says why.
    expect(read(stdout.split('\n').slice(0, 9).join('\n'), 1, stderr).outcome).toMatchObject({ kind: 'crashed', reason: 'provider_rate_limited' });
    expect(limited.shown).toContain('Retrying in');
  });

  it('forgets a limit it got over: a later failure is not blamed on it', () => {
    const reader = adapter.reader();
    reader.stderr('Retrying in 3s (attempt 2/7): HTTP 429: Rate limit reached for requests\n');
    reader.stdout(line({ type: 'assistant', message: { content: [{ type: 'text', text: 'Working' }] } }));
    reader.stderr('panic\n');
    expect(reader.end(1)).toMatchObject({ reason: 'agent_crashed', error: 'panic' });
  });

  it('says how it ended when nothing was said', () => {
    for (const stderr of ['', BANNER]) {
      expect(read('', 1, stderr)).toMatchObject({ shown: '', outcome: { kind: 'crashed', reason: 'agent_crashed', error: 'qwen ended with code 1 and no finished turn' } });
    }
    expect(read('', 0).outcome).toMatchObject({ kind: 'crashed' });
    expect(read(recording('done.jsonl'), 55).outcome).toMatchObject({ kind: 'crashed', error: 'qwen ended with code 55 and no finished turn' });
  });

  it('shows what is not an event as it is, and passes over events it does not know', () => {
    const { shown, outcome } = read('null\n"text"\n[1]\n{"type":"new.thing"}\n{}\nplain words\n', 1);
    expect(shown).toContain('plain words\n');
    expect(outcome).toMatchObject({ kind: 'crashed' });
  });

  it('does not take a subagent\'s words for the last message, and says when an answer was cut short', () => {
    const said = (text: string, parent: string | null) => line({ type: 'assistant', parent_tool_use_id: parent, message: { content: [{ type: 'text', text }] } });
    const end = line({ type: 'result', subtype: 'success', is_error: false, terminal_reason: 'max_tokens', result: '' });
    const { shown, outcome } = read(said('Mine', null) + said('Of another', 'call_1') + end, 0);
    expect(outcome).toMatchObject({ kind: 'exited', message: 'Mine' });
    expect(shown).toBe('Mine\nOf another\nqwen: ended early: max_tokens\n');
  });
});

describe('qwen adapter: in a container', () => {
  const OWN = { OPENAI_API_KEY: 'real', OPENAI_BASE_URL: 'https://q.example/v1', OPENAI_MODEL: 'm', OTHER: 'real-too' };

  it('is told of the local address and the run\'s token, and gets nothing else of the worker\'s', () => {
    const contained = new QwenAdapter({ home: '/home/worker', bin: '/opt/qwen', env: OWN }).contained();
    if (typeof contained === 'string') throw new Error(contained);
    expect(contained).toMatchObject({ provider: 'https://q.example/v1', credential: 'real', left: ['OTHER'] });
    const inside = contained.inside({ home: '/job/home', address: 'http://127.0.0.1:9', token: 'run-token' });
    expect(inside.env()).toMatchObject({ HOME: '/job/home', OPENAI_API_KEY: 'run-token', OPENAI_BASE_URL: 'http://127.0.0.1:9', OPENAI_MODEL: 'm' });
    expect(inside.command(turn)).toContain('--auth-type=openai');
    expect(JSON.stringify([inside.env(), inside.command(turn)])).not.toMatch(/real|\/home\/worker|\/opt\//);
  });

  it('says it cannot with a login of its own, or a key and no address', () => {
    const partial: Array<Record<string, string>> = [{}, { OPENAI_API_KEY: 'real' }, { OPENAI_BASE_URL: 'https://q.example/v1' }];
    for (const env of partial) {
      const why = new QwenAdapter({ home: '/home/worker', env }).contained();
      expect(why).toMatch(/login of its own, which stays on this machine.*--qwen-env/);
      expect(why).not.toContain('real');
    }
    expect(new QwenAdapter({ home: '/home/worker', env: { ...OWN, OPENAI_WIRE_API: 'responses' } }).contained()).toMatch(/OPENAI_WIRE_API=responses/);
  });
});

describe('qwen adapter: its sessions', () => {
  it('forgets the session it is given with all its files, and no other, and may be told twice', () => {
    // Where the temporary folder is itself behind a link, as on a Mac, the real path is another.
    const [home, root] = [tempDir(), realpathSync(tempDir())];
    const cwd = join(root, 'work');
    mkdirSync(join(root, 'real.work'));
    symlinkSync(join(root, 'real.work'), cwd);
    const other = SESSION.replace(/.$/, (last) => (last === '0' ? '1' : '0'));
    const place = (dir: string, name: string) => join(home, '.qwen/projects', dir.replace(/[^A-Za-z0-9]/g, '-'), 'chats', name);
    const mine = [place(cwd, `${SESSION}.jsonl`), place(cwd, `${SESSION}.title.json`), place(join(root, 'real.work'), `${SESSION}.jsonl`)];
    const others = [place(cwd, `${other}.jsonl`), place('/elsewhere', `${SESSION}.jsonl`)];
    for (const path of [...mine, ...others]) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, '{}');
    }
    const own = new QwenAdapter({ home });
    for (const bad of ['', '..', '../..', '*']) own.forget(bad, cwd);
    expect([...mine, ...others].every((path) => existsSync(path))).toBe(true);
    for (let time = 0; time < 2; time++) {
      own.forget(SESSION, cwd);
      expect(mine.map((path) => existsSync(path))).toEqual([false, false, false]);
      expect(others.map((path) => existsSync(path))).toEqual([true, true]);
    }
    expect(() => new QwenAdapter({ home: tempDir() }).forget(SESSION, '/gone')).not.toThrow();
  });

  it('runs a turn and its follow-up on the same session', async () => {
    const home = tempDir();
    chmodSync(FAKE_CLI, 0o755);
    writeFileSync(join(home, 'fake-claude.json'), JSON.stringify({ first: { recording: recordingPath('done.jsonl'), out: 'one\n' } }));
    const keys = new SeededRandom(3232);
    const queen = newKeyPair(keys);
    const job = JobSchema.parse({ ...agentJob(queen, keys), run: { kind: 'agent', instructions: 'Summarise', adapters: ['qwen'] }, inputs: [], needs: { sandbox: 'host' } });
    const space = new DiskWorkspaces({ root: tempDir(), blobs: async () => utf8(''), random: systemRandom }).create(job.job_id) as DiskWorkspace;
    const runner = new HostRunner({ clock: systemClock, adapters: [new QwenAdapter({ home, bin: FAKE_CLI })], toolsFor: () => [ANY_COMMAND] });
    expect(await runner.run(job, space, () => undefined).outcome).toMatchObject({ kind: 'exited', code: 0 });
    expect(space.readOut('summary.md')).toEqual(utf8('one\n'));
    const followup = { job_id: job.job_id, queen: queen.id, seq: 1, prev_result: 'a'.repeat(64), instructions: 'More', expires_at_ms: job.expires_at_ms };
    expect(await runner.run(job, space, () => undefined, followup).outcome).toMatchObject({ kind: 'exited', code: 0 });

    const [one, two] = readFileSync(join(home, 'calls.jsonl'), 'utf8').trim().split('\n').map((call) => JSON.parse(call) as { argv: string[]; stdin: string });
    expect(one).toMatchObject({ stdin: `${AGENT_NOTE}\n\nSummarise` });
    expect(one!.argv.join(' ')).not.toContain('--resume');
    expect(two).toMatchObject({ stdin: 'More' });
    expect(two!.argv).toContain(`--resume=${SESSION}`);
  });
});
