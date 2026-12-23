// From nothing to a job with no file edited by hand, as real processes with a home of their own each.

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readCode, validMs, writeCode } from '../../src/cli/invitation.ts';

const NECTARY = join(import.meta.dirname, '..', '..', 'src', 'cli', 'nectary.ts');
const PROJECT = `ed25519:${'A'.repeat(43)}` as const;
const DONOR = `ed25519:${'B'.repeat(42)}A`;

const dirs: string[] = [];
const running: ChildProcess[] = [];
afterEach(() => {
  for (const child of running.splice(0)) child.kill('SIGKILL');
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function folder(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'nectary-setup-')));
  dirs.push(dir);
  return dir;
}

/** A docker that answers, or one that does not: the outcome must not depend on this machine's. */
function env(home: string, docker = false) {
  const bin = join(home, 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'docker'), docker ? '#!/bin/sh\necho 29.0.0 linux\n' : '#!/bin/sh\necho no daemon >&2\nexit 1\n');
  chmodSync(join(bin, 'docker'), 0o755);
  return { ...process.env, NECTARY_HOME: home, PATH: `${bin}:${process.env.PATH}` };
}

function nectary(home: string, args: string[], { cwd = home, docker = false } = {}) {
  const { status, stdout, stderr } = spawnSync(process.execPath, [NECTARY, ...args], { cwd, env: env(home, docker), encoding: 'utf8', timeout: 20_000, input: '' });
  return { code: status, out: stdout, err: stderr };
}

function up(home: string, args: string[], pattern: RegExp): Promise<{ child: ChildProcess; line: string; said: () => string }> {
  const child = spawn(process.execPath, [NECTARY, ...args], { cwd: home, env: env(home), stdio: ['ignore', 'pipe', 'pipe'] });
  running.push(child);
  return new Promise((resolve, reject) => {
    let said = '';
    const hear = (data: Buffer): void => {
      said += data.toString();
      const line = said.split('\n').find((candidate) => pattern.test(candidate));
      if (line !== undefined) resolve({ child, line, said: () => said });
    };
    child.stdout!.on('data', hear);
    child.stderr!.on('data', hear);
    child.on('exit', (code) => reject(new Error(`ended with ${code}: ${said}`)));
  });
}

const json = (path: string) => JSON.parse(readFileSync(path, 'utf8')) as Record<string, any>;
const codeIn = (text: string): string => /nectary1\.\S+/.exec(text)![0];
const keyIn = (text: string): string => /ed25519:[\w-]+/.exec(text)![0];

describe('from nothing to a job', () => {
  it('init, node, invite, join, accept, with no key id copied: each running piece takes up the rest, and any folder can start a job', async () => {
    const office = folder();
    const first = await up(office, ['node', '--listen', '127.0.0.1:0', '--admitted-every-ms', '50', '--plain'], /listening on/);
    const url = first.line.slice(first.line.indexOf('http'));
    // Port 0 is not where it listens: a real one is remembered as given.
    const settings = join(office, 'node', 'node.json');
    writeFileSync(settings, JSON.stringify({ listen: new URL(url).host }));
    expect(nectary(office, ['init']).out).toContain('the node of this machine lets it in');
    // The node takes the project up by itself, some moment after: until then it gives none for it.
    await expect.poll(() => readCode(codeIn(nectary(office, ['invite']).out)).token, { timeout: 10_000 }).toBeDefined();
    const code = codeIn(nectary(office, ['invite']).out);

    const worker = folder();
    const joined = nectary(worker, ['join', code, '--host', '--no-start']);
    expect(joined.code, joined.err).toBe(0);
    expect(joined.out).toMatch(/the node lets it in[\s\S]*nectary accept\n/);
    const donor = keyIn(joined.out);
    // The node says so at once: started before the project accepted it, it is not refused.
    await up(worker, ['donor', '--claim-every-ms', '100', '--plain'], /connected to the node/);
    expect(nectary(office, ['accept']).out).toContain(`accepted ${donor}, which joined with invitation`);

    // The code is used up: again on that machine it is good, on another it is not, and nothing runs there.
    expect(nectary(worker, ['join', code, '--no-start']).code).toBe(0);
    const late = nectary(folder(), ['join', code, '--host']);
    expect(late).toMatchObject({ code: 2, err: expect.stringContaining('used by another machine') });
    const { token } = readCode(code);
    for (const name of readdirSync(join(office, 'node'))) expect(readFileSync(join(office, 'node', name)).includes(token!), name).toBe(false);
    expect(first.said()).not.toContain(token);

    const anywhere = folder();
    const run = (...args: string[]) => nectary(office, ['jobs', ...args], { cwd: anywhere });
    const started = run('start', '--', 'echo', 'hello');
    expect(started.code, started.err).toBe(0);
    const id = started.out.trim();
    const waited = run('wait', id, '--max-s', '30');
    expect(waited.code, waited.out + waited.err).toBe(0);
    expect(run('result', id).out).toContain('hello');
    expect(existsSync(join(anywhere, '.nectary'))).toBe(false);

    // A donor the project took out does not come back by an accept that names nobody.
    const project = join(office, 'project', 'bridge.json');
    expect(json(project).donors).toEqual([donor]);
    writeFileSync(project, JSON.stringify({ ...json(project), donors: [] }));
    expect(nectary(office, ['accept']).out).toContain('no new machine');
    expect(json(project).donors).toEqual([]);
  }, 90_000);

  it('the MCP server starts with no flags and no donor yet; with no project it says what to do', () => {
    const home = folder();
    const cwd = folder();
    expect(nectary(home, ['bridge'], { cwd })).toMatchObject({ code: 2, err: expect.stringContaining('nectary init') });
    nectary(home, ['init']);
    expect(nectary(home, ['bridge'], { cwd })).toMatchObject({ code: 0, err: expect.stringContaining('nectary bridge for project') });
  });
});

describe('a node run from its page', () => {
  it('nectary node lets a project in, shows its invitation and blocks a donor, each at once, and the token is in no log', async () => {
    const home = folder();
    expect(nectary(home, ['node', 'show'])).toMatchObject({ code: 2, err: expect.stringContaining('nectary node') });
    // The period is long on purpose: what is changed from the page does not wait for it.
    const node = await up(home, ['node', '--listen', '127.0.0.1:0', '--admitted-every-ms', '600000', '--plain'], /its page is on/);
    const url = /listening on (\S+)/.exec(node.said())![1]!;
    const run = (...args: string[]) => nectary(home, ['node', ...args]);
    const shown = () => JSON.parse(run('show', '--json').out) as Record<string, any>;

    const queen = folder();
    const project = keyIn(nectary(queen, ['init', '--node', url]).out);
    expect(run('let-in', project, '--project').out).toContain('is let in');
    expect(run('let-in', project, '--project').out).toContain('was already let in');
    const worker = folder();
    const code = codeIn(shown().projects[0].invitation);
    const donor = keyIn(nectary(worker, ['join', code, '--host', '--no-start']).out);
    await up(worker, ['donor', '--claim-every-ms', '100', '--plain'], /working for/);
    await expect.poll(() => shown().waiting.map((one: { key: string }) => one.key), { timeout: 10_000 }).toEqual([donor]);

    // With no token in the code it is as ever: a person lets the key in.
    expect(run('let-in', donor).out).toContain('is let in');
    nectary(queen, ['accept', donor]);
    const jobs = (...args: string[]) => nectary(queen, ['jobs', ...args]);
    const id = jobs('start', '--', 'echo', 'hello').out.trim();
    expect(jobs('wait', id, '--max-s', '20').code).toBe(0);
    expect(run('show').out).toMatch(new RegExp(`${donor}  online[\\s\\S]*ended: 1 done`));
    expect(run('block', donor).out).toContain('is out');
    expect(json(join(home, 'node', 'admitted.json'))).toMatchObject({ projects: [project], donors: [] });
    expect(run('block', 'ed25519:x').code).toBe(2);

    const given = run('invite', project, '--valid', '3d');
    expect(given.err).toContain('good for 72h');
    const invitation = shown().invitations[0].id.slice(0, 8);
    expect(run('show').out).toMatch(new RegExp(`${invitation}  \\w+  open for`));
    expect(run('take-back', invitation).out).toContain('lets nobody in');
    expect(nectary(folder(), ['join', codeIn(given.out), '--host'])).toMatchObject({ code: 2, err: expect.stringContaining('taken back') });
    expect(run('invite', project, '--valid', '31d').code).toBe(2);

    const page = join(home, 'node', 'page.json');
    const { token } = json(page);
    expect(run('page').out.trim()).toBe(`${json(page).url}/#${token}`);
    expect(statSync(page).mode & 0o077).toBe(0);
    await expect.poll(() => node.said()).toContain(`blocked from the page: donor`);
    expect(node.said()).not.toContain(token);
    const { token: unused } = readCode(codeIn(run('invite', project).out));
    // Kept, so an address its owner saved is still good after a restart; port 0 aside.
    node.child.kill('SIGTERM');
    await new Promise((resolve) => node.child.once('exit', resolve));
    expect(run('show')).toMatchObject({ code: 2, err: expect.stringContaining('does the node run?') });
    const again = await up(home, ['node', '--listen', '127.0.0.1:0', '--invited-only', '--plain'], /its page is on/);
    expect(json(page).token).toBe(token);

    // An invitation given before is still good, and the blocked donor, that still asks, is no longer listed.
    const now = /listening on (\S+)/.exec(again.said())![1]!;
    const late = nectary(folder(), ['join', writeCode({ node: now, project, token: unused! }), '--host', '--no-start']);
    expect(late.out).toContain('the node lets it in');
    expect(shown()).toMatchObject({ invited_only: true, waiting: [], donors: [{ key: keyIn(late.out) }] });
    expect(run('show').out).toContain('no invitation is refused');
    expect(json(join(home, 'node', 'node.json'))['invited-only']).toBe(true);
  }, 90_000);

  it('a page that cannot be opened does not keep the node from working, and one off this machine is refused', async () => {
    const home = folder();
    mkdirSync(join(home, 'node'));
    writeFileSync(join(home, 'node', 'page.json'), '{}', { mode: 0o600 });
    const { said } = await up(home, ['node', '--listen', '127.0.0.1:0', '--plain'], /no page:/);
    expect(said()).toContain('listening on');
    expect(nectary(folder(), ['node', '--listen', '127.0.0.1:0', '--page', '0.0.0.0:7080'])).toMatchObject({ code: 2, err: expect.stringContaining('this machine only') });
  });
});

describe('two nodes', () => {
  it('each home has a project, keys let in and donors of its own, and the tools of each are told apart', () => {
    const [one, two] = [folder(), folder()];
    nectary(one, ['init', '--node', 'http://127.0.0.1:7070']);
    const other = nectary(two, ['init', '--node', 'http://127.0.0.1:7071']);
    expect(other.out).toMatch(new RegExp(`mcp add nectary-\\S+ -s user -e NECTARY_HOME=${two} `));
    nectary(two, ['accept', DONOR]);
    expect(json(join(one, 'node', 'admitted.json')).donors).toEqual([]);
    expect(json(join(two, 'node', 'admitted.json')).donors).toEqual([DONOR]);
    expect(json(join(one, 'project', 'bridge.json')).donors).toEqual([]);
    expect(json(join(two, 'project', 'bridge.json')).node).toBe('http://127.0.0.1:7071');
    expect(json(join(one, 'node', 'admitted.json')).projects).not.toEqual(json(join(two, 'node', 'admitted.json')).projects);
  });

  it('a folder with a project of its own uses that one, on the node it names, and that node is not taken for the one here', () => {
    const home = folder();
    const cwd = folder();
    mkdirSync(join(home, 'node'));
    writeFileSync(join(home, 'node', 'node.json'), JSON.stringify({ listen: '127.0.0.1:7070' }));
    const shared = keyIn(nectary(home, ['init'], { cwd }).out);
    const own = nectary(home, ['init', '--here', '--node', 'http://127.0.0.1:7071'], { cwd });
    expect(own.out).toContain('give that key id to whoever runs');
    expect(json(join(home, 'node', 'admitted.json')).projects).toEqual([shared]);
    expect(nectary(home, ['bridge'], { cwd }).err).toContain(keyIn(own.out));
    expect(nectary(home, ['bridge']).err).toContain(shared);
  });
});

describe('invite', () => {
  it('gives the public URL of the node here, while the project goes on by the local one', () => {
    const home = folder();
    nectary(home, ['init']);
    expect(nectary(home, ['invite']).err).toContain('is this machine only');
    mkdirSync(join(home, 'node'), { recursive: true });
    writeFileSync(join(home, 'node', 'node.json'), JSON.stringify({ 'public-url': ['https://old.example', 'https://node.example'] }));
    const said = nectary(home, ['invite']);
    expect(said.err).not.toContain('is this machine only');
    // No node runs: the code is still good, for a person to let the key in.
    expect(said.err).toContain('with no token for the node');
    expect(readCode(codeIn(said.out)).token).toBeUndefined();
    expect(readCode(codeIn(said.out)).node).toBe('https://node.example');
    expect(json(join(home, 'project', 'bridge.json')).node).toBe('http://127.0.0.1:7070');
  });

  it('a code that is cut, changed, or names a node in the clear is refused', () => {
    const code = writeCode({ node: 'https://node.example', project: PROJECT });
    expect(readCode(code)).toEqual({ node: 'https://node.example', project: PROJECT });
    expect(() => readCode(code.slice(0, -6))).toThrow('copy it whole');
    expect(() => readCode('hello')).toThrow('not an invitation');
    expect(() => readCode(writeCode({ node: 'http://node.example', project: PROJECT }))).toThrow('https only');
    expect(() => readCode(writeCode({ node: 'https://node.example', project: PROJECT, token: 'short' }))).toThrow('copy it whole');
  });

  it('is good for as long as it says, and for no time that makes no sense', () => {
    expect(['30m', '8h', '3d', '1h'].map(validMs)).toEqual([1_800_000, 28_800_000, 259_200_000, 3_600_000]);
    expect(['', '0h', '5', 'h', '1w', '-1h', '1.5h'].map(validMs)).toEqual(Array(7).fill(null));
  });

  it('with a token, on a node of before that knows none, joins as with no token', async () => {
    const old = createServer((_req, res) => void res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { code: 'not_found', message: 'no route' } })));
    await new Promise<void>((done) => old.listen(0, '127.0.0.1', done));
    try {
      const code = writeCode({ node: `http://127.0.0.1:${(old.address() as AddressInfo).port}`, project: PROJECT, token: 'a'.repeat(43), secret: 'b'.repeat(43) });
      const { said } = await up(folder(), ['join', code, '--host', '--no-start'], /nectary accept ed25519:/);
      expect(said()).not.toContain('the node lets it in');
    } finally {
      old.close();
    }
  });
});

describe('join', () => {
  const code = writeCode({ node: 'https://node.example', project: PROJECT });
  const policyOf = (home: string) => json(join(home, 'donor', 'policy.json'));

  it('never lends the machine itself unless its owner says so', () => {
    const home = folder();
    expect(nectary(home, ['join', code, '--no-start'])).toMatchObject({ code: 2, err: expect.stringContaining('add --host') });
    expect(nectary(home, ['join', code, '--no-start', '--agent', 'claude'], { docker: true })).toMatchObject({ code: 2, err: expect.stringContaining('add --host') });
    expect(nectary(home, ['join', code, '--no-start', '--host', '--agent', 'codex'])).toMatchObject({ code: 2, err: expect.stringContaining('--any-command') });
    expect(existsSync(join(home, 'donor', 'policy.json'))).toBe(false);
    expect(nectary(home, ['join', code, '--no-start'], { docker: true }).code).toBe(0);
    expect(policyOf(home).projects).toEqual({ [PROJECT]: { kinds: ['command'], sandboxes: ['docker'] } });
  });

  it('lends an agent as asked, in files only their owner reads', () => {
    const home = folder();
    nectary(home, ['join', code, '--no-start', '--host', '--agent', 'claude', '--any-command', '--egress', 'github.com']);
    expect(policyOf(home)).toMatchObject({
      projects: { [PROJECT]: { kinds: ['command', 'agent'], sandboxes: ['host'], agent_tools: ['Bash'] } },
      adapters: ['claude'],
      egress: ['github.com'],
    });
    for (const file of ['donor.key', 'policy.json', 'donor.json']) expect(statSync(join(home, 'donor', file)).mode & 0o077, file).toBe(0);
  });

  it('again with a new address keeps the key, what was lent and what its owner wrote', () => {
    const home = folder();
    const before = nectary(home, ['join', code, '--no-start', '--host', '--agent', 'claude']);
    const file = join(home, 'donor', 'policy.json');
    const written = { ...policyOf(home), slots: 3 };
    writeFileSync(file, JSON.stringify(written));
    const after = nectary(home, ['join', writeCode({ node: 'https://new.example', project: PROJECT }), '--no-start']);
    expect(after.out).toContain('the node is now https://new.example');
    expect(keyIn(after.out)).toBe(keyIn(before.out));
    expect(policyOf(home)).toEqual(written);
    expect(json(join(home, 'donor', 'donor.json')).node).toBe('https://new.example');
  });
});

describe('accept', () => {
  it('takes key ids only, never the project itself, and one twice counts once', () => {
    const home = folder();
    expect(nectary(home, ['accept', DONOR])).toMatchObject({ code: 2, err: expect.stringContaining('nectary init') });
    const own = keyIn(nectary(home, ['init']).out);
    expect(nectary(home, ['accept', 'ed25519:x']).code).toBe(2);
    expect(nectary(home, ['accept', own]).code).toBe(2);
    nectary(home, ['accept', DONOR]);
    nectary(home, ['accept', DONOR]);
    expect(json(join(home, 'project', 'bridge.json')).donors).toEqual([DONOR]);
    expect(json(join(home, 'node', 'admitted.json')).donors).toEqual([DONOR]);
  });
});
