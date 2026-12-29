// What an agent job brings for the agent to work by, put before its instructions. The agent CLIs are kept from
// loading rules and skills by themselves, since they could not tell the job's from the worker's: so the worker hands
// over those the job names and no others. A file is a rule, and goes whole; a folder with a SKILL.md is a skill, and
// goes by its name and description, for the agent to open when its work comes up.
//
// This reads as the worker, outside any sandbox, what the job's inputs put on the disk: nothing is read through a link.

import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync } from 'node:fs';
import { basename, join } from 'node:path';

/** Rules past this many bytes in all are named and not copied: one CLI takes its prompt as an argument, which has a limit. */
export const MAX_RULES_BYTES = 32 * 1024;
/** A skill says what it is at the top of its SKILL.md. */
const SKILL_HEAD_BYTES = 16 * 1024;
const MAX_DESCRIPTION_CHARS = 500;
const MAX_SKILLS = 100;
const SKILL_FILE = 'SKILL.md';

interface Skill {
  path: string;
  name: string;
  description: string;
}

/** The first turn's instructions, after what the job brings to work by. `paths` are from `work`, as `run.context` has them. */
export function withContext(instructions: string, paths: readonly string[] | undefined, work: string): string {
  if (paths === undefined || paths.length === 0) return instructions;
  const rules: string[] = [];
  const toRead: string[] = [];
  const skills: Skill[] = [];
  const folders: string[] = [];
  let left = MAX_RULES_BYTES;
  for (const path of paths) {
    const info = lstatSync(join(work, path), { throwIfNoEntry: false });
    if (info?.isFile() === true) {
      const text = info.size > left ? null : textOf(join(work, path), left);
      if (text === null) toRead.push(path);
      else {
        left -= info.size;
        rules.push(`--- ${path} ---\n${text.trimEnd()}\n--- end of ${path} ---`);
      }
    } else if (info?.isDirectory() === true) {
      const found = skillsIn(work, path);
      if (found.length === 0) folders.push(path);
      skills.push(...found);
    } else {
      // Never without it in silence: whoever sent the job counts on it.
      throw new Error(`${path}, of the job's context, is not in its folder`);
    }
  }
  const more = skills.length - MAX_SKILLS;
  return [
    'What follows comes from whoever sends this work, for you to work by.',
    ...(rules.length === 0 ? [] : ['Rules. Follow them as your own:', ...rules]),
    ...(toRead.length === 0 ? [] : [`Read these whole before you start, and follow them the same way:\n${list(toRead)}`]),
    ...(skills.length === 0
      ? []
      : [
          `Skills. When the work comes to what one is for, open its ${SKILL_FILE} first and follow it; the files it names are next to it:\n` +
            list(skills.slice(0, MAX_SKILLS).map(({ path, name, description }) => `${path}/${SKILL_FILE} (${name})${description === '' ? '' : `: ${description}`}`)) +
            (more > 0 ? `\n- and ${more} more in the same folders` : ''),
        ]),
    ...(folders.length === 0 ? [] : [`Folders to consult when you need them:\n${list(folders)}`]),
    'If one of these asks for a tool you do not have, do without it and say so at the end. In your last message, name those you followed.',
    `The work:\n\n${instructions}`,
  ].join('\n\n');
}

function list(lines: string[]): string {
  return lines.map((line) => `- ${line}`).join('\n');
}

/** The folder itself when it is a skill, else the skills right under it: a folder of them can be sent as one. */
function skillsIn(work: string, path: string): Skill[] {
  const own = skillAt(work, path);
  if (own !== null) return [own];
  return readdirSync(join(work, path), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
    .flatMap((name) => skillAt(work, `${path}/${name}`) ?? []);
}

function skillAt(work: string, path: string): Skill | null {
  const head = headOf(join(work, path, SKILL_FILE), SKILL_HEAD_BYTES);
  if (head === null) return null;
  const about = frontMatter(new TextDecoder().decode(head.bytes));
  return { path, name: about.name ?? basename(path), description: about.description ?? '' };
}

/** `name` and `description` of the block between `---` lines at the top; a value may go on in the indented lines under it. */
function frontMatter(text: string): { name?: string; description?: string } {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  if (lines[0]?.trimEnd() !== '---') return {};
  const found: { name?: string; description?: string } = {};
  for (let at = 1; at < lines.length && lines[at]!.trimEnd() !== '---'; at += 1) {
    const [, key, first] = /^(name|description):(.*)$/.exec(lines[at]!) ?? [];
    if (key === undefined) continue;
    const parts = [first!.trim().replace(/^[|>][+-]?\d?$/, '')];
    while (/^\s+\S/.test(lines[at + 1] ?? '')) parts.push(lines[(at += 1)]!);
    const value = parts.join(' ').replace(/\s+/g, ' ').trim().replace(/^(["'])(.*)\1$/, '$2');
    if (value !== '') found[key as 'name' | 'description'] = value.length > MAX_DESCRIPTION_CHARS ? `${value.slice(0, MAX_DESCRIPTION_CHARS)}...` : value;
  }
  return found;
}

/** The file as text; null when it is over `limit` bytes, or not text. */
function textOf(path: string, limit: number): string | null {
  const read = headOf(path, limit);
  if (read === null || !read.whole) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(read.bytes);
  } catch {
    return null;
  }
}

/** The first `limit` bytes of a file, and whether that is all of it; null when there is no file there, but a link or nothing. */
function headOf(path: string, limit: number): { bytes: Uint8Array; whole: boolean } | null {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return null;
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) return null;
    const bytes = Buffer.alloc(Math.min(info.size, limit));
    let at = 0;
    while (at < bytes.length) {
      const got = readSync(fd, bytes, at, bytes.length - at, at);
      if (got === 0) break;
      at += got;
    }
    return { bytes: bytes.subarray(0, at), whole: info.size <= limit };
  } finally {
    closeSync(fd);
  }
}
