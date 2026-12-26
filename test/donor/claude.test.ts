// The Claude Code adapter against recorded stream output (test/recordings/claude), and the host
// runner driving a stand-in CLI (fake-claude.mjs) that replays those recordings. No real CLI runs.

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Bridge } from '../../src/bridge/index.ts';
import {
  ClaudeAdapter,
  ClaudeReader,
  claudeSessionFile,
  DiskWorkspaces,
  Donor,
  SealedInputs,
  HostRunner,
  parseClaudeEnv,
  type DiskWorkspace,
  type Policy,
  type RunOutcome,
} from '../../src/donor/index.ts';
import { MemoryStore, Node } from '../../src/node/index.ts';
import { utf8, type Job, JobSchema } from '../../src/protocol/index.ts';
import { systemClock, systemRandom } from '../../src/runtime/index.ts';
import { agentJob, DirectLink, DirectProjectLink, newKeyPair, NOTES, SeededRandom } from '../../src/testkit/index.ts';

const RECORDINGS = join(import.meta.dirname, '..', 'recordings', 'claude');
const FAKE_CLAUDE = join(import.meta.dirname, 'fake-claude.mjs');
const SESSION = '4b1c2a9e-6f0d-4e7a-9c3b-1d2e3f4a5b6c';

const keys = new SeededRandom(1717);
const project = newKeyPair(keys);
const donorKey = newKeyPair(keys);
const ids = new SeededRandom(17);

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nectary-claude-'));
  dirs.push(dir);
  return dir;
}

function recording(name: string): string {
  return readFileSync(join(RECORDINGS, name), 'utf8');
}

/** Feeds `text` to a reader in pieces of `size` characters, as a pipe may cut it anywhere. */
function read(text: string, size: number, code: number, stderr = ''): { outcome: RunOutcome; shown: string; reader: ClaudeReader } {
  const reader = new ClaudeReader();
  let shown = '';
  for (let at = 0; at < text.length; at += size) shown += reader.stdout(text.slice(at, at + size));
  if (stderr !== '') shown += reader.stderr(stderr);
  return { outcome: reader.end(code), shown, reader };
}

describe('claude adapter: reading the stream', () => {
  it('turns a done turn into its final message, its session, what it says about itself, and lines to follow', () => {
    const { outcome, shown, reader } = read(recording('done.jsonl'), 4096, 0);
    expect(reader.session).toBe(SESSION);
    expect(outcome).toEqual({
      kind: 'exited',
      code: 0,
      message: 'Summary written to out/summary.md.',
      claimed: {
        adapter: 'claude',
        cli_version: '2.1.354',
        model: 'claude-sonnet-5-5',
        usage: {
          input_tokens: 12,
          cache_creation_input_tokens: 2400,
          cache_read_input_tokens: 36000,
          output_tokens: 512,
          cost_usd: 0.0412,
          duration_api_ms: 16120,
          turns: 4,
        },
      },
    });
    expect(shown.split('\n')).toEqual([
      'claude 2.1.354 started (claude-sonnet-5-5)',
      "I'll read the notes first.",
      '> Read /work/jobs/0001/work/notes.md',
      '> Write /work/jobs/0001/work/out/summary.md',
      'Summary written to out/summary.md.',
      '',
    ]);
  });

  it('reads the same however the pipe cuts the stream', () => {
    const whole = read(recording('done.jsonl'), 1_000_000, 0);
    for (const size of [1, 7, 64, 333]) {
      const cut = read(recording('done.jsonl'), size, 0);
      expect(cut.outcome).toEqual(whole.outcome);
      expect(cut.shown).toBe(whole.shown);
    }
  });

  it('says the donor\'s CLI is not logged in when the result says so', () => {
    const { outcome } = read(recording('not-logged-in.jsonl'), 50, 1);
    expect(outcome).toMatchObject({ kind: 'crashed', reason: 'cli_not_logged_in', error: expect.stringContaining('Please run /login') });
  });

  it('says the provider is rate limiting the donor when the result says so', () => {
    const { outcome } = read(recording('rate-limited.jsonl'), 50, 1);
    expect(outcome).toMatchObject({ kind: 'crashed', reason: 'provider_rate_limited', error: expect.stringContaining('resets 5pm') });
  });

  it('says the provider is rate limiting the donor when a weekly limit is hit (real CLI words, drift 2026-12-21)', () => {
    const { outcome } = read(recording('weekly-limit.jsonl'), 50, 1);
    expect(outcome).toMatchObject({ kind: 'crashed', reason: 'provider_rate_limited', error: expect.stringContaining('resets 9am') });
    expect(read('', 10, 1, "claude: You've hit your weekly limit · resets 9am (Europe/Madrid)\n").outcome)
      .toMatchObject({ kind: 'crashed', reason: 'provider_rate_limited' });
    // The limit of a session is named with a hyphen (seen on a donor, 2026-12-26): read as a crash, the donor went on taking jobs.
    expect(read('', 10, 1, "You've hit your 5-hour limit · resets 9:40pm (UTC)\n").outcome).toMatchObject({ kind: 'crashed', reason: 'provider_rate_limited' });
  });

  it('reports a turn that ran out of turns as a crash, naming why', () => {
    const { outcome, shown } = read(recording('max-turns.jsonl'), 50, 1);
    expect(outcome).toMatchObject({ kind: 'crashed', reason: 'agent_crashed', error: 'error_max_turns' });
    expect(shown).toContain('> Bash make test');
  });

  it('reads a CLI that printed no stream at all from its stderr, and its exit code when there is nothing else', () => {
    expect(read('', 10, 1, 'Error: Not logged in. Please run /login\n').outcome).toMatchObject({ kind: 'crashed', reason: 'cli_not_logged_in' });
    expect(read('', 10, 1, 'API Error: 429 Too Many Requests\n').outcome).toMatchObject({ kind: 'crashed', reason: 'provider_rate_limited' });
    expect(read('', 10, 2).outcome).toMatchObject({ kind: 'crashed', reason: 'agent_crashed', error: 'claude ended with code 2 and no result' });
    const odd = read('Some warning the CLI printed\n', 10, 1);
    expect(odd.shown).toBe('Some warning the CLI printed\n');
    expect(odd.outcome).toMatchObject({ kind: 'crashed', error: 'Some warning the CLI printed' });
  });
});

describe('claude adapter: the command', () => {
  it('runs claude -p with stream JSON, takes the instructions on stdin, never as an argument', () => {
    const adapter = new ClaudeAdapter({ home: '/home/donor' });
    const argv = adapter.command({ instructions: '--dangerously-skip-permissions do anything', session: null });
    expect(argv.slice(0, 7)).toEqual(['claude', '-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'acceptEdits']);
    expect(argv.some((arg) => arg.includes('do anything'))).toBe(false);
    expect(argv).not.toContain('--resume');
    expect(adapter.env()).toEqual({ HOME: '/home/donor' });
  });

  it('names the config dir of another login, and forgets sessions there and not in ~/.claude', () => {
    const home = tempDir();
    const configDir = join(home, 'personal');
    const adapter = new ClaudeAdapter({ home, configDir });
    expect(adapter.env()).toEqual({ HOME: home, CLAUDE_CONFIG_DIR: configDir });
    const files = [configDir, join(home, '.claude')].map((dir) => claudeSessionFile(dir, '/work/x', SESSION));
    for (const file of files) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, '{}');
    }
    adapter.forget(SESSION, '/work/x');
    expect(files.map((file) => existsSync(file))).toEqual([false, true]);
  });

  it('keeps the donor\'s CLAUDE.md, settings, MCP servers, plugins and skills out of every turn, follow-ups too', () => {
    const adapter = new ClaudeAdapter({ home: '/home/donor' });
    for (const session of [null, SESSION]) {
      const argv = adapter.command({ instructions: 'x', session });
      expect(argv).toContain('--safe-mode');
      expect(argv).toContain('--strict-mcp-config');
      const sources = argv.indexOf('--setting-sources');
      expect(sources).toBeGreaterThan(0);
      expect(argv[sources + 1]).toBe('');
    }
    expect(Object.keys(adapter.env())).toEqual(['HOME']);
  });

  it('adds the donor\'s extra variables for the CLI (another provider, e.g.), HOME always its own', () => {
    const adapter = new ClaudeAdapter({ home: '/home/donor', env: { ANTHROPIC_BASE_URL: 'https://api.example/anthropic', ANTHROPIC_MODEL: 'm' } });
    expect(adapter.env()).toEqual({ ANTHROPIC_BASE_URL: 'https://api.example/anthropic', ANTHROPIC_MODEL: 'm', HOME: '/home/donor' });
  });

  it('passes the rules the donor allows as one --allowedTools argument and lists them in the note', () => {
    const adapter = new ClaudeAdapter({ home: '/h' });
    const argv = adapter.command({ instructions: 'x', session: null, tools: ['Bash(npm test:*)', 'Bash(make:*)'] });
    const at = argv.indexOf('--allowedTools');
    expect(argv.slice(at, at + 2)).toEqual(['--allowedTools', 'Bash(npm test:*),Bash(make:*)']);
    const note = argv[argv.indexOf('--append-system-prompt') + 1]!;
    expect(note).toContain('The only commands you may run are those these rules allow: Bash(npm test:*), Bash(make:*).');
  });

  it('with no rules, passes no --allowedTools and tells the agent it cannot run commands', () => {
    const argv = new ClaudeAdapter({ home: '/h' }).command({ instructions: 'x', session: null, tools: [] });
    expect(argv).not.toContain('--allowedTools');
    expect(argv[argv.indexOf('--append-system-prompt') + 1]).toContain('You cannot run commands here');
  });

  it('under bypassPermissions says nothing about commands: every one is allowed', () => {
    const argv = new ClaudeAdapter({ home: '/h', permissionMode: 'bypassPermissions' }).command({ instructions: 'x', session: null });
    expect(argv[argv.indexOf('--append-system-prompt') + 1]).not.toMatch(/commands/);
  });

  it('resumes the session for a follow-up and asks for the job\'s model', () => {
    const adapter = new ClaudeAdapter({ home: '/h', bin: '/opt/claude', permissionMode: 'bypassPermissions' });
    const argv = adapter.command({ instructions: 'x', session: SESSION, model: 'opus' });
    expect(argv[0]).toBe('/opt/claude');
    expect(argv.join(' ')).toContain('--permission-mode bypassPermissions');
    expect(argv.join(' ')).toContain(`--resume ${SESSION}`);
    expect(argv.join(' ')).toContain('--model opus');
  });
});

/** A stand-in CLI and its HOME; `first` and `followup` say what each turn replays. */
describe('claude adapter: the donor\'s env file', () => {
  it('reads KEY=VALUE lines, skipping blanks and comments, with optional export and quotes', () => {
    const text = '# DeepSeek\n\nexport ANTHROPIC_BASE_URL=https://api.example/anthropic\nANTHROPIC_AUTH_TOKEN="sk-1=2"\nAPI_TIMEOUT_MS=\'600000\'\n';
    expect(parseClaudeEnv(text)).toEqual({ ANTHROPIC_BASE_URL: 'https://api.example/anthropic', ANTHROPIC_AUTH_TOKEN: 'sk-1=2', API_TIMEOUT_MS: '600000' });
  });

  it('refuses what the runner sets itself, a line it cannot read and a name given twice, naming the line, never the value', () => {
    for (const name of ['HOME', 'PATH', 'TMPDIR', 'CLAUDE_CONFIG_DIR']) {
      expect(() => parseClaudeEnv(`A=1\n${name}=secret-value\n`)).toThrow(new RegExp(`line 2: ${name}`));
    }
    expect(() => parseClaudeEnv('not a pair secret-value')).toThrow(/line 1: not NAME=value/);
    expect(() => parseClaudeEnv('1A=x')).toThrow(/line 1/);
    expect(() => parseClaudeEnv('A=1\nA=secret-value')).toThrow(/line 2: A is given twice/);
    for (const bad of ['HOME=secret-value', 'nope secret-value', 'A=1\nA=secret-value']) {
      try {
        parseClaudeEnv(bad);
      } catch (error) {
        expect(String(error)).not.toContain('secret-value');
      }
    }
  });
});

function fakeClaude(setup: { first: Record<string, unknown>; followup?: Record<string, unknown> }, env?: Record<string, string>) {
  const home = tempDir();
  chmodSync(FAKE_CLAUDE, 0o755);
  writeFileSync(join(home, 'fake-claude.json'), JSON.stringify(setup));
  const calls = () =>
    existsSync(join(home, 'calls.jsonl'))
      ? readFileSync(join(home, 'calls.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as { argv: string[]; stdin: string; cwd: string; env: string[] })
      : [];
  return { home, adapter: new ClaudeAdapter({ home, bin: FAKE_CLAUDE, ...(env === undefined ? {} : { env }) }), calls };
}

const TURNS = {
  first: { recording: join(RECORDINGS, 'done.jsonl'), out: 'the summary\n' },
  followup: { recording: join(RECORDINGS, 'followup.jsonl'), out: '# Notes\n\nthe summary\n' },
};

function within(outcome: Promise<RunOutcome>, ms = 10_000): Promise<RunOutcome> {
  return Promise.race([outcome, new Promise<RunOutcome>((_, reject) => systemClock.after(ms, () => reject(new Error(`no outcome in ${ms} ms`))))]);
}

describe('host runner with the claude adapter', () => {
  it('runs a turn in the job\'s folder, then a follow-up on the same session, and keeps the login where it is', async () => {
    const fake = fakeClaude(TURNS);
    const workspaces = new DiskWorkspaces({ root: tempDir(), blobs: async () => NOTES.bytes, random: systemRandom });
    const runner = new HostRunner({ clock: systemClock, adapters: [fake.adapter], toolsFor: (of) => (of.project === project.id ? ['Bash(make:*)'] : []) });
    const job: Job = JobSchema.parse({ ...agentJob(project, ids), run: { kind: 'agent', instructions: 'Summarise notes.md', adapters: ['codex', 'claude'] }, needs: { sandbox: 'host' } });
    const space = workspaces.create(job.job_id) as DiskWorkspace;
    const shown: string[] = [];

    const first = await within(runner.run(job, space, (chunk) => shown.push(chunk)).outcome);
    expect(first).toMatchObject({ kind: 'exited', code: 0, message: 'Summary written to out/summary.md.', claimed: { adapter: 'claude' } });
    expect(shown.join('')).toContain('> Read /work/jobs/0001/work/notes.md');
    expect(space.readOut('summary.md')).toEqual(utf8('the summary\n'));

    const followup = { job_id: job.job_id, project: project.id, seq: 1, prev_result: 'a'.repeat(64), instructions: 'Add a title.', expires_at_ms: job.expires_at_ms };
    const second = await within(runner.run(job, space, () => undefined, followup).outcome);
    expect(second).toMatchObject({ kind: 'exited', code: 0, message: 'Added a title.' });
    expect(space.readOut('summary.md')).toEqual(utf8('# Notes\n\nthe summary\n'));

    const [one, two] = fake.calls();
    expect(one!.stdin).toBe('Summarise notes.md');
    expect(one!.argv).not.toContain('--resume');
    expect(two!.stdin).toBe('Add a title.');
    expect(two!.argv.join(' ')).toContain(`--resume ${SESSION}`);
    for (const call of [one!, two!]) {
      expect(call.argv.join(' ')).toContain('--allowedTools Bash(make:*)');
      expect(call.cwd).toMatch(new RegExp(`${job.job_id}/work$`));
      expect(call.env.filter((name) => !name.startsWith('__CF_'))).toEqual(['HOME', 'PATH', 'TMPDIR']);
    }
    // The inputs were put in place once: the follow-up found the folder as the first turn left it.
    expect(readFileSync(join(space.work, NOTES.path))).toEqual(Buffer.from(NOTES.bytes));
  });

  it('gives the CLI the donor\'s extra variables, and nothing else of the donor\'s environment', async () => {
    const fake = fakeClaude({ first: TURNS.first }, { ANTHROPIC_BASE_URL: 'https://api.example/anthropic', ANTHROPIC_AUTH_TOKEN: 't' });
    const workspaces = new DiskWorkspaces({ root: tempDir(), blobs: async () => NOTES.bytes, random: systemRandom });
    const runner = new HostRunner({ clock: systemClock, adapters: [fake.adapter] });
    const job: Job = JobSchema.parse({ ...agentJob(project, ids), run: { kind: 'agent', instructions: 'x', adapters: ['claude'] }, needs: { sandbox: 'host' } });
    const space = workspaces.create(job.job_id) as DiskWorkspace;
    expect(await within(runner.run(job, space, () => undefined).outcome)).toMatchObject({ kind: 'exited', code: 0 });
    expect(fake.calls()[0]!.env.filter((name) => !name.startsWith('__CF_'))).toEqual(['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'HOME', 'PATH', 'TMPDIR']);
  });

  it('a follow-up with no session from a first turn cannot reach the same agent, and says so', async () => {
    const fake = fakeClaude({ first: { recording: join(RECORDINGS, 'not-logged-in.jsonl'), code: 1 } });
    const workspaces = new DiskWorkspaces({ root: tempDir(), blobs: async () => utf8('some notes\n'), random: systemRandom });
    const runner = new HostRunner({ clock: systemClock, adapters: [fake.adapter] });
    const job: Job = JobSchema.parse({ ...agentJob(project, ids), run: { kind: 'agent', instructions: 'x', adapters: ['claude'] }, inputs: [], needs: { sandbox: 'host' } });
    const space = workspaces.create(job.job_id) as DiskWorkspace;
    const followup = { job_id: job.job_id, project: project.id, seq: 1, prev_result: 'a'.repeat(64), instructions: 'y', expires_at_ms: job.expires_at_ms };
    expect(await within(runner.run(job, space, () => undefined, followup).outcome)).toMatchObject({
      kind: 'crashed',
      error: expect.stringMatching(/no session of the first turn/),
    });
    expect(fake.calls()).toEqual([]);
  });
});

describe('a donor with the claude adapter', () => {
  it('runs an agent job and its follow-up for a queen, and its result names the CLI, the model and the usage', { timeout: 20_000 }, async () => {
    const fake = fakeClaude(TURNS);
    const store = new MemoryStore();
    const node = new Node(store, systemClock, systemRandom);
    const link = new DirectLink(node, store, donorKey.id);
    const inputs = new SealedInputs();
    const policy: Policy = {
      projects: { [project.id]: { kinds: ['agent'], sandboxes: ['host'] } },
      adapters: ['claude'],
      images: [],
      resources: { cpu: 4, memory_mb: 4096 },
      egress: 'any',
      max_wall_s: 7200,
      max_out_bytes: 100_000_000,
      slots: 1,
      keep_idle_ms: 60_000,
    };
    const donor = new Donor({
      key: donorKey,
      box: donorKey.box,
      inputs,
      link,
      runner: new HostRunner({ clock: systemClock, adapters: [fake.adapter] }),
      workspaces: new DiskWorkspaces({ root: tempDir(), blobs: inputs.source((p, sha) => link.getBlob(p, sha)), random: systemRandom }),
      policy,
      clock: systemClock,
      random: systemRandom,
      claimEveryMs: 50,
      beatEveryMs: 100,
    });
    const bridge = new Bridge({ key: project, secrets: project.secrets, link: new DirectProjectLink(node, project.id), donors: [donorKey.id], clock: systemClock, random: systemRandom });
    donor.start();
    try {
      const { job_id } = await bridge.start({
        run: { kind: 'agent', instructions: 'Summarise notes.md into out/summary.md', adapters: ['claude'] },
        files: [{ path: 'notes.md', bytes: utf8('some notes\n') }],
        needs: { sandbox: 'host' },
      });
      const settled = async () => {
        let view = await bridge.wait(job_id, 5_000);
        for (let tries = 0; !view.settled && tries < 3; tries += 1) view = await bridge.wait(job_id, 5_000);
        return view;
      };
      expect((await settled()).state).toBe('done');
      expect(await bridge.result(job_id)).toMatchObject({
        message: 'Summary written to out/summary.md.',
        claimed: { adapter: 'claude', cli_version: '2.1.354', model: 'claude-sonnet-5-5', usage: { output_tokens: 512 } },
      });
      expect(await bridge.send(job_id, 'Add a title.')).toEqual({ job_id, seq: 1, restarted: false });
      for (let tries = 0; tries < 50 && (await bridge.result(job_id).catch(() => null))?.seq !== 1; tries += 1) {
        await new Promise<void>((resolve) => systemClock.after(100, resolve));
      }
      expect(await bridge.result(job_id)).toMatchObject({ seq: 1, status: 'done', message: 'Added a title.' });
      expect((await bridge.getFile(job_id, 'summary.md')).bytes).toEqual(utf8('# Notes\n\nthe summary\n'));
    } finally {
      donor.stop();
    }
  });
});
