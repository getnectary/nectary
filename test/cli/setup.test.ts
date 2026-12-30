// From nothing to a job with no file edited by hand, as real processes with a home of their own each.

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readCode, validMs, writeCode } from '../../src/cli/invitation.ts';
import { parsePolicy, readAddress } from '../../src/worker/index.ts';
import { cleanUp, codeIn, folder, json, keyIn, nectary, up } from './homes.ts';

const QUEEN = `ed25519:${'A'.repeat(43)}` as const;
const WORKER = `ed25519:${'B'.repeat(42)}A`;

afterEach(cleanUp);

describe('from nothing to a job', { timeout: 30_000 }, () => {
  it('init, node, invite, join, with no key id copied and nothing to accept: each running piece takes up the rest, and any folder can start a job', async () => {
    const office = folder();
    const first = await up(office, ['node', '--listen', '127.0.0.1:0', '--admitted-every-ms', '50', '--plain'], /listening on/);
    const url = first.line.slice(first.line.indexOf('http'));
    // Port 0 is not where it listens: a real one is remembered as given.
    const settings = join(office, 'node', 'node.json');
    writeFileSync(settings, JSON.stringify({ listen: new URL(url).host }));
    expect(nectary(office, ['init']).out).toContain('the node of this machine lets it in');
    // The node takes the queen up by itself, some moment after: until then it gives none for it.
    await expect.poll(() => readCode(codeIn(nectary(office, ['invite', 'worker']).out)).token, { timeout: 10_000 }).toBeDefined();
    const code = codeIn(nectary(office, ['invite', 'worker', 'linux']).out);

    const workerHome = folder();
    const joined = nectary(workerHome, ['join', code, '--host', '--no-start']);
    expect(joined.code, joined.err).toBe(0);
    expect(joined.out).toContain('sends it work from now on');
    expect(joined.out).not.toContain('nectary accept');
    const worker = keyIn(joined.out);
    // The node says so at once: started before the queen accepted it, it is not refused.
    await up(workerHome, ['worker', '--claim-every-ms', '100', '--plain'], /connected to the node/);

    // The code is used up: again on that machine it is good, on another it is not, and nothing runs there.
    expect(nectary(workerHome, ['join', code, '--no-start']).code).toBe(0);
    const late = nectary(folder(), ['join', code, '--host']);
    expect(late).toMatchObject({ code: 2, err: expect.stringContaining('used by another machine') });
    const { token } = readCode(code);
    for (const name of readdirSync(join(office, 'node'))) expect(readFileSync(join(office, 'node', name)).includes(token!), name).toBe(false);
    expect(first.said()).not.toContain(token);

    const anywhere = folder();
    const run = (...args: string[]) => nectary(office, ['jobs', ...args], { cwd: anywhere });
    // Said once, before its first job, by the name it was invited by: the job that finds it does not go to it.
    const found = run('start', '--', 'echo', 'hello');
    expect(found.code).not.toBe(0);
    expect(found.err).toMatch(/New since: linux, worker \w{12}, joined with invitation/);
    const started = run('start', '--', 'echo', 'hello');
    expect(started.code, started.err).toBe(0);
    expect(started.err).not.toContain('linux');
    const workers = run('workers');
    expect(workers.err).not.toContain('new:');
    expect(workers.out).toMatch(/^linux, worker \w{12}, is online/);
    const id = started.out.trim();
    const waited = run('wait', id, '--max-s', '30');
    expect(waited.code, waited.out + waited.err).toBe(0);
    expect(run('result', id).out).toContain('hello');
    expect(existsSync(join(anywhere, '.nectary'))).toBe(false);

    // A worker the queen took out does not come back by an accept that names nobody.
    const queen = join(office, 'queen-key', 'bridge.json');
    expect(json(queen).workers).toEqual([worker]);
    writeFileSync(queen, JSON.stringify({ ...json(queen), workers: [] }));
    expect(run('workers').out).toBe('');
    expect(nectary(office, ['accept']).out).toContain('no new machine');
    expect(json(queen).workers).toEqual([]);
  }, 90_000);

  it('the MCP server starts with no flags and no worker yet; with no queen it says what to do', () => {
    const home = folder();
    const cwd = folder();
    expect(nectary(home, ['bridge'], { cwd })).toMatchObject({ code: 2, err: expect.stringContaining('nectary init') });
    nectary(home, ['init']);
    expect(nectary(home, ['bridge'], { cwd })).toMatchObject({ code: 0, err: expect.stringContaining('nectary bridge for queen') });
  });
});

describe('a node that made its own certificate', { timeout: 30_000 }, () => {
  it('one line on each machine and nothing else: no file copied, no variable set, no key id read out', async () => {
    const [house, laptop, workerHome] = [folder(), folder(), folder()];
    const node = await up(house, ['node', '--own-certificate', '--listen', '127.0.0.1:0', '--plain'], /nectary invite queen prints/);
    const address = /listening on (\S+)/.exec(node.said())![1]!;
    const { url, pin } = readAddress(address);
    expect(url).toMatch(/^https:/);
    expect(statSync(join(house, 'node', 'tls.key')).mode & 0o077).toBe(0);

    const code = codeIn(nectary(house, ['invite', 'queen', 'laptop']).out);
    expect(readCode(code)).toEqual({ node: address, token: expect.any(String) });
    const connected = nectary(laptop, ['join', code]);
    expect(connected.code, connected.err).toBe(0);
    expect(readFileSync(join(laptop, 'claude.txt'), 'utf8')).toMatch(new RegExp(`^mcp add nectary-\\S+ -s user -e NECTARY_HOME=${laptop} -- node \\S+nectary.ts bridge\n$`));
    // The same line again changes nothing, the tools Claude Code has included; on another machine it is used up.
    const again = nectary(laptop, ['join', code]);
    expect(again).toMatchObject({ code: 0, out: expect.stringContaining('they stay') });
    // The skills that say how to send work well come with the tools, once; one its owner changed is theirs.
    const skill = (name: string) => join(laptop, 'claude', 'skills', name, 'SKILL.md');
    expect(connected.out).toContain('Claude Code has the skills nectary-agent and nectary-orchestrate');
    expect(readFileSync(skill('nectary-agent'), 'utf8')).toMatch(/^---\nname: nectary-agent\n/);
    expect(again.out).toContain('has the skills nectary-agent and nectary-orchestrate already');
    writeFileSync(skill('nectary-agent'), 'mine\n');
    expect(nectary(laptop, ['join', code]).out).toMatch(/nectary-agent in \S+ is your own, and stays/);
    expect(readFileSync(skill('nectary-agent'), 'utf8')).toBe('mine\n');
    expect(keyIn(again.out)).toBe(keyIn(connected.out));
    expect(nectary(folder(), ['join', code])).toMatchObject({ code: 2, err: expect.stringContaining('used by another machine') });

    const joining = codeIn(nectary(laptop, ['invite', 'worker', 'linux']).out);
    // One command for both codes, and each takes its own flags only; with no word after it, invite says the two there are.
    expect(nectary(folder(), ['join', code, '--host'])).toMatchObject({ code: 2, err: expect.stringContaining('--host') });
    expect(nectary(laptop, ['invite'])).toMatchObject({ code: 2, err: expect.stringContaining('nectary invite queen [name], where the node runs') });
    expect(nectary(laptop, ['invite', 'queen'])).toMatchObject({ code: 2, err: expect.stringContaining('goes on the machine of the node') });
    expect(nectary(workerHome, ['join', joining, '--host', '--no-start']).code).toBe(0);
    expect(json(join(workerHome, 'worker', 'worker.json'))).toMatchObject({ node: address });
    await up(workerHome, ['worker', '--claim-every-ms', '100', '--plain'], /connected to the node/);

    const jobs = (...args: string[]) => nectary(laptop, ['jobs', ...args]);
    writeFileSync(join(laptop, 'words.txt'), 'hello');
    expect(jobs('workers').err).toContain('new: linux');
    const started = jobs('start', '--file', 'words.txt', '--', 'cp', 'words.txt', 'out/back.txt');
    expect(started.code, started.err).toBe(0);
    const id = started.out.trim();
    expect(jobs('wait', id, '--max-s', '30').code).toBe(0);
    expect(jobs('get', id, 'back.txt').out).toBe('hello');
    const shown = JSON.parse(nectary(house, ['node', 'show', '--json']).out) as Record<string, any>;
    expect(shown).toMatchObject({ url: address, queens: [{ name: 'laptop' }], workers: [{ name: 'linux', online: true }], waiting: [] });

    // Its key is its file: started again it is the same node to all of them.
    node.child.kill('SIGTERM');
    await new Promise((resolve) => node.child.once('exit', resolve));
    const back = await up(house, ['node', '--listen', new URL(url).host, '--plain'], /listening on/);
    expect(back.line).toContain(`#${pin}`);
    expect(jobs('workers').code).toBe(0);
  }, 90_000);

  it('with no code: each machine asks, a person at the node lets it in, and the queen takes the worker that asked for her', async () => {
    const [house, laptop, workerHome] = [folder(), folder(), folder()];
    const node = await up(house, ['node', '--own-certificate', '--listen', '127.0.0.1:0', '--admitted-every-ms', '50', '--plain'], /nectary invite queen prints/);
    const address = /listening on (\S+)/.exec(node.said())![1]!;
    const { url, pin } = readAddress(address);
    const print = /its key, for whoever connects to compare: (\w{12})/.exec(node.said())![1]!;

    // Nobody to ask, and the key not compared: nothing is done.
    expect(nectary(laptop, ['connect', url, 'laptop'])).toMatchObject({ code: 2, err: expect.stringContaining(`shows the key ${print}`) });
    expect(existsSync(join(laptop, 'queen-key'))).toBe(false);
    expect(nectary(laptop, ['connect', url, 'laptop', '--host'])).toMatchObject({ code: 2, err: expect.stringContaining('--for <queen>') });

    const asking = await up(laptop, ['connect', url, 'laptop', '--yes', '--no-claude'], /waiting/);
    const queen = /let in as a queen called laptop, key (\w{12})/.exec(asking.said())![1]!;
    expect(nectary(house, ['node', 'show']).out).toContain(`queen laptop, ${queen}`);
    expect(nectary(house, ['node', 'let-in', 'nobody'])).toMatchObject({ code: 2, err: expect.stringContaining('nobody that asks') });
    expect(nectary(house, ['node', 'let-in', 'laptop']).out).toContain(`queen laptop, ${queen} is let in`);
    await expect.poll(() => asking.said(), { timeout: 15_000 }).toContain(`nectary connect ${url} <name> --for ${queen}`);
    expect(json(join(laptop, 'queen-key', 'bridge.json'))).toEqual({ node: `${url}#${pin}`, workers: [] });

    const lending = await up(workerHome, ['connect', url, 'linux', '--for', 'laptop', '--yes', '--host', '--no-start'], /waiting/);
    expect(nectary(house, ['node', 'show']).out).toContain('to work for laptop');
    expect(nectary(house, ['node', 'let-in', 'linux']).out).toContain('worker linux');
    await expect.poll(() => lending.said(), { timeout: 15_000 }).toMatch(/nectary accept \w{12} --name linux/);
    const worker = /nectary accept (\w{12})/.exec(lending.said())![1]!;
    expect(lending.said()).toContain(`laptop is the queen with the key ${queen}`);
    expect(Object.keys(json(join(workerHome, 'worker', 'policy.json')).queens)).toEqual([keyIn(nectary(house, ['node', 'show']).out.split('Queens')[1]!)]);
    await up(workerHome, ['worker', '--claim-every-ms', '100', '--plain'], /connected to the node/);

    // Its word alone gets it no job: the queen is told who asks, and takes it by the key that machine printed.
    const jobs = (...args: string[]) => nectary(laptop, ['jobs', ...args]);
    await expect.poll(() => jobs('workers').err, { timeout: 10_000 }).toContain(`asks to work for you: worker ${worker}`);
    expect(jobs('start', '--', 'echo', 'hello').code).not.toBe(0);
    expect(nectary(laptop, ['accept', 'ffffff'])).toMatchObject({ code: 2, err: expect.stringContaining('says at the node that it works for you') });
    expect(nectary(laptop, ['accept', worker, '--name', 'linux']).out).toContain(`accepted linux, worker ${worker}`);
    expect(nectary(laptop, ['accept', worker, '--name', 'linux']).code).toBe(0);
    expect(jobs('workers')).toMatchObject({ out: expect.stringMatching(/^linux, worker \w{12}, is online/), err: expect.not.stringContaining('asks to work') });
    const id = jobs('start', '--', 'echo', 'hello').out.trim();
    expect(jobs('wait', id, '--max-s', '30').code).toBe(0);

    // A job that needs a host the worker does not open waits, and says who can let it; the owner sees it there and says for how long.
    const reaching = () => jobs('start', '--needs', '{"egress":["repo.example"]}', '--', 'echo', 'out').out.trim();
    const policy = () => json(join(workerHome, 'worker', 'policy.json'));
    expect(nectary(workerHome, ['allow']).out).toContain('no job waits');
    const first = reaching();
    await expect.poll(() => jobs('status', first).out, { timeout: 10_000 }).toContain('nectary allow');
    expect(nectary(workerHome, ['allow']).out).toMatch(new RegExp(`^job ${first.slice(0, 8)} of the queen laptop, ${queen}, asks to reach repo\\.example\\n.*--once.*\\n.*--always`));
    expect(nectary(workerHome, ['allow', first.slice(0, 8)])).toMatchObject({ code: 2, err: expect.stringContaining('Say for how long') });
    expect(policy()).not.toHaveProperty('grants');
    expect(nectary(workerHome, ['allow', first.slice(0, 8), '--once']).out).toContain('may reach repo.example: that job alone');
    const once = policy();
    expect(once.grants).toEqual({ [first]: { queen: Object.keys(once.queens)[0], egress: ['repo.example'] } });
    expect(nectary(workerHome, ['allow', first.slice(0, 8), '--once'])).toMatchObject({ code: 0, out: expect.stringContaining('has that already') });
    expect(policy()).toEqual(once);
    expect(jobs('wait', first, '--max-s', '30').code).toBe(0);

    // It widened nothing: the next one waits as the first did, until the queen is lent the host for good.
    const second = reaching();
    await expect.poll(() => nectary(workerHome, ['allow']).out, { timeout: 10_000 }).toContain(`job ${second.slice(0, 8)}`);
    expect(nectary(workerHome, ['allow', second, '--always']).out).toContain(`every job of the queen laptop, ${queen}, may reach repo.example, from now on`);
    expect(Object.values(policy().queens as Record<string, { egress?: string[] }>)[0]!.egress).toEqual(['repo.example']);
    expect(jobs('wait', second, '--max-s', '30').code).toBe(0);
    expect(jobs('wait', reaching(), '--max-s', '30').code).toBe(0);
    await expect.poll(() => jobs('workers', '--json').out, { timeout: 10_000 }).toContain('"repo.example"');

    // A job that brings a setup waits as well: the owner reads it whole, and says yes to that one, or to any she brings.
    const lent = () => Object.values(policy().queens as Record<string, { sandboxes: string[]; setups?: 'any' | string[] }>)[0]!;
    // A setup runs in Docker and nowhere else: lent by hand here, with a docker that only answers. None of these jobs has to run.
    const owner = (...args: string[]) => nectary(workerHome, args, { docker: true });
    owner('allow');
    const file = join(workerHome, 'worker', 'policy.json');
    const [hers, lends] = Object.entries(policy().queens)[0]!;
    writeFileSync(file, JSON.stringify({ ...policy(), general_image: false, images: [`busybox@sha256:${'0'.repeat(64)}`], queens: { [hers]: { ...(lends as object), sandboxes: ['docker', 'host'] } } }));
    await expect.poll(() => jobs('workers', '--json').out, { timeout: 10_000 }).toMatch(/"setup":\s*"ask"/);
    expect(jobs('workers').out).toContain('A job in Docker may bring a setup: a new one waits until its owner has read it and said yes.');
    const script = 'apt-get update\napt-get install -y vlc\x1b[2J';
    const bringing = (setup: string) => jobs('start', '--needs', JSON.stringify({ setup }), '--', 'echo', 'out').out.trim();
    const third = bringing(script);
    await expect.poll(() => jobs('status', third).out, { timeout: 10_000 }).toContain('has not said yes to the setup');
    expect(owner('allow').out).toMatch(new RegExp(`^job ${third.slice(0, 8)} of the queen laptop, ${queen}, asks to have a setup of 2 line\\(s\\) run over its image, with the rights to install\n(.*\n)*A setup is shown whole by:  nectary allow <job>`));
    expect(owner('allow', third)).toMatchObject({ code: 2, err: expect.stringContaining('Its setup, whole:\n  | apt-get update\n  | apt-get install -y vlc\nSay for how long') });
    expect(owner('allow', third, '--once', '--any-setup')).toMatchObject({ code: 2, err: expect.stringContaining('--any-setup goes with --always') });
    expect(lent()).not.toHaveProperty('setups');
    expect(owner('allow', third, '--always').out).toContain('may have that setup run, and no other, from now on');
    expect(lent().setups).toEqual([createHash('sha256').update(script).digest('hex')]);
    const fourth = bringing('true');
    await expect.poll(() => owner('allow').out, { timeout: 10_000 }).toContain(`job ${fourth.slice(0, 8)}`);
    expect(owner('allow', fourth, '--once').out).toContain('that job alone');
    expect(policy().grants[fourth]).toMatchObject({ setup: createHash('sha256').update('true').digest('hex') });
    const fifth = bringing('false');
    await expect.poll(() => owner('allow').out, { timeout: 10_000 }).toContain(`job ${fifth.slice(0, 8)}`);
    expect(owner('allow', fifth, '--always', '--any-setup').out).toContain('may have any setup she brings run, from now on');
    expect(lent().setups).toBe('any');
  }, 120_000);

  it('Claude Code is left alone when asked, and the line for it is printed', async () => {
    const [house, laptop] = [folder(), folder()];
    await up(house, ['node', '--listen', '127.0.0.1:0', '--plain'], /nectary invite queen prints/);
    const connected = nectary(laptop, ['join', codeIn(nectary(house, ['invite', 'queen']).out), '--no-claude']);
    expect(connected).toMatchObject({ code: 0, out: expect.stringContaining('claude mcp add') });
    expect(existsSync(join(laptop, 'claude.txt'))).toBe(false);
    expect(existsSync(join(laptop, 'claude'))).toBe(false);
  }, 30_000);
});

describe('a node run from its page', { timeout: 30_000 }, () => {
  it('nectary node lets a queen in, shows its invitation and blocks a worker, each at once, and the token is in no log', async () => {
    const home = folder();
    expect(nectary(home, ['node', 'show'])).toMatchObject({ code: 2, err: expect.stringContaining('nectary node') });
    // The period is long on purpose: what is changed from the page does not wait for it.
    const node = await up(home, ['node', '--listen', '127.0.0.1:0', '--admitted-every-ms', '600000', '--plain'], /its page is on/);
    const url = /listening on (\S+)/.exec(node.said())![1]!;
    const run = (...args: string[]) => nectary(home, ['node', ...args]);
    const shown = () => JSON.parse(run('show', '--json').out) as Record<string, any>;

    const queenHome = folder();
    const queen = keyIn(nectary(queenHome, ['init', '--node', url]).out);
    expect(run('let-in', queen, '--project').out).toContain('is let in');
    expect(run('let-in', queen, '--project').out).toContain('was already let in');
    const workerHome = folder();
    const code = writeCode({ node: url, queen });
    const worker = keyIn(nectary(workerHome, ['join', code, '--host', '--no-start']).out);
    await up(workerHome, ['worker', '--claim-every-ms', '100', '--plain'], /working for/);
    await expect.poll(() => shown().waiting.map((one: { key: string }) => one.key), { timeout: 10_000 }).toEqual([worker]);

    // With no token in the code it is as ever: a person lets the key in.
    expect(run('let-in', worker).out).toContain('is let in');
    nectary(queenHome, ['accept', worker]);
    const jobs = (...args: string[]) => nectary(queenHome, ['jobs', ...args]);
    const id = jobs('start', '--', 'echo', 'hello').out.trim();
    expect(jobs('wait', id, '--max-s', '20').code).toBe(0);
    expect(run('show').out).toMatch(new RegExp(`${worker}  online[\\s\\S]*ended: 1 done`));
    expect(run('block', worker).out).toContain('is out');
    expect(json(join(home, 'node', 'admitted.json'))).toMatchObject({ queens: [queen], workers: [] });
    expect(run('block', 'ed25519:x').code).toBe(2);

    const invite = (...args: string[]) => nectary(home, ['invite', 'queen', ...args]);
    expect(invite(queen)).toMatchObject({ code: 2, err: expect.stringContaining('one name') });
    const given = invite('laptop', '--valid', '3d');
    expect(given.err).toContain('good for 72h');
    const invitation = shown().invitations[0].id.slice(0, 8);
    expect(run('show').out).toContain(`${invitation}  a queen, laptop  open for`);
    expect(run('take-back', invitation).out).toContain('lets nobody in');
    expect(nectary(folder(), ['join', codeIn(given.out)])).toMatchObject({ code: 2, err: expect.stringContaining('taken back') });
    expect(invite('--valid', '31d').code).toBe(2);

    const page = join(home, 'node', 'page.json');
    const { token } = json(page);
    // What lets a browser in is not the token, and is good once.
    const address = run('page').out.trim();
    expect(address.startsWith(`${json(page).url}/#`)).toBe(true);
    expect(address).not.toContain(token);
    const enter = () => fetch(`${json(page).url}/enter`, { method: 'POST', body: JSON.stringify({ ticket: new URL(address).hash.slice(1) }) });
    expect([await (await enter()).json(), (await enter()).status]).toEqual([{ token }, 401]);
    expect(statSync(page).mode & 0o077).toBe(0);
    await expect.poll(() => node.said()).toContain(`blocked from the page: worker`);
    expect(node.said()).not.toContain(token);
    const { token: unused } = readCode(codeIn(invite().out));
    // Kept, so an address its owner saved is still good after a restart; port 0 aside.
    node.child.kill('SIGTERM');
    await new Promise((resolve) => node.child.once('exit', resolve));
    expect(run('show')).toMatchObject({ code: 2, err: expect.stringContaining('does the node run?') });
    const again = await up(home, ['node', '--listen', '127.0.0.1:0', '--invited-only', '--plain'], /its page is on/);
    expect(json(page).token).toBe(token);

    // An invitation given before is still good, and the blocked worker, that still asks, is no longer listed.
    const now = /listening on (\S+)/.exec(again.said())![1]!;
    const late = nectary(folder(), ['join', writeCode({ node: now, token: unused! })]);
    expect(late.out).toContain(`connected to ${now}`);
    expect(shown()).toMatchObject({ invited_only: true, waiting: [], workers: [], queens: [{ key: queen }, { key: keyIn(late.out) }] });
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

describe('two nodes', { timeout: 30_000 }, () => {
  it('each home has a queen, keys let in and workers of its own, and the tools of each are told apart', () => {
    const [one, two] = [folder(), folder()];
    nectary(one, ['init', '--node', 'http://127.0.0.1:7070']);
    const other = nectary(two, ['init', '--node', 'http://127.0.0.1:7071']);
    expect(other.out).toMatch(new RegExp(`mcp add nectary-\\S+ -s user -e NECTARY_HOME=${two} `));
    nectary(two, ['accept', WORKER]);
    expect(json(join(one, 'node', 'admitted.json')).workers).toEqual([]);
    expect(json(join(two, 'node', 'admitted.json')).workers).toEqual([WORKER]);
    expect(json(join(one, 'queen-key', 'bridge.json')).workers).toEqual([]);
    expect(json(join(two, 'queen-key', 'bridge.json')).node).toBe('http://127.0.0.1:7071');
    expect(json(join(one, 'node', 'admitted.json')).queens).not.toEqual(json(join(two, 'node', 'admitted.json')).queens);
  });

  it('a folder with a queen of its own uses that one, on the node it names, and that node is not taken for the one here', () => {
    const home = folder();
    const cwd = folder();
    mkdirSync(join(home, 'node'));
    writeFileSync(join(home, 'node', 'node.json'), JSON.stringify({ listen: '127.0.0.1:7070' }));
    const shared = keyIn(nectary(home, ['init'], { cwd }).out);
    const own = nectary(home, ['init', '--here', '--node', 'http://127.0.0.1:7071'], { cwd });
    expect(own.out).toContain('that node has to let it in');
    expect(json(join(home, 'node', 'admitted.json')).queens).toEqual([shared]);
    expect(nectary(home, ['bridge'], { cwd }).err).toContain(keyIn(own.out));
    expect(nectary(home, ['bridge']).err).toContain(shared);
  });
});

describe('invite', { timeout: 30_000 }, () => {
  it('gives the public URL of the node here, while the queen goes on by the local one', () => {
    const home = folder();
    nectary(home, ['init']);
    expect(nectary(home, ['invite', 'worker']).err).toContain('is this machine only');
    mkdirSync(join(home, 'node'), { recursive: true });
    writeFileSync(join(home, 'node', 'node.json'), JSON.stringify({ 'public-url': ['https://old.example', 'https://node.example'] }));
    const said = nectary(home, ['invite', 'worker']);
    expect(said.err).not.toContain('is this machine only');
    // No node runs: the code is still good, for a person to let the key in.
    expect(said.err).toContain('with no token for the node');
    expect(readCode(codeIn(said.out)).token).toBeUndefined();
    expect(readCode(codeIn(said.out)).node).toBe('https://node.example');
    expect(json(join(home, 'queen-key', 'bridge.json')).node).toBe('http://127.0.0.1:7070');
  });

  it.each(['worker', 'donor'])('invite %s: gives the line of a worker, which joins as one', (word) => {
    const home = folder();
    nectary(home, ['init']);
    const said = nectary(home, ['invite', word, 'linux']);
    expect(said.code, said.err).toBe(0);
    const code = readCode(codeIn(said.out));
    expect(code.queen).toBe(keyIn(nectary(home, ['init']).out));
    const workerHome = folder();
    const joined = nectary(workerHome, ['join', codeIn(said.out), '--host', '--no-start']);
    expect(joined.code, joined.err).toBe(0);
    expect(Object.keys(json(join(workerHome, 'worker', 'policy.json')).queens)).toEqual([code.queen]);
    expect(nectary(home, ['invite', word, '--take-back', 'ffff'])).toMatchObject({ code: 2, err: expect.stringContaining('no one invitation of this queen begins with ffff') });
  }, 30_000);

  it('a code that is cut, changed, or names a node in the clear is refused', () => {
    const code = writeCode({ node: 'https://node.example', queen: QUEEN });
    expect(readCode(code)).toEqual({ node: 'https://node.example', queen: QUEEN });
    expect(() => readCode(code.slice(0, -6))).toThrow('copy it whole');
    // An address that lost part of the node's key is not one with no key.
    expect(() => readCode(writeCode({ node: 'https://node.example#abc', queen: QUEEN }))).toThrow('not the whole key');
    expect(() => readCode(writeCode({ node: 'https://node.example' }))).toThrow('copy it whole');
    expect(() => readCode('hello')).toThrow('not an invitation');
    expect(() => readCode(writeCode({ node: 'http://node.example', queen: QUEEN }))).toThrow('https only');
    expect(() => readCode(writeCode({ node: 'https://node.example', queen: QUEEN, token: 'short' }))).toThrow('copy it whole');
  });

  it('is good for as long as it says, and for no time that makes no sense', () => {
    expect(['30m', '8h', '3d', '1h'].map(validMs)).toEqual([1_800_000, 28_800_000, 259_200_000, 3_600_000]);
    expect(['', '0h', '5', 'h', '1w', '-1h', '1.5h'].map(validMs)).toEqual(Array(7).fill(null));
  });

  it('with a token, on a node of before that knows none, joins as with no token', async () => {
    const old = createServer((_req, res) => void res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { code: 'not_found', message: 'no route' } })));
    await new Promise<void>((done) => old.listen(0, '127.0.0.1', done));
    try {
      const code = writeCode({ node: `http://127.0.0.1:${(old.address() as AddressInfo).port}`, queen: QUEEN, token: 'a'.repeat(43), secret: 'b'.repeat(43) });
      const { said } = await up(folder(), ['join', code, '--host', '--no-start'], /nectary accept ed25519:/);
      expect(said()).not.toContain('the node lets it in');
    } finally {
      old.close();
    }
  });
});

describe('join', { timeout: 30_000 }, () => {
  const code = writeCode({ node: 'https://node.example', queen: QUEEN });
  const policyOf = (home: string) => json(join(home, 'worker', 'policy.json'));

  it('never lends the machine itself unless its owner says so', () => {
    const home = folder();
    expect(nectary(home, ['join', code, '--no-start'])).toMatchObject({ code: 2, err: expect.stringContaining('add --host') });
    expect(nectary(home, ['join', code, '--no-start', '--agent', 'claude'], { docker: true })).toMatchObject({ code: 2, err: expect.stringContaining('add --host') });
    expect(nectary(home, ['join', code, '--no-start', '--host', '--agent', 'codex'])).toMatchObject({ code: 2, err: expect.stringContaining('--any-command') });
    for (const cli of ['gemini', 'opencode', 'qwen']) {
      expect(nectary(home, ['join', code, '--no-start', '--host', '--agent', cli])).toMatchObject({ code: 2, err: expect.stringContaining(`${cli} runs any command`) });
    }
    expect(nectary(home, ['join', code, '--no-start', '--host', '--agent', 'cursor'])).toMatchObject({ code: 2, err: expect.stringContaining('not cursor') });
    expect(existsSync(join(home, 'worker', 'policy.json'))).toBe(false);
    expect(nectary(home, ['join', code, '--no-start'], { docker: true }).code).toBe(0);
    expect(policyOf(home).queens).toEqual({ [QUEEN]: { kinds: ['command'], sandboxes: ['docker'] } });
  });

  it('lends an agent as asked, in files only their owner reads', () => {
    const home = folder();
    nectary(home, ['join', code, '--no-start', '--host', '--agent', 'claude', '--any-command', '--egress', 'github.com']);
    expect(policyOf(home)).toMatchObject({
      queens: { [QUEEN]: { kinds: ['command', 'agent'], sandboxes: ['host'], agent_tools: ['Bash'] } },
      adapters: ['claude'],
      egress: ['github.com'],
    });
    for (const file of ['worker.key', 'policy.json', 'worker.json']) expect(statSync(join(home, 'worker', file)).mode & 0o077, file).toBe(0);
  });

  it('with --auto turns the one switch on and writes nothing more for the queen, and again is the same', () => {
    const home = folder();
    const said = nectary(home, ['join', code, '--no-start', '--auto'], { docker: true });
    expect(said).toMatchObject({ code: 0, out: expect.stringContaining('auto: every queen it works for gets what her jobs ask for') });
    const written = policyOf(home);
    expect(written).toMatchObject({ auto: true, queens: { [QUEEN]: { kinds: ['command'], sandboxes: ['docker'] } } });
    expect(parsePolicy(written).queens[QUEEN]).toMatchObject({ images: 'any', setups: 'any', egress: 'any', docker: true, agent_tools: ['Bash'] });
    expect(nectary(home, ['join', code, '--no-start', '--auto'], { docker: true }).code).toBe(0);
    expect(policyOf(home)).toEqual(written);
    // An agent that cannot be limited needs no other word: with auto it may run any command already.
    expect(nectary(home, ['join', code, '--no-start', '--host', '--agent', 'codex'], { docker: true }).code).toBe(0);
    expect(policyOf(home)).toMatchObject({ auto: true, adapters: ['codex'] });
  });

  it('again with a new address keeps the key, what was lent and what its owner wrote', () => {
    const home = folder();
    const before = nectary(home, ['join', code, '--no-start', '--host', '--agent', 'claude']);
    const file = join(home, 'worker', 'policy.json');
    const written = { ...policyOf(home), slots: 3 };
    writeFileSync(file, JSON.stringify(written));
    const after = nectary(home, ['join', writeCode({ node: 'https://new.example', queen: QUEEN }), '--no-start']);
    expect(after.out).toContain('the node is now https://new.example');
    expect(keyIn(after.out)).toBe(keyIn(before.out));
    expect(policyOf(home)).toEqual(written);
    expect(json(join(home, 'worker', 'worker.json')).node).toBe('https://new.example');
  });
});

describe('accept', { timeout: 30_000 }, () => {
  it('takes key ids only, never the queen itself, and one twice counts once', () => {
    const home = folder();
    expect(nectary(home, ['accept', WORKER])).toMatchObject({ code: 2, err: expect.stringContaining('nectary init') });
    const own = keyIn(nectary(home, ['init']).out);
    expect(nectary(home, ['accept', 'ed25519:x']).code).toBe(2);
    expect(nectary(home, ['accept', own]).code).toBe(2);
    nectary(home, ['accept', WORKER]);
    nectary(home, ['accept', WORKER]);
    expect(json(join(home, 'queen-key', 'bridge.json')).workers).toEqual([WORKER]);
    expect(json(join(home, 'node', 'admitted.json')).workers).toEqual([WORKER]);
  });
});
