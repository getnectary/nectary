// `nectary` as its users run it: real processes, each over a home folder of its own.

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanUp, env, folder as home } from './homes.ts';

const NECTARY = join(import.meta.dirname, '..', '..', 'src', 'cli', 'nectary.ts');
const URL_HERE = 'http://127.0.0.1:1';

const dirs: string[] = [];
const running: ChildProcess[] = [];
/** For what names no --home: never that of whoever runs the tests. */
let usual: string;
beforeEach(() => void (usual = home()));
afterEach(() => {
  for (const child of running.splice(0)) child.kill('SIGKILL');
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  cleanUp();
});

function folder(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'nectary-one-')));
  dirs.push(dir);
  return dir;
}

function nectary(args: string[], cwd = tmpdir()) {
  const { status, stdout, stderr } = spawnSync(process.execPath, [NECTARY, ...args], { cwd, env: env(usual), encoding: 'utf8', timeout: 20_000 });
  return { code: status, out: stdout, err: stderr };
}

/** Starts a command that goes on, and waits for the line that says it is up. */
function up(program: string, args: string[], pattern: RegExp): Promise<{ child: ChildProcess; line: string }> {
  const child = spawn(process.execPath, [program, ...args], { env: env(usual), stdio: ['ignore', 'pipe', 'pipe'] });
  running.push(child);
  return new Promise((resolve, reject) => {
    let said = '';
    const hear = (data: Buffer): void => {
      said += data.toString();
      const line = said.split('\n').find((candidate) => pattern.test(candidate));
      if (line !== undefined) resolve({ child, line });
    };
    child.stdout!.on('data', hear);
    child.stderr!.on('data', hear);
    child.on('exit', (code) => reject(new Error(`ended with ${code}: ${said}`)));
  });
}

const stopped = (child: ChildProcess): Promise<void> => new Promise((resolve) => (child.on('exit', () => resolve()), child.kill('SIGTERM')));
const json = (path: string) => JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;

// Each starts several processes: on a busy machine that takes its time.
describe('nectary, one command for every piece', { timeout: 30_000 }, () => {
  it('a worker and a node set up from nothing, called through a link, run a job; the second start needs no flags', async () => {
    const home = folder();
    const repo = folder();
    const link = join(folder(), 'nectary');
    symlinkSync(NECTARY, link);
    const first = await up(link, ['node', '--home', home, '--listen', '127.0.0.1:0', '--plain'], /listening on/);
    const url = first.line.slice(first.line.indexOf('http'));

    const made = nectary(['worker', '--home', home, '--node', url]);
    expect(made.code).toBe(0);
    const worker = /ed25519:\S+/.exec(made.out)![0];
    const jobs = (...args: string[]) => nectary(['jobs', ...args, '--node', url, '--donor', worker], repo);
    // Makes the queen's key; the node does not let it in yet.
    expect(jobs('workers').code).toBe(2);
    const bridge = spawnSync(process.execPath, [link, 'bridge', '--node', url, '--donor', worker], { cwd: repo, env: env(usual), input: '', encoding: 'utf8', timeout: 20_000 });
    const queen = /ed25519:\S+/.exec(bridge.stderr)![0];

    writeFileSync(join(home, 'node', 'admitted.json'), JSON.stringify({ queens: [queen], workers: [worker] }));
    const policy = join(home, 'worker', 'policy.json');
    writeFileSync(policy, JSON.stringify({ ...json(policy), queens: { [queen]: { kinds: ['command'], sandboxes: ['host'] } } }));
    await stopped(first.child);
    const port = new URL(url).port;
    await up(link, ['node', '--home', home, '--listen', `127.0.0.1:${port}`, '--plain'], /listening on/);
    await up(link, ['worker', '--home', home, '--page', '127.0.0.1:0', '--claim-every-ms', '100', '--plain'], new RegExp(`working for ${url}`));

    // The bridge left the node and the worker in the queen: no flags here either.
    const id = nectary(['jobs', 'start', '--', 'echo', 'hello'], repo).out.trim();
    expect(id).toMatch(/^[0-9a-f]{32}$/);
    expect(nectary(['jobs', 'wait', id, '--max-s', '15'], repo).code).toBe(0);
    expect(nectary(['jobs', 'result', id], repo).out).toContain('hello');
    expect(json(join(home, 'worker', 'worker.json'))).toEqual({ node: url, page: '127.0.0.1:0' });
  }, 60_000);

  it('the first start of a worker makes a key and a policy that lets nobody in, both its owner\'s alone, and a second one changes neither', () => {
    const home = folder();
    const dir = join(home, 'worker');
    expect(nectary(['worker', '--home', home])).toMatchObject({ code: 2, err: expect.stringContaining('--node <url> is required the first time') });
    expect(nectary(['worker', '--home', home, '--node', URL_HERE]).out).toMatch(/works for nobody yet/);
    expect(json(join(dir, 'policy.json'))).toMatchObject({ queens: {}, adapters: [], egress: [], slots: 1 });
    for (const file of ['worker.key', 'policy.json', 'worker.json']) expect(statSync(join(dir, file)).mode & 0o077, file).toBe(0);
    const before = readFileSync(join(dir, 'worker.key'), 'utf8');
    rmSync(join(dir, 'policy.json'));
    nectary(['worker', '--home', home]);
    expect(readFileSync(join(dir, 'worker.key'), 'utf8')).toBe(before);
  });

  it('flags are remembered with whole paths, a new one takes the place of the old, and the ones for one start are not', () => {
    const home = folder();
    const cwd = folder();
    const file = join(home, 'worker', 'worker.json');
    nectary(['worker', '--home', home, '--node', URL_HERE, '--policy', 'mine.json', '--claude', 'claude-2', '--plain', '--claim-every-ms', '5'], cwd);
    expect(json(file)).toEqual({ node: URL_HERE, policy: join(cwd, 'mine.json'), claude: 'claude-2' });
    expect(existsSync(join(cwd, 'mine.json'))).toBe(true);
    rmSync(join(cwd, 'mine.json'));
    nectary(['worker', '--home', home, '--node', 'http://127.0.0.1:2']);
    expect(json(file)).toEqual({ node: 'http://127.0.0.1:2', policy: join(cwd, 'mine.json'), claude: 'claude-2' });
  });

  it('a settings file with what is not a flag, or not of its kind, is refused by name', () => {
    const home = folder();
    mkdirSync(join(home, 'worker'));
    for (const [text, why] of [['{"nod": "x"}', '"nod" is not a flag'], ['{"node": 7}', '"node" must be a string'], ['{"plain": true}', '"plain" is not a flag'], ['[]', 'not a list of flags'], ['{', 'worker.json']] as const) {
      writeFileSync(join(home, 'worker', 'worker.json'), text);
      expect(nectary(['worker', '--home', home]), text).toMatchObject({ code: 2, err: expect.stringContaining(why) });
    }
  });

  it('the env file of an agent CLI beside the policy is used, and said, so the CLI never works with another login unnoticed', () => {
    const home = folder();
    nectary(['worker', '--home', home, '--node', URL_HERE]);
    writeFileSync(join(home, 'worker', 'claude.env'), 'A=b\n', { mode: 0o644 });
    // Others can read it: the worker refuses to start, which shows the file reached it.
    const refused = nectary(['worker', '--home', home]);
    expect(refused).toMatchObject({ code: 2, err: expect.stringMatching(/claude gets the variables of .*claude\.env[\s\S]*others can read it/) });
  });

  it('keys given to a node go into its list the first time; later they are refused, so none comes back that was taken out', async () => {
    const home = folder();
    const key = `ed25519:${'A'.repeat(43)}`;
    const { child } = await up(NECTARY, ['node', '--home', home, '--listen', '127.0.0.1:0', '--plain', '--donor', key], /listening on/);
    await stopped(child);
    expect(json(join(home, 'node', 'admitted.json'))).toEqual({ queens: [], workers: [key] });
    expect(json(join(home, 'node', 'node.json'))).toEqual({ listen: '127.0.0.1:0' });
    expect(nectary(['node', '--home', home, '--donor', key])).toMatchObject({ code: 2, err: expect.stringContaining('add them there') });
  });

  it('has a help of its own for each command, within 80 columns, with the flags of a node and of a worker', () => {
    const helpOf = (command: string): string => {
      const ran = nectary([command, '--help']);
      expect(ran.code, ran.err).toBe(0);
      for (const line of ran.out.split('\n')) expect(line.length, line).toBeLessThanOrEqual(80);
      return ran.out;
    };
    const node = helpOf('node');
    for (const said of ['the switchboard', 'node let-in <key>', 'node reset-password', '--max-gb <n>', '--behind-proxy']) expect(node).toContain(said);
    expect(node).not.toContain('invite queen');
    const worker = helpOf('worker');
    for (const said of ['start, stop', 'reset-password', '--open-page <address>', '--policy <file>']) expect(worker).toContain(said);
    expect(worker).not.toContain('switchboard');
    expect(helpOf('connect')).toMatch(/connect <node> \[name\]\n[\s\S]*connect <node> \[name\] --for <queen>[\s\S]*--wait/);
    for (const command of ['try', 'queen', 'top', 'image', 'init', 'invite', 'join', 'accept', 'allow']) expect(helpOf(command).split('\n').length, command).toBeGreaterThan(3);
  });

  it('takes worker and donor for the same command: one help, one refusal, one folder and key', () => {
    const help = nectary(['worker', '--help']);
    expect(help.code, help.err).toBe(0);
    expect(help.out).toContain('  worker    this machine');
    expect(help.out).toContain('jobs that wait for its owner to say yes');
    expect(nectary(['donor', '--help'])).toEqual(help);
    expect(nectary(['worker', 'strat'])).toEqual(nectary(['donor', 'strat']));

    const home = folder();
    const made = nectary(['worker', '--home', home, '--node', URL_HERE]);
    expect(made.code, made.err).toBe(0);
    // Asked how it is and not run again: once it has a node, the bare command goes on for good.
    expect(existsSync(join(home, 'worker', 'worker.key'))).toBe(true);
    expect(existsSync(join(home, 'donor'))).toBe(false);
    expect(nectary(['worker', 'status', '--home', home, '--json'])).toEqual(nectary(['donor', 'status', '--home', home, '--json']));
  });

  it('shows the new words in its help, and says once that the old ones are understood', () => {
    const { out } = nectary(['--help']);
    expect(out).toContain('invite worker [name]');
    expect(out.match(/still understood/g)).toHaveLength(1);
    expect(out.match(/donor/g)).toHaveLength(4);
    expect(out.match(/project/g)).toHaveLength(2);
  });

  it('takes --worker beside --donor, both in one line too', () => {
    const home = folder();
    writeFileSync(join(home, 'admitted.json'), '{"queens":[],"workers":[]}');
    const refused = (...flags: string[]) => nectary(['node', '--home', home, '--admitted', join(home, 'admitted.json'), ...flags]);
    const key = 'ed25519:' + 'A'.repeat(43);
    expect(refused('--worker', key)).toMatchObject({ code: 2, err: expect.stringContaining('add them there') });
    expect(refused('--donor', key)).toEqual(refused('--worker', key));
    expect(refused('--project', key)).toEqual(refused('--queen', key));

    // Each flag names one worker, and neither hides the other.
    const repo = folder();
    const workers = [1, 2].map((n) => /ed25519:\S+/.exec(nectary(['worker', '--home', join(home, `${n}`), '--node', URL_HERE]).out)![0]);
    const bridge = spawnSync(process.execPath, [NECTARY, 'bridge', '--node', URL_HERE, '--worker', workers[0]!, '--donor', workers[1]!], { cwd: repo, env: env(usual), input: '', encoding: 'utf8', timeout: 20_000 });
    expect(bridge.status, bridge.stderr).toBe(0);
    expect((json(join(repo, '.nectary', 'bridge.json')).workers as string[]).toSorted()).toEqual(workers.toSorted());
  });

  it('names the words there are to whoever mistypes one of a node or a worker', () => {
    expect(nectary(['worker', 'strat'])).toMatchObject({ code: 2, err: 'no strat in nectary worker: start, stop, status, top, page, reset-password, or nothing, which runs it here\n' });
    expect(nectary(['node', 'letin'])).toMatchObject({ code: 2, err: expect.stringContaining('page, show, let-in, block, take-back, reset-password') });
  });

  it('ends quietly when whoever read what it prints is gone', () => {
    const { stderr } = spawnSync('sh', ['-c', `'${process.execPath}' '${NECTARY}' --help | true`], { env: env(usual), encoding: 'utf8', timeout: 20_000 });
    expect(stderr).toBe('');
  });

  it('says which commands there are, and refuses any other', () => {
    expect(nectary(['--help'])).toMatchObject({ code: 0, out: expect.stringContaining('Usage: nectary <command>') });
    // It is read in a terminal as narrow as any: no line of it is cut or wrapped there.
    for (const line of nectary(['--help']).out.split('\n')) expect(line.length, line).toBeLessThanOrEqual(80);
    expect(nectary([]).code).toBe(2);
    expect(nectary(['jobs', '--help']).out).toMatch(/^Usage: nectary jobs <command>/);
    expect(nectary(['fly'])).toMatchObject({ code: 2, err: expect.stringContaining('no command fly') });
  });
});
