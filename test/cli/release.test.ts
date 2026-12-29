// A release as a public address serves it, and the line that installs from there: the script of the repository, a real
// shell and a real curl, and a server on this machine for the address.

import { execFile, spawnSync } from 'node:child_process';
import { appendFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type RequestListener } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import type { AddressInfo, Server } from 'node:net';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { programHere, publicScript } from '../../src/cli/install.ts';
import { browserCertificate } from '../../src/node/index.ts';
import { sha256Hex } from '../../src/protocol/index.ts';
import { cleanUp, folder } from './homes.ts';

const ROOT = join(import.meta.dirname, '..', '..');

const release = (args: string[], root = ROOT) => spawnSync(process.execPath, [join(root, 'scripts', 'release.mjs'), ...args], { encoding: 'utf8' });

/** The listed sums, by name. */
const sumsIn = (dir: string) => Object.fromEntries(readFileSync(join(dir, 'SHA256SUMS'), 'utf8').trimEnd().split('\n').map((line) => line.split('  ').reverse())) as Record<string, string>;

/** What is served: each file of this folder, by its name. */
let served: string;
let asked: string[];
let servers: Server[];
let base: string;
const answer: RequestListener = (request, response) => {
  asked.push(request.url!);
  const path = join(served, request.url!.slice(1));
  if (!existsSync(path)) return void response.writeHead(404).end();
  response.end(readFileSync(path));
};

async function listening(server: Server): Promise<string> {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** A machine with a user of its own, and Node, where nothing of Nectary has ever been. */
function machine() {
  const home = folder();
  mkdirSync(join(home, '.local', 'bin'), { recursive: true });
  const PATH = [join(home, '.local', 'bin'), dirname(process.execPath), '/usr/bin', '/bin'].join(':');
  /** What is pasted in its terminal. Not waited for in place: the server is in this process. */
  const paste = (line: string, more: Record<string, string> = {}) =>
    new Promise<{ code: number; out: string; err: string }>((resolve) => {
      const child = execFile('/bin/sh', ['-c', line], { cwd: home, env: { HOME: home, PATH, NO_PROXY: '127.0.0.1', ...more }, encoding: 'utf8', timeout: 40_000 }, (_, out, err) => resolve({ code: child.exitCode ?? -1, out, err }));
      child.stdin!.end();
    });
  return { home, kept: join(home, '.nectary'), paste };
}

/** The line of a landing page. */
const line = (words = '') => `curl -fsSL ${base}/install.sh | sh${words === '' ? '' : ` -s -- ${words}`}`;

beforeEach(async () => {
  served = folder();
  asked = [];
  servers = [];
  base = `http://${await listening(createServer(answer))}`;
});
afterEach(() => {
  for (const server of servers) server.close();
  cleanUp();
});

describe('a release', { timeout: 60_000 }, () => {
  it('is the program, its script and their sums, the same twice', () => {
    const out = join(served, 'made');
    const made = release(['1.2.3', '--base', 'https://get.example/nectary/', '--out', out]);
    expect(made, made.stderr).toMatchObject({ status: 0, stdout: `${out}\n`, stderr: '' });
    expect(readdirSync(out).sort()).toEqual(['SHA256SUMS', 'install.sh', 'nectary-1.2.3.tar.gz']);
    const program = readFileSync(join(out, 'nectary-1.2.3.tar.gz'));
    const script = readFileSync(join(out, 'install.sh'));
    expect(sumsIn(out)).toEqual({ 'install.sh': sha256Hex(script), 'nectary-1.2.3.tar.gz': sha256Hex(program) });
    expect(sha256Hex(program)).toBe(programHere().sha256);
    // It says what it installs and from where, with nothing left to fill in, and takes no certificate but a good one.
    expect(script.toString()).toContain("PROGRAM='https://get.example/nectary/nectary-1.2.3.tar.gz'\n");
    expect(script.toString()).toContain(`PACKAGE='${sha256Hex(program)}'\n`);
    expect(script.toString()).toContain(`curl -sSfL --proto '=https' "$PROGRAM"`);
    expect(script.toString()).not.toMatch(/@[A-Z]+@|undefined|pinnedpubkey|curl -\w*k/);
    expect(release(['1.2.3', '--base', 'https://get.example/nectary', '--out', out]).status).toBe(0);
    expect(readFileSync(join(out, 'install.sh'))).toEqual(script);
  });

  it('is not made without a version and an address that a shell reads as nothing else', () => {
    const out = join(served, 'made');
    for (const args of [[], ['1.2.3'], ['--base', 'https://get.example'], ['1.2', '--base', 'https://get.example'], ['1.2.3', '--base', 'http://get.example'], ['1.2.3', '--base', 'https://get.example', '--other']]) {
      expect(release([...args, '--out', out]), args.join(' ')).toMatchObject({ status: 2, stderr: expect.stringContaining('usage: ') });
    }
    expect(existsSync(out)).toBe(false);
    const make = (at: string, version = '1.2.3') => () => publicScript(at, version, 'nectary.tar.gz', programHere());
    for (const at of ['', 'get.example', 'ftp://get.example', 'https://', 'https://me@get.example', 'https://get.example/?x', 'https://get.example/#x', "https://get.example/'", 'https://get.example/$(id)', 'https://get.example/a b', 'https://get.example/\nx', 'https://get.example:99999', 'http://127.0.0.1.example']) {
      expect(make(at), at).toThrow(expect.objectContaining({ name: 'NectaryError', code: 'bad_request' }));
    }
    expect(make('https://get.example', '1.2.3;id')).toThrow(expect.objectContaining({ code: 'bad_request' }));
    for (const at of ['https://get.example:8443/a/@b/v1.2.3', 'https://[::1]:8443', 'http://localhost:8080', 'http://127.0.0.1:1/x']) expect(make(at), at).not.toThrow();
  });
});

describe('the public line', { timeout: 60_000 }, () => {
  /** Makes a release of what is in `root`, where the server has it. */
  const serve = (version: string, root = ROOT): void => {
    const made = release([version, '--base', base, '--out', served], root);
    expect(made.status, made.stderr).toBe(0);
  };

  it('installs what the release says and then what to run, and once more fetches nothing', async () => {
    serve('1.2.3');
    const laptop = machine();
    const installed = await laptop.paste(line());
    expect(installed, installed.err).toMatchObject({ code: 0, err: '' });
    expect(installed.out.trimEnd().split('\n')).toEqual([
      `Nectary 1.2.3 is in ${laptop.kept}. What to run next:`,
      expect.stringMatching(/^ {2}nectary try /),
      expect.stringMatching(/^ {2}nectary connect <node> /),
    ]);
    expect(readdirSync(laptop.kept).sort()).toEqual(['app', 'bin']);
    expect(statSync(join(laptop.kept, 'app')).mode & 0o077).toBe(0);
    expect(readlinkSync(join(laptop.home, '.local', 'bin', 'nectary'))).toBe(join(laptop.kept, 'bin', 'nectary'));
    expect((await laptop.paste('nectary --help')).out).toContain('Usage: nectary <command>');
    expect(asked).toEqual(['/install.sh', '/nectary-1.2.3.tar.gz']);

    expect(await laptop.paste(line())).toEqual(installed);
    expect(asked.slice(2)).toEqual(['/install.sh']);
  });

  it('goes where NECTARY_HOME says, and names the command so that it can be pasted', async () => {
    serve('1.2.3');
    const laptop = machine();
    const NECTARY_HOME = join(laptop.home, "one's own");
    const { code, out, err } = await laptop.paste(line(), { NECTARY_HOME });
    expect(code, err).toBe(0);
    expect([existsSync(laptop.kept), readdirSync(join(laptop.home, '.local', 'bin'))]).toEqual([false, []]);
    const command = /^ {2}(.*) try /m.exec(out)![1]!;
    expect(command).toContain(NECTARY_HOME.replace("'", "'\\''"));
    expect((await laptop.paste(`${command} --help`)).out).toContain('Usage: nectary <command>');
  });

  it('runs nectary with the words it is given, as they are, and ends as it does', async () => {
    serve('1.2.3');
    const laptop = machine();
    const helped = await laptop.paste(line('connect --help'));
    expect(helped, helped.err).toMatchObject({ code: 0, out: expect.stringContaining('Usage: nectary connect') });
    expect(helped.out).not.toContain('What to run next');
    expect(await laptop.paste(line('"two  words" x'))).toMatchObject({ code: 2, out: '', err: expect.stringContaining('no command two  words;') });
  });

  it('puts a newer program in the place of the one that is there, and leaves the rest', async () => {
    serve('1.2.3');
    const laptop = machine();
    expect((await laptop.paste(line())).code).toBe(0);
    const key = join(laptop.kept, 'queen-key', 'queen.key');
    mkdirSync(dirname(key));
    writeFileSync(key, 'mine');

    const next = folder();
    for (const name of ['src', 'scripts', join('images', 'general')]) cpSync(join(ROOT, name), join(next, name), { recursive: true });
    symlinkSync(join(ROOT, 'node_modules'), join(next, 'node_modules'));
    const help = join('src', 'cli', 'nectary.ts');
    writeFileSync(join(next, help), readFileSync(join(ROOT, help), 'utf8').replace('Usage: nectary <command>', 'Newer: nectary <command>'));
    serve('1.3.0', next);
    // The program of the one before is there still, for whoever has its script.
    expect(readdirSync(served).sort()).toEqual(['SHA256SUMS', 'install.sh', 'nectary-1.2.3.tar.gz', 'nectary-1.3.0.tar.gz']);
    const updated = await laptop.paste(line());
    expect(updated, updated.err).toMatchObject({ code: 0, out: expect.stringContaining('Nectary 1.3.0 is in') });
    expect((await laptop.paste('nectary --help')).out).toContain('Newer: nectary <command>');
    expect(readFileSync(join(laptop.kept, 'app', '.sum'), 'utf8').trim()).toBe(sumsIn(served)['nectary-1.3.0.tar.gz']);
    expect(readFileSync(key, 'utf8')).toBe('mine');
    expect(readdirSync(laptop.kept).sort()).toEqual(['app', 'bin', 'queen-key']);
  });

  it('installs nothing when the program is another or is not there, and keeps the one it had', async () => {
    serve('1.2.3');
    const program = join(served, 'nectary-1.2.3.tar.gz');
    const good = readFileSync(program);
    const laptop = machine();
    const left = () => [existsSync(join(laptop.kept, 'app')), readdirSync(join(laptop.kept, 'bin')), readdirSync(join(laptop.home, '.local', 'bin'))];
    appendFileSync(program, 'x');
    expect(await laptop.paste(line())).toMatchObject({ code: 1, out: '', err: expect.stringContaining('did not arrive whole') });
    expect(left()).toEqual([false, [], []]);
    rmSync(program);
    expect(await laptop.paste(line())).toMatchObject({ code: 1, out: '', err: expect.stringContaining(`${base} did not give the program`) });
    expect(left()).toEqual([false, [], []]);

    writeFileSync(program, good);
    expect((await laptop.paste(line())).code).toBe(0);
    const script = join(served, 'install.sh');
    writeFileSync(script, readFileSync(script, 'utf8').replace(/^PACKAGE=.*$/m, `PACKAGE='${'0'.repeat(64)}'`));
    expect(await laptop.paste(line())).toMatchObject({ code: 1, out: '' });
    expect((await laptop.paste('nectary --help')).code).toBe(0);
  });

  it('takes nothing over https from who has no good certificate', async () => {
    const at = `https://${await listening(createTlsServer(browserCertificate(new Uint8Array(32).fill(7)), answer))}`;
    const made = release(['1.2.3', '--base', at, '--out', served]);
    expect(made.status, made.stderr).toBe(0);
    const laptop = machine();
    // The script by hand: it is what the script itself takes that is looked at.
    expect(await laptop.paste(`sh '${join(served, 'install.sh')}'`)).toMatchObject({ code: 1, out: '', err: expect.stringContaining(`${at} did not give the program`) });
    expect([asked, existsSync(join(laptop.kept, 'app'))]).toEqual([[], false]);
  });

  it('does nothing when the script is cut on its way, wherever it is', async () => {
    serve('1.2.3');
    const script = readFileSync(join(served, 'install.sh'));
    // After each line, and anywhere in the last ones; all but its last line end is the whole of it.
    const cuts = [...script.keys()].filter((at) => at < script.length - 1 && (script[at - 1] === 0x0a || at > script.length - 80));
    expect(cuts.length).toBeGreaterThan(150);
    const laptop = machine();
    const { out } = await laptop.paste(`for cut in ${cuts.join(' ')}; do head -c "$cut" '${join(served, 'install.sh')}' | sh -s -- --help; done`);
    expect([out, asked, existsSync(laptop.kept)]).toEqual(['', [], false]);
  });
});
