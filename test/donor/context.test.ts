// What an agent job brings to work by, as the agent gets it. No CLI runs: the stand-in keeps what it was told.

import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ANY_COMMAND, ClaudeAdapter, CodexAdapter, DiskWorkspaces, HostRunner, KimiAdapter, MAX_RULES_BYTES, withContext, type AgentAdapter, type DiskWorkspace, type RunOutcome } from '../../src/donor/index.ts';
import { JobSchema, packArchive, sha256Hex, utf8 } from '../../src/protocol/index.ts';
import { systemClock, systemRandom } from '../../src/runtime/index.ts';
import { agentJob, newKeyPair, SeededRandom } from '../../src/testkit/index.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function folder(files: Record<string, string | Uint8Array> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'nectary-context-'));
  dirs.push(dir);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  return dir;
}

const skill = (name: string, description: string): string => `---\nname: ${name}\ndescription: ${description}\n---\n\n# How\n\nThe steps of ${name}.\n`;

describe('what a job brings to work by', () => {
  it('leaves the instructions as they are when it brings nothing', () => {
    expect(withContext('Do it', undefined, '/nowhere')).toBe('Do it');
    expect(withContext('Do it', [], '/nowhere')).toBe('Do it');
  });

  it('puts a rule whole before the work, and of a skill only its name, what it is for and where it is', () => {
    const work = folder({ 'context/AGENTS.md': 'Use Vuetify.\n', 'context/cms/SKILL.md': skill('cms', 'Panels in Nuxt'), 'context/cms/run.sh': 'true' });
    const told = withContext('Make the login', ['context/AGENTS.md', 'context/cms'], work);
    expect(told).toContain('--- context/AGENTS.md ---\nUse Vuetify.\n--- end of context/AGENTS.md ---');
    expect(told).toContain('- context/cms/SKILL.md (cms): Panels in Nuxt');
    expect(told).not.toContain('The steps of cms');
    expect(told.endsWith('The work:\n\nMake the login')).toBe(true);
    expect(told).toContain('name those you followed');
  });

  it('finds the skills of a folder of them, and says of a folder with none that it is there', () => {
    const work = folder({ 'context/skills/b/SKILL.md': skill('b', 'Second'), 'context/skills/a/SKILL.md': '# No front matter\n', 'context/skills/notes.md': 'x', 'context/docs/api.md': 'x' });
    const told = withContext('x', ['context/skills', 'context/docs'], work);
    expect(told).toContain('- context/skills/a/SKILL.md (a)\n- context/skills/b/SKILL.md (b): Second');
    expect(told).toContain('Folders to consult when you need them:\n- context/docs');
  });

  it.each([
    ['quoted', 'description: "Say: this"', 'Say: this'],
    ['folded over lines', 'description: >-\n  One\n  two', 'One two'],
    ['plain, going on below', 'description: One\n  two\nother: three', 'One two'],
    ['too long', `description: ${'x'.repeat(600)}`, `${'x'.repeat(500)}...`],
  ])('reads a description %s', (_name, line, said) => {
    const work = folder({ 'context/s/SKILL.md': `---\nname: s\n${line}\n---\nbody` });
    expect(withContext('x', ['context/s'], work)).toContain(`- context/s/SKILL.md (s): ${said}\n`);
  });

  it('names, and does not copy, the rules past the limit and what is not text', () => {
    const long = 'r'.repeat(MAX_RULES_BYTES - 10);
    const work = folder({ 'context/long.md': long, 'context/more.md': 'more than ten bytes', 'context/logo.png': new Uint8Array([0xff, 0xfe]) });
    const told = withContext('x', ['context/long.md', 'context/more.md', 'context/logo.png'], work);
    expect(told).toContain(long);
    expect(told).not.toContain('more than ten bytes');
    expect(told).toContain('Read these whole before you start, and follow them the same way:\n- context/more.md\n- context/logo.png');
  });

  it('reads nothing through a link, and never goes on without what the job names', () => {
    const secret = join(folder({ 'secret.md': skill('secret', 'the donor\'s own') }), 'secret.md');
    const work = folder({ 'context/skills/ok/SKILL.md': skill('ok', 'fine') });
    mkdirSync(join(work, 'context', 'skills', 'bad'));
    symlinkSync(secret, join(work, 'context', 'skills', 'bad', 'SKILL.md'));
    symlinkSync(dirname(secret), join(work, 'context', 'skills', 'worse'));
    symlinkSync(secret, join(work, 'context', 'RULES.md'));
    const told = withContext('x', ['context/skills'], work);
    expect(told).toContain('(ok): fine');
    expect(told).not.toContain('secret');
    expect(() => withContext('x', ['context/RULES.md'], work)).toThrow(/context\/RULES\.md, of the job's context, is not in its folder/);
    expect(() => withContext('x', ['context/gone.md'], work)).toThrow(/is not in its folder/);
  });
});

describe('an agent on the host', () => {
  const RULES = utf8('Use Vuetify.\n');
  const SKILL = packArchive([{ kind: 'file', path: 'SKILL.md', executable: false, bytes: utf8(skill('cms', 'Panels in Nuxt')) }]);
  const CLIS: Array<[string, string, (home: string, bin: string) => AgentAdapter]> = [
    ['claude', 'followup.jsonl', (home, bin) => new ClaudeAdapter({ home, bin })],
    ['codex', 'done.jsonl', (home, bin) => new CodexAdapter({ home, bin })],
    ['kimi', 'done.jsonl', (home, bin) => new KimiAdapter({ home, bin })],
  ];

  it.each(CLIS)('%s gets the context with its first turn, once, and not again in a follow-up', async (name, later, make) => {
    const fake = join(import.meta.dirname, 'fake-claude.mjs');
    chmodSync(fake, 0o755);
    const recording = (file: string) => ({ recording: join(import.meta.dirname, '..', 'recordings', name, file) });
    const home = folder({ 'fake-claude.json': JSON.stringify({ first: { ...recording('done.jsonl'), out: 'one\n' }, followup: { ...recording(later), out: 'two\n' } }) });
    const bytes = new Map([RULES, SKILL].map((content) => [sha256Hex(content), content]));
    const workspaces = new DiskWorkspaces({ root: folder(), blobs: async (_project, sha256) => bytes.get(sha256)!, random: systemRandom });
    const runner = new HostRunner({ clock: systemClock, adapters: [make(home, fake)], toolsFor: () => [ANY_COMMAND] });
    const keys = new SeededRandom(77);
    const project = newKeyPair(keys);
    const job = JobSchema.parse({
      ...agentJob(project, keys),
      run: { kind: 'agent', instructions: 'Make the login', adapters: [name], context: ['context/AGENTS.md', 'context/cms'] },
      inputs: [
        { kind: 'blob', sha256: sha256Hex(RULES), size: RULES.length, path: 'context/AGENTS.md' },
        { kind: 'archive', sha256: sha256Hex(SKILL), size: SKILL.length, path: 'context/cms' },
      ],
      needs: { sandbox: 'host' },
    });
    const space = workspaces.create(job.job_id) as DiskWorkspace;
    const within = (outcome: Promise<RunOutcome>) => Promise.race([outcome, new Promise<RunOutcome>((_, reject) => systemClock.after(10_000, () => reject(new Error('no outcome'))))]);
    expect(await within(runner.run(job, space, () => undefined).outcome)).toMatchObject({ kind: 'exited', code: 0 });
    const followup = { job_id: job.job_id, project: project.id, seq: 1, prev_result: 'a'.repeat(64), instructions: 'More', expires_at_ms: job.expires_at_ms };
    expect(await within(runner.run(job, space, () => undefined, followup).outcome)).toMatchObject({ kind: 'exited', code: 0 });

    const [first, second] = readFileSync(join(home, 'calls.jsonl'), 'utf8').trim().split('\n').map((line) => {
      const { argv, stdin } = JSON.parse(line) as { argv: string[]; stdin: string };
      return `${argv.join(' ')}\n${stdin}`;
    });
    expect(first).toContain('Use Vuetify.');
    expect(first).toContain('context/cms/SKILL.md (cms): Panels in Nuxt');
    expect(first).toContain('The work:\n\nMake the login');
    expect(second).toContain('More');
    expect(second).not.toContain('Vuetify');
  });
});
