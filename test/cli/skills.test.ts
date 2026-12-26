// The skills that come with the tools: put once, renewed by a later version, and never over what their owner wrote.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { claudeDir, putSkills, skillsLine } from '../../src/cli/skills.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function folder(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nectary-skills-'));
  dirs.push(dir);
  return dir;
}
/** A version of the package: its skills, by name and words. */
function version(skills: Record<string, string>): string {
  const from = folder();
  for (const [name, text] of Object.entries(skills)) {
    mkdirSync(join(from, name), { recursive: true });
    writeFileSync(join(from, name, 'SKILL.md'), text);
  }
  return from;
}

describe('the skills that come with the tools', () => {
  it('are put once, and the same call again changes nothing', () => {
    const dir = folder();
    const first = version({ a: 'one\n', b: 'two\n' });
    expect(putSkills(dir, first)).toEqual({ put: ['a', 'b'], same: [], kept: [] });
    expect(readFileSync(join(dir, 'skills', 'a', 'SKILL.md'), 'utf8')).toBe('one\n');
    expect(putSkills(dir, first)).toEqual({ put: [], same: ['a', 'b'], kept: [] });
  });

  it('a later version renews what an earlier one put, and leaves what its owner changed or wrote', () => {
    const dir = folder();
    putSkills(dir, version({ a: 'one\n', b: 'two\n' }));
    writeFileSync(join(dir, 'skills', 'b', 'SKILL.md'), 'two, and mine\n');
    mkdirSync(join(dir, 'skills', 'c'), { recursive: true });
    writeFileSync(join(dir, 'skills', 'c', 'SKILL.md'), 'all mine\n');
    const later = version({ a: 'one, better\n', b: 'two, better\n', c: 'three\n' });
    expect(putSkills(dir, later)).toEqual({ put: ['a'], same: [], kept: ['b', 'c'] });
    expect(readFileSync(join(dir, 'skills', 'a', 'SKILL.md'), 'utf8')).toBe('one, better\n');
    expect(readFileSync(join(dir, 'skills', 'b', 'SKILL.md'), 'utf8')).toBe('two, and mine\n');
    expect(readFileSync(join(dir, 'skills', 'c', 'SKILL.md'), 'utf8')).toBe('all mine\n');
    // Deleted, as the line says, it is put again.
    rmSync(join(dir, 'skills', 'b'), { recursive: true });
    expect(putSkills(dir, later).put).toEqual(['b']);
  });

  it('says what was done, and what stays', () => {
    expect(skillsLine('/c', { put: ['a', 'b'], same: [], kept: [] })).toBe('Claude Code has the skills a and b, in /c/skills: how to send work well');
    expect(skillsLine('/c', { put: [], same: ['a'], kept: ['b'] })).toBe('Claude Code has the skills a already\n  b in /c/skills is your own, and stays: delete it for the one of this version');
  });

  it('go where Claude Code is told its folder is', () => {
    expect(claudeDir({ CLAUDE_CONFIG_DIR: '/elsewhere' })).toBe('/elsewhere');
    expect(claudeDir({})).toMatch(/\.claude$/);
  });

  it('this version has two, each a skill by its own name, with nothing of one machine in them', () => {
    const dir = folder();
    expect(putSkills(dir).put).toEqual(['nectary-agent', 'nectary-orchestrate']);
    for (const name of ['nectary-agent', 'nectary-orchestrate']) {
      const text = readFileSync(join(dir, 'skills', name, 'SKILL.md'), 'utf8');
      expect(text).toMatch(new RegExp(`^---\\nname: ${name}\\ndescription: .+\\n---\\n`));
      expect(text).not.toMatch(/\/Users\/|\/home\/[a-z]|TASKS\.md/);
    }
  });
});
