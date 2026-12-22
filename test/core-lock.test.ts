// Fails when a core file differs from core.lock. Do not change this test or the lock to make it
// pass: undo the change to the core. See scripts/core-lock.mjs.

import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { expect, it } from 'vitest';

it('core files match core.lock (only the owner changes the core)', () => {
  const root = join(import.meta.dirname, '..');
  const run = spawnSync(process.execPath, ['scripts/core-lock.mjs', 'check'], { cwd: root, encoding: 'utf8' });
  expect(run.stderr).toBe('');
  expect(run.status).toBe(0);
});
