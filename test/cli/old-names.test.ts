// What a machine has on its disk under the names `project` and `donor`: found, used, and there under the names of today
// from the first command on. A key is the one that was there, whatever its file is called.

import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseAdmitted } from '../../src/cli/admitted.ts';
import { readCode, writeCode } from '../../src/cli/invitation.ts';
import { nowAt, takeUpAdmitted, takeUpHome, takeUpKey, takeUpPolicy, takeUpQueen } from '../../src/cli/old-names.ts';
import { parsePolicy } from '../../src/worker/index.ts';
import { newKeyPair, SeededRandom } from '../../src/testkit/index.ts';
import { cleanUp, folder, json, keyIn, nectary } from './homes.ts';

const keys = new SeededRandom(2712);
const queen = newKeyPair(keys).id;
const worker = newKeyPair(keys).id;
const late = newKeyPair(keys).id;

/** What is said on stderr while `act` runs. */
async function told(act: () => unknown): Promise<string[]> {
  const lines: string[] = [];
  const spy = vi.spyOn(process.stderr, 'write').mockImplementation((text) => (lines.push(String(text)), true));
  try {
    await act();
  } finally {
    spy.mockRestore();
  }
  return lines;
}

const put = (path: string, value: unknown): void => {
  mkdirSync(join(path, '..'), { recursive: true, mode: 0o700 });
  writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value), { mode: 0o600 });
};
const POLICY = { projects: { [queen]: { kinds: ['command'], sandboxes: ['host'] } }, resources: { cpu: 1, memory_mb: 512 }, egress: [], max_wall_s: 60, max_out_bytes: 1000, slots: 1, keep_idle_ms: 1 };
const seed = (n: number): string => `${String(n).repeat(64)}\n`;

afterEach(cleanUp);

describe('each kind of file by the name it had', () => {
  it('the folder of the worker, its key, its settings and its log: moved, with the files its settings name', async () => {
    const home = folder();
    const old = join(home, 'donor');
    put(join(old, 'donor.key'), seed(1));
    put(join(old, 'donor.log'), 'said\n');
    put(join(old, 'donor.json'), { node: 'http://127.0.0.1:1', key: join(old, 'donor.key'), policy: '/elsewhere/policy.json', work: join(old, 'work'), 'claude-env': join(old, 'claude.env'), slots: 'donor' });
    put(join(old, 'claude.env'), 'A=b\n');
    // Again changes nothing and says nothing.
    for (let time = 0; time < 2; time += 1) {
      expect(await told(() => takeUpHome(home))).toEqual([]);
      const dir = join(home, 'worker');
      expect(existsSync(old)).toBe(false);
      expect(readdirSync(dir).sort()).toEqual(['claude.env', 'worker.json', 'worker.key', 'worker.log']);
      expect(readFileSync(join(dir, 'worker.key'), 'utf8')).toBe(seed(1));
      expect(statSync(join(dir, 'worker.key')).mode & 0o777).toBe(0o600);
      expect(json(join(dir, 'worker.json'))).toEqual({ node: 'http://127.0.0.1:1', key: join(dir, 'worker.key'), policy: '/elsewhere/policy.json', work: join(dir, 'work'), 'claude-env': join(dir, 'claude.env'), slots: 'donor' });
    }
  });

  it('the queen of the home, and what her service noted of her', async () => {
    const home = folder();
    put(join(home, 'project', 'project.key'), seed(2));
    put(join(home, 'project', 'bridge.json'), { node: 'http://127.0.0.1:1', donors: [worker] });
    put(join(home, 'project', 'joined.json'), { taken: ['a'], given: [], names: { [worker]: 'linux' }, came: {} });
    put(join(home, 'project', 'journal', 'state.json'), { version: 1, jobs: [], requests: [] });
    put(join(home, 'queen', 'queen.json'), { page: '127.0.0.1:0' });
    put(join(home, 'queen', 'projects.json'), { dirs: ['/repo/.nectary', join(home, 'project')] });
    for (let time = 0; time < 2; time += 1) {
      expect(await told(() => takeUpHome(home))).toEqual([]);
      expect(readdirSync(home).sort()).toEqual(['queen', 'queen-key']);
      expect(readdirSync(join(home, 'queen-key')).sort()).toEqual(['bridge.json', 'joined.json', 'journal', 'queen.key']);
      expect(readFileSync(join(home, 'queen-key', 'queen.key'), 'utf8')).toBe(seed(2));
      expect(json(join(home, 'queen-key', 'bridge.json'))).toEqual({ node: 'http://127.0.0.1:1', workers: [worker] });
      expect(json(join(home, 'queen', 'queens.json'))).toEqual({ dirs: ['/repo/.nectary', join(home, 'queen-key')] });
      expect(json(join(home, 'queen', 'queen.json'))).toEqual({ page: '127.0.0.1:0' });
    }
  });

  it("a folder's own .nectary", () => {
    const dir = join(folder(), '.nectary');
    put(join(dir, 'project.key'), seed(3));
    put(join(dir, 'bridge.json'), { node: 'http://127.0.0.1:1', donors: [] });
    for (let time = 0; time < 2; time += 1) {
      takeUpQueen(dir);
      expect(readdirSync(dir).sort()).toEqual(['bridge.json', 'queen.key']);
      expect(json(join(dir, 'bridge.json'))).toEqual({ node: 'http://127.0.0.1:1', workers: [] });
    }
  });

  it('the policy: its queens, and whose each leave is', () => {
    const path = join(folder(), 'mine.json');
    const job = 'a'.repeat(32);
    put(path, { ...POLICY, grants: { [job]: { project: queen, egress: ['a.example'] } } });
    for (let time = 0; time < 2; time += 1) {
      takeUpPolicy(path);
      const policy = parsePolicy(json(path));
      expect(Object.keys(policy.queens)).toEqual([queen]);
      expect(policy.grants).toEqual({ [job]: { queen, egress: ['a.example'] } });
      expect(readFileSync(path, 'utf8')).not.toContain('project');
    }
  });

  it('the keys a node lets in: an invitation of a worker stays one of a worker, and who came by one is known', () => {
    const path = join(folder(), 'admitted.json');
    const one = { id: 'b'.repeat(64), project: queen, given_ms: 1, until_ms: 2 };
    put(path, { projects: [queen], donors: [worker], names: { [worker]: 'project' }, invitations: [one, { ...one, id: 'c'.repeat(64), used: { donor: late, at_ms: 1 } }, { id: 'd'.repeat(64), given_ms: 1, until_ms: 2, used: { key: queen, at_ms: 1 } }] });
    for (let time = 0; time < 2; time += 1) {
      takeUpAdmitted(path);
      const file = parseAdmitted(readFileSync(path, 'utf8'));
      expect(file).toMatchObject({ queens: [queen], workers: [worker], names: { [worker]: 'project' } });
      expect(file.invitations.map((given) => [given.queen, given.used?.key])).toEqual([[queen, undefined], [queen, late], [undefined, queen]]);
    }
  });

  it('keeps the rights of a settings file and a link to it, leaves one that is not JSON to who reads it, and says which names to change in one it cannot write', async () => {
    const dir = folder();
    const real = join(dir, 'real', 'policy.json');
    put(real, POLICY);
    chmodSync(real, 0o640);
    symlinkSync(real, join(dir, 'policy.json'));
    takeUpPolicy(join(dir, 'policy.json'));
    expect(lstatSync(join(dir, 'policy.json')).isSymbolicLink()).toBe(true);
    expect(statSync(real).mode & 0o777).toBe(0o640);
    expect(Object.keys(json(real))).toContain('queens');
    writeFileSync(real, '{"projects": ');
    takeUpPolicy(real);
    expect(readFileSync(real, 'utf8')).toBe('{"projects": ');
  });

  it.skipIf(process.getuid?.() === 0)('a settings file that cannot be written says which names to change', () => {
    const dir = folder();
    const path = join(dir, 'kept', 'policy.json');
    put(path, POLICY);
    chmodSync(join(dir, 'kept'), 0o500);
    try {
      expect(() => takeUpPolicy(path)).toThrow(expect.objectContaining({ code: 'forbidden', message: expect.stringContaining('"projects" "queens"') }));
      expect(json(path)).toEqual(POLICY);
    } finally {
      chmodSync(join(dir, 'kept'), 0o700);
    }
  });
});

describe('both names there at once', () => {
  it('the new one counts, nothing is lost, and it is said once: folders, keys, settings', async () => {
    const home = folder();
    put(join(home, 'donor', 'donor.key'), seed(1));
    put(join(home, 'worker', 'worker.key'), seed(2));
    put(join(home, 'worker', 'donor.key'), seed(3));
    put(join(home, 'worker', 'worker.json'), { node: 'http://new' });
    put(join(home, 'worker', 'donor.json'), { node: 'http://old' });
    put(join(home, 'project', 'project.key'), seed(4));
    put(join(home, 'queen-key', 'queen.key'), seed(5));
    put(join(home, 'queen', 'projects.json'), { dirs: ['/old'] });
    put(join(home, 'queen', 'queens.json'), { dirs: ['/new'] });
    const lines = await told(async () => {
      await takeUpHome(home);
      await takeUpHome(home);
    });
    const pairs = [['project', 'queen-key'], ['queen/projects.json', 'queen/queens.json'], ['donor', 'worker'], ['worker/donor.key', 'worker/worker.key'], ['worker/donor.json', 'worker/worker.json']];
    expect(lines).toEqual(pairs.map(([old, now]) => `${join(home, old!)} is not used: ${join(home, now!)} is there too, and is the one that counts\n`));
    expect([join('worker', 'worker.key'), join('queen-key', 'queen.key')].map((file) => readFileSync(join(home, file), 'utf8'))).toEqual([seed(2), seed(5)]);
    expect(json(join(home, 'worker', 'worker.json'))).toEqual({ node: 'http://new' });
    expect(readFileSync(join(home, 'donor', 'donor.key'), 'utf8')).toBe(seed(1));
    expect(readFileSync(join(home, 'project', 'project.key'), 'utf8')).toBe(seed(4));
  });

  it('a field of a settings file by both: the new one counts, and it is said once', async () => {
    const path = join(folder(), 'admitted.json');
    put(path, { projects: [late], queens: [queen], donors: [worker] });
    const lines = await told(() => (takeUpAdmitted(path), takeUpAdmitted(path)));
    expect(lines).toEqual([`"projects" in ${path} is not used: "queens" is there too, and is the one that counts\n`]);
    expect(parseAdmitted(readFileSync(path, 'utf8'))).toMatchObject({ queens: [queen], workers: [worker] });
  });

  it('a new folder with nothing in it holds no key: the old one takes its place', async () => {
    const home = folder();
    put(join(home, 'donor', 'donor.key'), seed(1));
    mkdirSync(join(home, 'worker'));
    expect(await told(() => takeUpHome(home))).toEqual([]);
    expect(readFileSync(join(home, 'worker', 'worker.key'), 'utf8')).toBe(seed(1));
  });
});

describe('a path that somebody wrote down', () => {
  it('leads to where the file is now, when it is there, and is left as it is otherwise', () => {
    const home = folder();
    put(join(home, 'worker', 'worker.key'), seed(1));
    put(join(home, 'worker', 'policy.json'), {});
    put(join(home, 'queen-key', 'queen.key'), seed(1));
    expect(nowAt(join(home, 'donor', 'donor.key'))).toBe(join(home, 'worker', 'worker.key'));
    expect(nowAt(join(home, 'donor', 'policy.json'))).toBe(join(home, 'worker', 'policy.json'));
    expect(nowAt(join(home, 'project'))).toBe(join(home, 'queen-key'));
    expect(nowAt(join(home, 'project', 'project.key'))).toBe(join(home, 'queen-key', 'queen.key'));
    expect(nowAt(join(home, 'worker', 'worker.key'))).toBe(join(home, 'worker', 'worker.key'));
    expect(nowAt(join(home, 'donor', 'none'))).toBe(join(home, 'donor', 'none'));
    expect(nowAt('mine.key')).toBe('mine.key');
  });

  it('a key file of any other name is never touched', () => {
    const dir = folder();
    put(join(dir, 'donor.key'), seed(1));
    takeUpKey(join(dir, 'mine.key'));
    expect(readdirSync(dir)).toEqual(['donor.key']);
  });
});

describe('the commands over a home by the older names', { timeout: 30_000 }, () => {
  it('the worker is the same machine: its key, its queens and its node, by either word', () => {
    const home = folder();
    const made = nectary(home, ['worker', '--node', 'http://127.0.0.1:9']);
    const id = keyIn(made.out);
    // As an older Nectary would have left it.
    const text = readFileSync(join(home, 'worker', 'worker.key'), 'utf8');
    const old = folder();
    put(join(old, 'donor', 'donor.key'), text);
    put(join(old, 'donor', 'donor.json'), { node: 'http://127.0.0.1:9', page: '127.0.0.1:0' });
    put(join(old, 'donor', 'policy.json'), POLICY);
    const code = writeCode({ node: 'http://127.0.0.1:9', queen: late });
    for (let time = 0; time < 2; time += 1) {
      const joined = nectary(old, ['join', code, '--host', '--no-start']);
      expect(joined.code, joined.err).toBe(0);
      expect(keyIn(joined.out)).toBe(id);
      expect(Object.keys(json(join(old, 'worker', 'policy.json')).queens)).toEqual([queen, late]);
      expect(existsSync(join(old, 'donor'))).toBe(false);
    }
  });

  it('the queen is the same, that of the home and that of a folder', () => {
    const made = folder();
    const id = keyIn(nectary(made, ['init', '--node', 'http://127.0.0.1:9']).out);
    const text = readFileSync(join(made, 'queen-key', 'queen.key'), 'utf8');

    const home = folder();
    put(join(home, 'project', 'project.key'), text);
    put(join(home, 'project', 'bridge.json'), { node: 'http://127.0.0.1:9', donors: [worker] });
    expect(keyIn(nectary(home, ['init']).out)).toBe(id);
    expect(json(join(home, 'queen-key', 'bridge.json'))).toEqual({ node: 'http://127.0.0.1:9', workers: [worker] });

    const repo = folder();
    put(join(repo, '.nectary', 'project.key'), text);
    put(join(repo, '.nectary', 'bridge.json'), { node: 'http://127.0.0.1:9', donors: [worker] });
    const bridge = nectary(folder(), ['bridge'], { cwd: repo, more: { NECTARY_QUEEN: 'off' } });
    expect(bridge.err).toContain(`nectary bridge for queen ${id}`);
    expect(readdirSync(join(repo, '.nectary')).sort()).toEqual(['.gitignore', 'bridge.json', 'journal', 'queen.key']);
  });

  it('the node lets in who it let in', () => {
    const home = folder();
    put(join(home, 'node', 'admitted.json'), { projects: [queen], donors: [worker] });
    expect(nectary(home, ['init', '--node', 'http://127.0.0.1:7070']).code).toBe(0);
    const { queens, workers } = json(join(home, 'node', 'admitted.json'));
    expect(queens).toHaveLength(2);
    expect(queens[0]).toBe(queen);
    expect(workers).toEqual([worker]);
  });
});

it('the line of an older Nectary is not read as another kind of line: it is told apart, with what to do', () => {
  const code = `nectary1.${Buffer.from(JSON.stringify({ node: 'http://127.0.0.1:9', project: queen, token: 'a'.repeat(43) })).toString('base64url')}`;
  expect(() => readCode(code)).toThrow('older than this one and must be updated: ask for a new line');
  expect(nectary(folder(), ['join', code, '--host'])).toMatchObject({ code: 2, err: expect.stringContaining('must be updated') });
});
