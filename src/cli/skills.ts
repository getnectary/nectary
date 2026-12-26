// The skills that go with the tools: how an agent that sends work prepares a job, follows it and takes what comes
// back. The tools say what can be done; these say how it goes well, and an agent that has only the tools finds
// each of it out again, at the cost of a job. They are put where Claude Code looks for a person's own skills.

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const FROM = fileURLToPath(new URL('./skills/', import.meta.url));
/** Beside a skill put here: the hash of what was put, so that a later version knows it from one its owner changed. */
const MARK = '.nectary';

/** Where Claude Code keeps what is its user's: the folder it is told of, else the usual one. */
export function claudeDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.CLAUDE_CONFIG_DIR === undefined || env.CLAUDE_CONFIG_DIR === '' ? join(homedir(), '.claude') : env.CLAUDE_CONFIG_DIR;
}

export interface SkillsPut {
  /** Put for the first time, or over the one an earlier version put. */
  put: string[];
  /** There already, as this version has them. */
  same: string[];
  /** There with other words than any version put: its owner's, and left. */
  kept: string[];
}

/**
 * Puts each skill under `dir/skills`. One that is there and is not what was put before is its owner's own, or
 * their change to it: it stays, and is named. Safe to repeat: the second time finds them the same.
 */
export function putSkills(dir: string, from = FROM): SkillsPut {
  const answer: SkillsPut = { put: [], same: [], kept: [] };
  for (const name of readdirSync(from).sort()) {
    const text = readFileSync(join(from, name, 'SKILL.md'), 'utf8');
    const folder = join(dir, 'skills', name);
    const file = join(folder, 'SKILL.md');
    const there = read(file);
    if (there === text) {
      answer.same.push(name);
      continue;
    }
    if (there !== null && read(join(folder, MARK))?.trim() !== hash(there)) {
      answer.kept.push(name);
      continue;
    }
    mkdirSync(folder, { recursive: true });
    writeFileSync(file, text);
    writeFileSync(join(folder, MARK), `${hash(text)}\n`);
    answer.put.push(name);
  }
  return answer;
}

/** What was done, for whoever ran the command. */
export function skillsLine(dir: string, { put, same, kept }: SkillsPut): string {
  const where = join(dir, 'skills');
  const said: string[] = [];
  if (put.length > 0) said.push(`Claude Code has the skills ${put.join(' and ')}, in ${where}: how to send work well`);
  else if (same.length > 0) said.push(`Claude Code has the skills ${same.join(' and ')} already`);
  if (kept.length > 0) said.push(`${kept.join(' and ')} in ${where} ${kept.length === 1 ? 'is' : 'are'} your own, and stay${kept.length === 1 ? 's' : ''}: delete ${kept.length === 1 ? 'it' : 'them'} for the one of this version`);
  return said.join('\n  ');
}

function read(file: string): string | null {
  return existsSync(file) ? readFileSync(file, 'utf8') : null;
}

function hash(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}
