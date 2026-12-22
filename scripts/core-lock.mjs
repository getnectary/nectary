#!/usr/bin/env node
// Guards the core: the files every other part depends on. `core.lock` records their hashes.
//
//   node scripts/core-lock.mjs check    fails if a core file differs from core.lock
//   node scripts/core-lock.mjs staged   fails if a core file is staged for commit (pre-commit hook)
//   node scripts/core-lock.mjs update   rewrites core.lock; owner only (NECTARY_OWNER=1)
//
// Changing the core is a protocol change and the owner's decision. An agent that finds this check
// failing must undo its change to the core, not update the lock.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const LOCK = 'core.lock';

/** Folders are protected whole, including files added to them later. */
const CORE_DIRS = ['src/protocol', 'src/runtime', 'test/protocol', '.githooks'];
const CORE_FILES = [
  'src/ports.ts',
  'test/architecture.test.ts',
  'test/core-lock.test.ts',
  'scripts/core-lock.mjs',
  '.claude/settings.json',
  'package.json',
  'pnpm-workspace.yaml',
  'tsconfig.json',
  'vitest.config.ts',
];

function walk(dir) {
  const full = join(ROOT, dir);
  if (!existsSync(full)) return [];
  return readdirSync(full).flatMap((name) => {
    const path = `${dir}/${name}`;
    return statSync(join(ROOT, path)).isDirectory() ? walk(path) : [path];
  });
}

export function isCore(path) {
  return path === LOCK || CORE_FILES.includes(path) || CORE_DIRS.some((dir) => path.startsWith(`${dir}/`));
}

function currentHashes() {
  const paths = [...CORE_DIRS.flatMap(walk), ...CORE_FILES.filter((path) => existsSync(join(ROOT, path)))].sort();
  return Object.fromEntries(
    paths.map((path) => [path, createHash('sha256').update(readFileSync(join(ROOT, path))).digest('hex')]),
  );
}

function differences() {
  if (!existsSync(join(ROOT, LOCK))) return [`${LOCK} is missing`];
  const locked = JSON.parse(readFileSync(join(ROOT, LOCK), 'utf8')).files;
  const current = currentHashes();
  const out = [];
  for (const path of new Set([...Object.keys(locked), ...Object.keys(current)])) {
    if (!(path in current)) out.push(`removed:  ${path}`);
    else if (!(path in locked)) out.push(`added:    ${path}`);
    else if (locked[path] !== current[path]) out.push(`changed:  ${path}`);
  }
  return out.sort();
}

const HELP = `
These files are the core of Nectary. Only the owner changes them.
If you are an agent: undo your change to these files. If your task cannot be done without
changing them, stop and write why under "Questions for the owner" in TASKS.md.
Owner: review the diff, then run  NECTARY_OWNER=1 pnpm core:lock
`;

function fail(lines) {
  console.error(`Core files do not match ${LOCK}:\n  ${lines.join('\n  ')}\n${HELP}`);
  process.exit(1);
}

const command = process.argv[2] ?? 'check';

if (command === 'check') {
  const found = differences();
  if (found.length > 0) fail(found);
  console.log(`core ok: ${Object.keys(currentHashes()).length} files match ${LOCK}`);
} else if (command === 'staged') {
  const staged = execFileSync('git', ['diff', '--cached', '--name-only', '--diff-filter=ACDMRT'], { cwd: ROOT, encoding: 'utf8' })
    .split('\n')
    .filter((path) => path !== '' && isCore(path));
  if (staged.length > 0 && process.env.NECTARY_OWNER !== '1') {
    console.error(`This commit touches core files:\n  ${staged.join('\n  ')}\n${HELP}\nOwner: commit with  NECTARY_OWNER=1 git commit …\n`);
    process.exit(1);
  }
  const found = differences();
  if (found.length > 0) fail(found);
} else if (command === 'update') {
  if (process.env.NECTARY_OWNER !== '1') {
    console.error(`Refusing to update ${LOCK}.\n${HELP}`);
    process.exit(1);
  }
  const files = currentHashes();
  writeFileSync(join(ROOT, LOCK), `${JSON.stringify({ files }, null, 2)}\n`);
  console.log(`${LOCK} updated: ${Object.keys(files).length} files`);
} else {
  console.error(`unknown command: ${command}`);
  process.exit(2);
}
