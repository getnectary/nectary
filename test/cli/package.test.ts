// The copy of the program that a node and a queen hand out: whole, and good with nothing beside it but Node.

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { packageHere } from '../../src/cli/package.ts';
import { MAX_INSTALL_BYTES } from '../../src/node/http.ts';
import { cleanUp, folder } from './homes.ts';

const here = packageHere();
let copy: string;

beforeAll(() => {
  copy = folder();
  execFileSync('tar', ['-xzf', '-', '-C', copy], { input: here.bytes });
});
afterAll(cleanUp);

/** Run in the copy, which is far from the packages of this repository. */
const inCopy = (code: string) => spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd: copy, encoding: 'utf8' });

describe('the copy that is handed out', () => {
  it('runs, and has what draws the screens of a terminal', () => {
    expect(spawnSync(process.execPath, [join(copy, here.entry), '--help'], { encoding: 'utf8' })).toMatchObject({ status: 0, stderr: '' });
    const drawn = inCopy(`
      const { createElement } = await import('react');
      const { renderToString, Text } = await import('ink');
      await import('./src/cli/console/draw.ts');
      process.stdout.write(renderToString(createElement(Text, null, 'drawn here')));
    `);
    expect(drawn).toMatchObject({ status: 0, stdout: 'drawn here', stderr: '' });
  });

  it('hands on the very same: its sum is that of the one it came from', () => {
    const again = inCopy(`process.stdout.write((await import('./src/cli/package.ts')).packageHere().sha256);`);
    expect(again).toMatchObject({ status: 0, stdout: here.sha256 });
  });

  it('is within what a node takes from a queen, with licences and without types', () => {
    expect(here.bytes.length).toBeLessThan(MAX_INSTALL_BYTES / 2);
    const names = execFileSync('tar', ['-tzf', '-'], { input: here.bytes, encoding: 'utf8', maxBuffer: 8 * 1024 ** 2 }).split('\n');
    expect(names.filter((name) => name.endsWith('.d.ts') || name.endsWith('.map'))).toEqual([]);
    for (const name of ['zod', 'ink', 'react']) expect(names.some((one) => one.toLowerCase().startsWith(`node_modules/${name}/licen`)), name).toBe(true);
    expect(existsSync(join(copy, 'src', 'testkit'))).toBe(false);
  });
});
