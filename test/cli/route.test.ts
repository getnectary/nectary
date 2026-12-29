// The way of somebody who has just heard of Nectary, from nothing to a job that is done: real processes, the lines as
// the pages give them, a real shell and a real curl. Nothing is read from a file nor written in one by hand.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readlinkSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { connect } from 'node:tls';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { installLine, installScript, programHere } from '../../src/cli/install.ts';
import { pageHtml } from '../../src/cli/pages.ts';
import { cleanUp, env, folder, up } from './homes.ts';
import { Browser, openPage, pastTheWarning } from './page-dom.ts';

afterEach(cleanUp);

const PASSWORD = 'a good long one';

/** A machine with a user of its own, where nothing of Nectary has ever been. */
function machine() {
  const home = folder();
  const kept = join(home, '.nectary');
  const { NECTARY_HOME: _, ...clean } = env(kept);
  // Its false Claude Code and docker are what a machine has; the rest of that folder is made by the installer.
  const bin = join(home, 'tools');
  spawnSync('mv', [join(kept, 'bin'), bin]);
  mkdirSync(join(home, '.local', 'bin'), { recursive: true });
  const PATH = [join(home, '.local', 'bin'), bin, dirname(process.execPath), '/usr/bin', '/bin'].join(':');
  /** What is pasted in its terminal. */
  const paste = (line: string) => {
    const { status, stdout, stderr } = spawnSync('/bin/sh', ['-c', line], { cwd: home, env: { ...clean, HOME: home, PATH }, encoding: 'utf8', timeout: 40_000, input: '' });
    return { code: status, out: stdout, err: stderr };
  };
  return { home, kept, paste };
}

/** How curl is told the key of the node that listens there, as the node itself says it in its lines. */
function pinOf(port: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const line = connect({ host: '127.0.0.1', port, rejectUnauthorized: false }, () => {
      const key = line.getPeerX509Certificate()!.publicKey.export({ type: 'spki', format: 'der' });
      line.destroy();
      resolve(`sha256//${createHash('sha256').update(key).digest('base64')}`);
    });
    line.on('error', reject);
  });
}

describe('from nothing to a job that is done', () => {
  it('a node, its password, a machine that sends by its line, one that lends itself, and the job on both pages', { timeout: 90_000 }, async () => {
    const house = folder();
    const node = await up(house, ['node', '--listen', '127.0.0.1:0', '--own-certificate', '--plain'], /nobody sends work/);
    const address = /https:\/\/127\.0\.0\.1:\d+/.exec(node.said())![0];

    // The first visit: the code that the node printed, a password, and the address other machines are to use.
    const html = pageHtml('node-page.html');
    const browser = new Browser(pastTheWarning);
    const page = await openPage(html, `${address}/`, browser);
    expect(page.at('first').hidden).toBe(false);
    page.at('first-code').value = /sets the password: (\S+)/.exec(node.said())![1]!;
    page.at('first-password').value = PASSWORD;
    page.at('first-address').value = address;
    await page.at('first-form').fire('submit');
    expect(page.at('notice').textContent).toBe('');
    expect(page.at('content').hidden).toBe(false);

    await page.at('add-sender').fire('click');
    page.at('invite-name').value = 'laptop';
    await page.at('invite').fire('submit');
    const line = page.at('made').all().find((one) => one.tag === 'code')!.textContent;
    const laptop = machine();
    const joined = laptop.paste(line);
    expect(joined.code, joined.err).toBe(0);
    expect(statSync(join(laptop.kept, 'app')).mode & 0o077).toBe(0);
    expect(readlinkSync(join(laptop.home, '.local', 'bin', 'nectary'))).toBe(join(laptop.kept, 'bin', 'nectary'));
    // Claude Code there has the tools, by the command that finds its own Node.
    expect(readFileSync(join(laptop.kept, 'claude.txt'), 'utf8')).toContain(`${laptop.kept}/bin/nectary bridge`);
    await page.refresh();
    expect(page.at('made').textContent).toContain('laptop is in');
    expect(page.at('queens').textContent).toContain('laptop');

    // Pasted once more, as whoever did not see it end would: nothing is fetched or made again.
    const before = statSync(join(laptop.kept, 'app')).ino;
    const again = laptop.paste(line);
    expect(again.code, again.err).toBe(0);
    expect(statSync(join(laptop.kept, 'app')).ino).toBe(before);

    // The page that opened there gives the line of a machine to do the work, which has no Docker here.
    const opened = laptop.paste('nectary queen');
    const mine = await openPage(pageHtml('queen-page.html'), opened.out.trim().split('\n').at(-1)!);
    expect(mine.at('lender').hidden).toBe(false);
    mine.at('lend-name').value = 'linux';
    mine.at('may-host').checked = true;
    await mine.at('lend').fire('submit');
    expect(mine.at('notice').textContent).toBe('');
    const lends = mine.at('made').all().find((one) => one.tag === 'code')!.textContent;
    expect(lends).toMatch(/^sh -c .*\/install\/[0-9a-f]{64} nectary2\.\S+ --host$/);
    const linux = machine();
    const lent = linux.paste(lends);
    expect(lent.code, lent.err).toBe(0);
    expect(lent.out).toContain('this machine is a worker from now on');
    // The queen hears of it from the node, a moment later or on a slow machine more: the page looks again by itself.
    await expect.poll(async () => (await mine.refresh(), mine.at('made').textContent), { timeout: 15_000 }).toContain('linux is in');
    await expect.poll(async () => (await mine.refresh(), mine.at('workers').textContent), { timeout: 15_000 }).toContain('linux✓ ready');

    const started = laptop.paste('nectary jobs start -- sh -c "echo hello from there"');
    expect(started.code, started.err).toBe(0);
    const id = started.out.trim();
    const waited = laptop.paste(`nectary jobs wait ${id} --max-s 30`);
    expect(waited.code, waited.err).toBe(0);

    // On the page of the node that it is done and who asked for it; what it said, on that of the machine that sent it.
    await page.refresh();
    expect(page.at('jobs').textContent).toContain(id.slice(0, 8));
    expect(page.at('jobs').textContent).toContain('done');
    expect(page.at('workers').textContent).toContain('linux');
    expect(await (await browser.fetch(`${address}/state`)).text()).not.toContain('hello from there');
    await mine.refresh();
    expect(mine.at('list').textContent).toContain('done');
    expect(laptop.paste(`nectary jobs result ${id}`).out).toContain('hello from there');
    // And on the machine that did it, whose owner sees what was run on what is theirs.
    const shown = linux.paste('nectary worker page');
    const theirs = await openPage(pageHtml('worker-page.html'), shown.out.trim().split('\n').at(-1)!);
    expect(theirs.at('works').textContent).toContain('laptop');
    expect(theirs.at('lately').textContent).toContain(id.slice(0, 8));
    expect([laptop.paste('nectary queen stop').code, linux.paste('nectary worker stop').code]).toEqual([0, 0]);
  });

  it('a line cut short, or a program that is not the one the node said, installs nothing', { timeout: 60_000 }, async () => {
    const house = folder();
    const node = await up(house, ['node', '--listen', '127.0.0.1:0', '--own-certificate', '--public-url', 'https://127.0.0.1:1', '--plain'], /nobody sends work/);
    const at = /listening on (https:\/\/127\.0\.0\.1:\d+)/.exec(node.said())![1]!;
    const pins = await pinOf(Number(new URL(at).port));
    const { text: script, sha256 } = installScript(at, pins, programHere());
    const laptop = machine();
    writeFileSync(join(laptop.home, 'whole.sh'), script);
    writeFileSync(join(laptop.home, 'half.sh'), script.slice(0, script.lastIndexOf('main "$@"')));
    writeFileSync(join(laptop.home, 'other.sh'), script.replace(/^PACKAGE=.*$/m, `PACKAGE='${'0'.repeat(64)}'`));
    expect(laptop.paste('sh whole.sh')).toMatchObject({ code: 1, err: expect.stringContaining('the line is not whole') });
    expect(laptop.paste('sh half.sh nectary2.x')).toMatchObject({ code: 0, out: '' });
    expect(existsSync(join(laptop.kept, 'app'))).toBe(false);
    expect(laptop.paste('sh other.sh nectary2.x')).toMatchObject({ code: 1, err: expect.stringContaining('did not give the program') });
    expect([existsSync(join(laptop.kept, 'app')), existsSync(join(laptop.kept, 'bin', 'nectary'))]).toEqual([false, false]);

    // The line runs what it names and nothing else. A node that hands out another script under that name is as a file
    // that is not what it is called: the script is the same but for one line that would leave a mark.
    mkdirSync(join(laptop.home, 'true'));
    mkdirSync(join(laptop.home, 'false'));
    writeFileSync(join(laptop.home, 'true', sha256), script);
    writeFileSync(join(laptop.home, 'false', sha256), script.replace('set -eu', 'set -eu; touch "$HOME/ran"'));
    const line = installLine(at, pins, sha256)!;
    const from = (dir: string) => line.replace(`${at}/install/`, `file://${join(laptop.home, dir)}/`);
    expect(laptop.paste(from('true'))).toMatchObject({ code: 1, err: expect.stringContaining('the line is not whole') });
    expect(laptop.paste(`${from('false')} nectary2.x`)).toMatchObject({ code: 1, err: expect.stringContaining('did not give the script this line names') });
    expect(laptop.paste(`${line.slice(0, -1)}${sha256.endsWith('0') ? '1' : '0'} nectary2.x`)).toMatchObject({ code: 1, err: expect.stringContaining('did not give the script this line names') });
    expect([existsSync(join(laptop.home, 'ran')), existsSync(join(laptop.kept, 'app'))]).toEqual([false, false]);
    // Whoever is in between with a certificate of its own is not the node: curl does not take one byte.
    const wrong = laptop.paste(`curl -sSfk --pinnedpubkey 'sha256//${Buffer.alloc(32).toString('base64')}' ${at}/install/${sha256}`);
    expect(wrong).toMatchObject({ code: 90, out: '' });
  });
});
