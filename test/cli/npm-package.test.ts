// The npm package, laid out as npm installs it: under node_modules, where Node runs no TypeScript, and started
// through a link.

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cleanUp, codeIn, folder, json, nectary, up } from './homes.ts';

const ROOT = join(import.meta.dirname, '..', '..');
const SCRIPT = join(ROOT, 'scripts', 'npm-package.mjs');

let made: string;
let program: string;

beforeAll(() => {
  const modules = join(folder(), 'node_modules');
  made = join(modules, '@getnectary', 'cli');
  mkdirSync(dirname(made), { recursive: true });
  execFileSync(process.execPath, [SCRIPT, '1.2.3', '--repository', 'https://example.org/nectary', '--out', made]);
  symlinkSync(realpathSync(join(ROOT, 'node_modules', 'zod')), join(modules, 'zod'));
  program = join(modules, 'nectary');
  symlinkSync(join(made, 'lib', 'cli', 'nectary.js'), program);
}, 60_000);
afterAll(cleanUp);

describe('the npm package', () => {
  it('says what it is, and leaves out the tests and their kit', () => {
    expect(json(join(made, 'package.json'))).toMatchObject({
      name: '@getnectary/cli',
      version: '1.2.3',
      license: 'Apache-2.0',
      homepage: 'https://getnectary.dev',
      repository: { url: 'https://example.org/nectary' },
      dependencies: json(join(ROOT, 'package.json')).dependencies,
    });
    expect(json(join(made, 'package.json'))).not.toHaveProperty('private');
    expect(readdirSync(made).sort()).toEqual(['LICENSE', 'README.md', 'docs', 'images', 'lib', 'package.json']);
    expect(existsSync(join(made, 'lib', 'testkit'))).toBe(false);
  });

  it('has every file that its code opens or imports by a path of its own', () => {
    const scripts = readdirSync(join(made, 'lib'), { recursive: true, encoding: 'utf8' }).filter((name) => name.endsWith('.js'));
    expect(scripts.length).toBeGreaterThan(50);
    const missing = scripts.flatMap((name) => {
      const path = join(made, 'lib', name);
      const code = readFileSync(path, 'utf8').replace(/^\s*(\/\/|\*|\/\*).*$/gm, '');
      const named = [...code.matchAll(/(?:from |import\(|new URL\()'(\.[^']+)'/g)].map((match) => match[1] as string);
      return named.filter((to) => !existsSync(fileURLToPath(new URL(to, pathToFileURL(path))))).map((to) => `${name}: ${to}`);
    });
    expect(missing).toEqual([]);
  });

  it('carries what a page takes in as it is in the repository', () => {
    for (const name of ['face.js', 'face.css', 'node-page.html', 'queen-page.html', 'worker-page.html']) {
      expect(readFileSync(join(made, 'lib', 'cli', name), 'utf8'), name).toBe(readFileSync(join(ROOT, 'src', 'cli', name), 'utf8'));
    }
  });

  it('carries the skills that the tools come with', () => {
    for (const name of ['nectary-agent', 'nectary-orchestrate']) {
      expect(readFileSync(join(made, 'lib', 'cli', 'skills', name, 'SKILL.md'), 'utf8'), name).toBe(readFileSync(join(ROOT, 'src', 'cli', 'skills', name, 'SKILL.md'), 'utf8'));
    }
  });

  it('runs a job from start to result', async () => {
    const home = folder();
    const node = await up(home, ['node', '--listen', '127.0.0.1:0', '--admitted-every-ms', '50', '--plain'], /listening on/, program);
    writeFileSync(join(home, 'node', 'node.json'), JSON.stringify({ listen: new URL(node.line.slice(node.line.indexOf('http'))).host }));
    const run = (...args: string[]) => nectary(home, args, { program });
    expect(run('init').out).toContain(`node ${join(made, 'lib', 'cli', 'nectary.js')} bridge`);
    const worker = folder();
    expect(nectary(worker, ['join', codeIn(run('invite', 'worker').out), '--host', '--no-start'], { program }).code).toBe(0);
    await up(worker, ['worker', '--claim-every-ms', '100', '--plain'], /connected to the node/, program);
    await expect.poll(() => run('accept').out + run('jobs', 'workers').out, { timeout: 10_000 }).toContain('is online');
    const started = run('jobs', 'start', '--', 'echo', 'hello');
    expect(started.code, started.err).toBe(0);
    expect(run('jobs', 'wait', started.out.trim(), '--max-s', '15').code).toBe(0);
    expect(run('jobs', 'result', started.out.trim()).out).toContain('hello');
  }, 60_000);

  it('is made with a version, and never over a folder that is something else', () => {
    const make = (...args: string[]) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
    expect(make()).toMatchObject({ status: 2, stderr: expect.stringContaining('usage') });
    const other = folder();
    writeFileSync(join(other, 'mine.txt'), 'x');
    expect(make('1.2.3', '--out', other)).toMatchObject({ status: 2, stderr: expect.stringContaining('not a package this script made') });
    expect(readdirSync(other)).toEqual(['mine.txt']);
    expect(make('1.2.4', '--out', made).status).toBe(0);
    expect(json(join(made, 'package.json')).version).toBe('1.2.4');
  }, 60_000);
});
